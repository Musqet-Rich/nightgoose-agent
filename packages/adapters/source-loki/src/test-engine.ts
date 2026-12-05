import { randomUUID } from 'node:crypto';
import { parseUtcTime, type QueryEngine } from '@nightgoose/rule-format';
import { type Call, failure, instantQuery, lokiCall, nanos } from './loki-api.ts';

export const LANGUAGE = 'logql';

// One log line in a rule's test input: when it was written, its stream labels and its text.
interface LokiRecord {
  at: string;
  labels: Record<string, string>;
  line: string;
}

const LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function record(value: unknown, i: number): LokiRecord {
  const fail = (what: string): never => {
    throw new Error(`input[${i}]: ${what}`);
  };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('a record must be a mapping with at, labels and line');
  }
  const { at, labels, line, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) fail(`unknown field ${Object.keys(rest).sort().join(', ')}`);
  if (typeof at !== 'string' || parseUtcTime(at) === undefined) {
    fail('at must be a UTC time such as 2026-11-14T10:04:00Z');
  }
  if (typeof line !== 'string') fail('line must be text');
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) {
    fail('labels must map label names to text');
  }
  const entries = Object.entries(labels as Record<string, unknown>);
  if (entries.length === 0) fail('labels must name at least one label');
  for (const [k, v] of entries) {
    if (!LABEL.test(k) || typeof v !== 'string') fail('labels must map label names to text');
  }
  return { at: at as string, labels: labels as Record<string, string>, line: line as string };
}

export function streams(input: readonly unknown[]) {
  const byLabels = new Map<
    string,
    { stream: Record<string, string>; values: [string, string][] }
  >();
  input.forEach((value, i) => {
    const r = record(value, i);
    const stream = Object.fromEntries(
      Object.entries(r.labels).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
    const key = JSON.stringify(stream);
    const entry = byLabels.get(key) ?? { stream, values: [] };
    entry.values.push([nanos(parseUtcTime(r.at) ?? 0), r.line]);
    byLabels.set(key, entry);
  });
  return [...byLabels.values()];
}

// Runs LogQL test cases on a throwaway Loki (see ./testing.ts). Each case writes to its own
// tenant, so cases never see each other's lines. A rule's query must be a metric query: each
// series it returns at the case's time is one firing, and the series labels are its fields.
export function lokiTestEngine(baseUrl: string): QueryEngine {
  const call = lokiCall(baseUrl, {}, true);
  // A Loki that does not refuse a request without a tenant header (401) keeps one shared store,
  // so cases would see each other's lines. Check once, before the first case.
  let separate: Promise<void> | undefined;
  const checkSeparate = async () => {
    const res = await call('/loki/api/v1/labels');
    await res.body?.cancel();
    if (res.status !== 401) {
      throw new Error(
        `expected Loki to refuse a request without a tenant header (HTTP 401), got HTTP ${res.status}; check the URL, and start Loki with -auth.enabled=true so test cases cannot see each other's lines`,
      );
    }
  };
  return {
    language: LANGUAGE,
    async run(query, at, input) {
      const data = streams(input);
      separate ??= checkSeparate();
      await separate;
      const tenant = `case-${randomUUID()}`;
      await pushStreams(call, tenant, data);
      return instantQuery(call, query, at, { headers: { 'X-Scope-OrgID': tenant } });
    },
  };
}

// Writes log streams to one tenant of a Loki.
export async function pushStreams(call: Call, tenant: string, data: ReturnType<typeof streams>) {
  if (data.length === 0) return;
  const res = await call('/loki/api/v1/push', {
    method: 'POST',
    headers: { 'X-Scope-OrgID': tenant, 'Content-Type': 'application/json' },
    body: JSON.stringify({ streams: data }),
  });
  if (!res.ok) throw await failure(res, 'Loki refused the test input');
}
