import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { prometheusCall } from './prometheus-api.ts';
import { series, writeSeries } from './test-engine.ts';

const run = promisify(execFile);

// Pinned by digest so every run tests rules against the same Prometheus.
export const PROMETHEUS_IMAGE =
  'prom/prometheus:v3.16.0@sha256:e04987641b57704f408e31f6373ba4138ecf27cb4a165d24aabb6c38fddd0f06';

// A throwaway test Prometheus starts with no data each time it starts, takes samples by remote
// write, and takes them however old: out of order up to ten years behind the newest, and kept
// past Prometheus's default 15 days so compaction never drops a case's older samples.
const SCRIPT = [
  'rm -rf /tmp/data',
  'printf "storage:\\n  tsdb:\\n    out_of_order_time_window: 87600h\\n" > /tmp/prometheus.yml',
  'exec /bin/prometheus --config.file=/tmp/prometheus.yml --storage.tsdb.path=/tmp/data --storage.tsdb.retention.time=100y --web.enable-remote-write-receiver --log.level=warn',
].join(' && ');

export function dockerError(e: unknown): Error {
  if (e instanceof Error && 'code' in e && e.code === 'ENOENT') {
    return new Error('Docker is needed to run rule tests (ADR 0007), but it was not found', {
      cause: e,
    });
  }
  const stderr = e instanceof Error && 'stderr' in e ? String(e.stderr) : '';
  // Docker ends with a "See 'docker run --help'." hint; the reason is the line before it.
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('See '));
  const reason = (lines.find((l) => l.startsWith('docker:')) ?? lines.at(-1) ?? '').slice(0, 300);
  return new Error(`Docker could not start the test Prometheus${reason ? `: ${reason}` : ''}`, {
    cause: e,
  });
}

export interface TestPrometheusHandle {
  // Runs `use` with the URL of the test Prometheus holding no data: started the first time,
  // restarted (which empties it) each time after. One at a time, so no case sees another's
  // samples. Pass the handle to prometheusTestEngine.
  withEmpty<T>(use: (url: string) => Promise<T>): Promise<T>;
  // Removes the container. Safe to call at any time, even while it is starting.
  stop(): Promise<void>;
}

// A throwaway Prometheus in Docker on a random local port. The container is named up front, so
// a Ctrl-C can remove it even before `docker run` has returned.
export function testPrometheus(timeoutMs = 120_000): TestPrometheusHandle {
  const name = `nightgoose-test-prometheus-${randomUUID()}`;
  let running: Promise<unknown> = Promise.resolve();
  let started = false;
  let stopped = false;
  const stop = async () => {
    stopped = true;
    await running.catch(() => undefined);
    await run('docker', ['rm', '--force', name]).catch(() => undefined);
  };
  // A restart may publish a new port, so the URL is read each time.
  const ready = async () => {
    const port = (await run('docker', ['port', name, '9090/tcp'])).stdout.split('\n')[0]?.trim();
    if (!port) throw new Error('test Prometheus has no published port');
    const url = `http://${port}`;
    const deadline = Date.now() + timeoutMs;
    while (!stopped) {
      const ok = await fetch(`${url}/-/ready`, { signal: AbortSignal.timeout(5_000) }).then(
        (r) => r.ok,
        () => false,
      );
      if (ok) return url;
      if (Date.now() > deadline) throw new Error('test Prometheus did not become ready in time');
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('test Prometheus was stopped while starting');
  };
  const empty = async () => {
    if (stopped) throw new Error('test Prometheus was stopped');
    const step = started
      ? run('docker', ['restart', '--time', '0', name])
      : run('docker', [
          'run',
          '--detach',
          '--name',
          name,
          '--label',
          'nightgoose.test-prometheus=1',
          '--publish',
          '127.0.0.1::9090',
          '--entrypoint',
          '/bin/sh',
          PROMETHEUS_IMAGE,
          '-c',
          SCRIPT,
        ]);
    started = true;
    running = step;
    try {
      await step.catch((e: unknown) => {
        throw dockerError(e);
      });
      return await ready();
    } catch (e) {
      await stop();
      throw e;
    }
  };
  let queue: Promise<unknown> = Promise.resolve();
  const withEmpty = <T>(use: (url: string) => Promise<T>): Promise<T> => {
    const next = async () => use(await empty());
    const result = queue.then(next, next);
    queue = result.catch(() => undefined);
    return result;
  };
  return { withEmpty, stop };
}

// Writes test records ({metric, labels, at, value}) to a test Prometheus.
export async function writeTestSamples(url: string, records: readonly unknown[]) {
  await writeSeries(prometheusCall(url), series(records));
}
