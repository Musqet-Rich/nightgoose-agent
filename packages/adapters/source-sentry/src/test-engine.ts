// Runs Sentry rule tests on our own evaluator for the subset in ./search.ts (ADR 0010), so they
// need no Sentry. It must agree with Sentry on every construct the subset allows.
import { formatIp, parseIp } from '@nightgoose/core';
import { parseUtcTime, type QueryEngine, type RuleFile } from '@nightgoose/rule-format';
import { isField, parseEvidence, parseQuery, type SentryQuery, type Term } from './search.ts';

export const LANGUAGE = 'sentry';

const IP_FIELD = 'user.ip';
const MAX_FIELD = 10_000;

interface TestEvent {
  at: number;
  fields: ReadonlyMap<string, string>;
}

// One record in a rule's test input: `{ at, fields }`, an error event's time and its fields, by
// the names the search uses. A field the event lacks is left out, never given as empty.
function event(value: unknown, i: number): TestEvent {
  function fail(what: string): never {
    throw new Error(`input[${i}]: ${what}`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('a record must be a mapping with at and fields');
  }
  const { at, fields, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) fail(`unknown field ${Object.keys(rest).sort().join(', ')}`);
  const time = typeof at === 'string' ? parseUtcTime(at) : undefined;
  if (time === undefined) fail('at must be a UTC time such as 2026-11-14T10:04:00Z');
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
    fail('fields must map field names, such as user.ip or tags[route], to text');
  }
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
    if (!isField(k)) fail(`fields: ${k} is not a supported field`);
    if (typeof v !== 'string' || v === '' || v.length > MAX_FIELD) {
      fail(`fields: ${k} must be text of 1 to ${MAX_FIELD} characters; leave out a missing one`);
    }
    if (k === IP_FIELD) {
      const ip = parseIp(v);
      out.set(k, ip ? formatIp(ip) : fail(`fields: ${k} must be an IP address`));
    } else out.set(k, v);
  }
  return { at: time, fields: out };
}

// Sentry's `message` contains and `positionCaseInsensitive` fold ASCII letters only.
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

// A wildcard as Sentry matches it: the whole value, `*` as any text, ignoring case. ClickHouse's
// `match`, unlike plain RE2, lets `.` match line breaks.
function wildcard(pattern: string): RegExp {
  const parts = pattern.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*')}$`, 'isu');
}

function holds(t: Term, e: TestEvent): boolean {
  const present = e.fields.get(t.field);
  // Sentry stores no environment as NULL and compares it plainly, so no negated match holds.
  if (present === undefined && t.kind === 'match' && t.negated && t.field === 'environment') {
    return false;
  }
  // Otherwise an absent field reads as empty, as Sentry reads an absent tag.
  const v = present ?? '';
  let yes: boolean;
  if (t.kind === 'has') yes = v !== '';
  else if (t.kind === 'contains') yes = asciiLower(v).includes(asciiLower(t.text));
  else if (t.wildcard) yes = wildcard(t.values[0] ?? '').test(v);
  else yes = t.values.includes(v);
  return yes !== t.negated;
}

// The firings Sentry would return for the query at `at`: one per group of matching events in
// [at - window, at) that meets the count() condition, with the `as` names as fields.
export function evaluate(q: SentryQuery, at: number, events: readonly TestEvent[]) {
  const groups = new Map<string, { fields: Record<string, string>; n: number }>();
  for (const e of events) {
    if (e.at < at - q.windowMs || e.at >= at) continue;
    if (!q.terms.every((t) => holds(t, e))) continue;
    const values = q.by.map((g) => e.fields.get(g.field) ?? '');
    const key = JSON.stringify(values);
    const group = groups.get(key) ?? {
      fields: Object.fromEntries(q.by.map((g, i) => [g.name, values[i] ?? ''])),
      n: 0,
    };
    group.n++;
    groups.set(key, group);
  }
  const { op = '>=', value = 1 } = q.count ?? {};
  return [...groups.values()]
    .filter((g) => (op === '>' ? g.n > value : g.n >= value))
    .map((g) => g.fields);
}

// Throws, with the reason, if a rule's query or evidence is outside the subset, or its `by`
// names are not exactly its group_by.
export function validateRule(file: RuleFile): SentryQuery {
  let q: SentryQuery;
  try {
    q = parseQuery(file.query);
  } catch (e) {
    throw new Error(`query: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  const names = q.by.map((g) => g.name).sort();
  if (names.join(',') !== [...file.rule.groupBy].sort().join(',')) {
    throw new Error(
      `query: the by names (${names.join(', ')}) must be the rule's group_by (${file.rule.groupBy.join(', ')})`,
    );
  }
  if (file.evidence !== undefined) {
    try {
      parseEvidence(file.evidence);
    } catch (e) {
      throw new Error(`evidence: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }
  return q;
}

export function sentryTestEngine(): QueryEngine {
  return {
    language: LANGUAGE,
    validate: (file) => void validateRule(file),
    // Async so a bad query or record rejects, as an engine failing at the Source would.
    async run(query, at, input) {
      return evaluate(parseQuery(query), at, input.map(event));
    },
  };
}
