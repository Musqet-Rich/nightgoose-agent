import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { lokiCall } from './loki-api.ts';
import { pushStreams, streams } from './test-engine.ts';

const run = promisify(execFile);

// Pinned by digest so every run tests rules against the same Loki.
export const LOKI_IMAGE =
  'grafana/loki:3.7.11@sha256:4c86f2ad5003304c8da84d29da2279b04eb999d716f8089c88e4fa4a44b0781e';

// Settings for a throwaway test Loki: auth on, so each test case writes to its own store; test
// lines may carry any date from 2020-10-24 (the start of Loki's default schema); and queries
// read the in-memory ingester however old the data is.
const FLAGS = [
  '-config.file=/etc/loki/local-config.yaml',
  '-auth.enabled=true',
  '-validation.reject-old-samples=false',
  '-validation.create-grace-period=87600h',
  '-querier.query-ingesters-within=87600h',
  '-ingester.query-store-max-look-back-period=87600h',
  '-ingester.max-chunk-age=48h',
  '-reporting.enabled=false',
  '-log.level=warn',
];

export interface TestLoki {
  url: string;
  stop(): Promise<void>;
}

export interface TestLokiHandle {
  // Starts Loki and resolves with its URL once it is ready.
  start(timeoutMs?: number): Promise<string>;
  // Removes the container. Safe to call at any time, even while it is starting.
  stop(): Promise<void>;
}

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
  return new Error(`Docker could not start the test Loki${reason ? `: ${reason}` : ''}`, {
    cause: e,
  });
}

// A throwaway Loki in Docker on a random local port. The container is named up front, so a
// Ctrl-C can remove it even before `docker run` has returned.
export function testLoki(): TestLokiHandle {
  const name = `nightgoose-test-loki-${randomUUID()}`;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = false;
  const stop = async () => {
    stopped = true;
    await running.catch(() => undefined);
    await run('docker', ['rm', '--force', name]).catch(() => undefined);
  };
  const start = async (timeoutMs = 120_000) => {
    const created = run('docker', [
      'run',
      '--detach',
      '--rm',
      '--name',
      name,
      '--label',
      'nightgoose.test-loki=1',
      '--publish',
      '127.0.0.1::3100',
      LOKI_IMAGE,
      ...FLAGS,
    ]);
    running = created;
    try {
      await created.catch((e: unknown) => {
        throw dockerError(e);
      });
      const port = (await run('docker', ['port', name, '3100/tcp'])).stdout.split('\n')[0]?.trim();
      if (!port) throw new Error('test Loki has no published port');
      const url = `http://${port}`;
      const deadline = Date.now() + timeoutMs;
      while (!stopped) {
        const ready = await fetch(`${url}/ready`, { signal: AbortSignal.timeout(5_000) }).then(
          (r) => r.ok,
          () => false,
        );
        if (ready) return url;
        if (Date.now() > deadline) throw new Error('test Loki did not become ready in time');
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error('test Loki was stopped while starting');
    } catch (e) {
      await stop();
      throw e;
    }
  };
  return { start, stop };
}

// Starts a throwaway Loki and waits until it is ready.
export async function startTestLoki(timeoutMs?: number): Promise<TestLoki> {
  const loki = testLoki();
  return { url: await loki.start(timeoutMs), stop: () => loki.stop() };
}

// Writes test log records ({at, labels, line}) to one tenant of a test Loki.
export async function pushTestLines(url: string, tenant: string, records: readonly unknown[]) {
  await pushStreams(lokiCall(url), tenant, streams(records));
}
