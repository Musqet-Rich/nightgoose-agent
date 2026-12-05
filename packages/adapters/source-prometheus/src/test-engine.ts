import { parseUtcTime, type QueryEngine } from '@nightgoose/rule-format';
import { type Call, failure, instantQuery, prometheusCall } from './prometheus-api.ts';
import { type Series, snappyLiteral, writeRequest } from './remote-write.ts';
import type { TestPrometheusHandle } from './testing.ts';

export const LANGUAGE = 'promql';

const METRIC = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MINUTE = 60_000;
// Caps what one test case may write, so a rule file cannot fill the test Prometheus.
export const MAX_TIMES = 10_000;
export const MAX_SAMPLES = 100_000;

// One record in a rule's test input: a metric's value at `at`, and, with `every_minutes` and
// `times`, the same value `times` times from `at`, `every_minutes` apart.
function record(
  value: unknown,
  i: number,
): { labels: Record<string, string>; samples: [number, number][] } {
  const fail = (what: string): never => {
    throw new Error(`input[${i}]: ${what}`);
  };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('a record must be a mapping with metric, at and value');
  }
  const {
    metric,
    labels = {},
    at,
    value: v,
    every_minutes: every,
    times,
    ...rest
  } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) fail(`unknown field ${Object.keys(rest).sort().join(', ')}`);
  if (typeof metric !== 'string' || !METRIC.test(metric)) fail('metric must be a metric name');
  const start = typeof at === 'string' ? parseUtcTime(at) : undefined;
  if (start === undefined) fail('at must be a UTC time such as 2026-11-14T10:04:00Z');
  if (typeof v !== 'number' || !Number.isFinite(v)) fail('value must be a number');
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) {
    fail('labels must map label names to text');
  }
  for (const [k, l] of Object.entries(labels as Record<string, unknown>)) {
    if (!LABEL.test(k) || k.startsWith('__') || typeof l !== 'string') {
      fail('labels must map label names to text, and no name may start with __');
    }
  }
  if ((every === undefined) !== (times === undefined)) {
    fail('every_minutes and times go together');
  }
  const n = times ?? 1;
  const step = every ?? 1;
  if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > MAX_TIMES) {
    fail(`times must be a whole number from 1 to ${MAX_TIMES}`);
  }
  if (!Number.isInteger(step) || (step as number) < 1 || (step as number) > 1440) {
    fail('every_minutes must be a whole number from 1 to 1440');
  }
  const samples: [number, number][] = [];
  for (let k = 0; k < (n as number); k++) {
    samples.push([(start as number) + k * (step as number) * MINUTE, v as number]);
  }
  return { labels: { ...(labels as Record<string, string>), __name__: metric as string }, samples };
}

// Groups records into series, refusing two values for one series at one time, which
// Prometheus would refuse too.
export function series(input: readonly unknown[]): Series[] {
  const byLabels = new Map<
    string,
    { labels: Record<string, string>; samples: Map<number, number> }
  >();
  let total = 0;
  input.forEach((value, i) => {
    const r = record(value, i);
    total += r.samples.length;
    if (total > MAX_SAMPLES) throw new Error(`the input has more than ${MAX_SAMPLES} samples`);
    const key = JSON.stringify(Object.entries(r.labels).sort(([a], [b]) => (a < b ? -1 : 1)));
    const entry = byLabels.get(key) ?? { labels: r.labels, samples: new Map() };
    for (const [at, v] of r.samples) {
      if (entry.samples.has(at)) {
        throw new Error(
          `input[${i}]: a second value for the same series at ${new Date(at).toISOString()}`,
        );
      }
      entry.samples.set(at, v);
    }
    byLabels.set(key, entry);
  });
  return [...byLabels.values()].map((s) => ({
    labels: s.labels,
    samples: [...s.samples].sort(([a], [b]) => a - b),
  }));
}

// Writes series to a Prometheus with its remote write receiver on.
export async function writeSeries(call: Call, data: readonly Series[]) {
  if (data.length === 0) return;
  const res = await call('/api/v1/write', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-protobuf',
      'Content-Encoding': 'snappy',
      'X-Prometheus-Remote-Write-Version': '0.1.0',
    },
    body: snappyLiteral(writeRequest(data)),
  });
  if (!res.ok) throw await failure(res, 'Prometheus refused the test input');
  await res.body?.cancel();
}

// Runs PromQL test cases on a throwaway Prometheus (see ./testing.ts), each on one holding no
// data, so cases never see each other's samples. A rule's query must return an instant vector: each series it returns at the case's
// time is one firing, and the series labels are its fields.
export function prometheusTestEngine(
  prometheus: Pick<TestPrometheusHandle, 'withEmpty'>,
): QueryEngine {
  return {
    language: LANGUAGE,
    logLines: false,
    async run(query, at, input) {
      const data = series(input);
      return prometheus.withEmpty(async (url) => {
        const call = prometheusCall(url);
        await writeSeries(call, data);
        return instantQuery(call, query, at);
      });
    },
  };
}
