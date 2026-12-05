import { alertKey, keyValue, type RuleId, type TeamId } from '@nightgoose/core';
import type { RuleFile, TestCase } from './rule-file.ts';

// Reads one Source for Detection Rules, read-only: runs a rule's native query at one time and
// returns the fields of each firing. The fields come from Source data, so are untrusted.
export interface SourceReader {
  language: string;
  // `signal` aborts the query, such as when the Agent is stopping.
  query(
    query: string,
    at: number,
    signal?: AbortSignal,
  ): Promise<readonly Readonly<Record<string, unknown>>[]>;
  // Runs a log query over [from, to] and returns up to `limit` lines, newest first. Absent for
  // a Source that holds no log lines, whose rules cannot have an `evidence` query.
  lines?: (
    query: string,
    from: number,
    to: number,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<readonly string[]>;
  // Throws, giving the reason, if the rule's queries use syntax the reader does not support, so
  // the Agent refuses to start rather than run it on a guess.
  validate?(file: RuleFile): void;
}

// A reader for a Source that holds log lines, so its rules may have an `evidence` query.
export type LogReader = SourceReader & Required<Pick<SourceReader, 'lines'>>;

// Runs a query over test records as the Source would, returning one set of fields per firing.
export interface QueryEngine {
  language: string;
  // False for a language whose Source holds no log lines, so its rules cannot have an
  // `evidence` query.
  logLines?: false;
  // Throws, giving the reason, if the rule's queries use syntax the engine does not support, so
  // the rule fails its tests rather than run on a guess.
  validate?(file: RuleFile): void;
  run(query: string, at: number, input: readonly unknown[]): Promise<readonly unknown[]>;
}

export interface CaseResult {
  name: string;
  passed: boolean;
  // Expected Alerts that did not fire, and Alerts that fired unexpectedly, as key values.
  missing: Readonly<Record<string, string>>[];
  unexpected: Readonly<Record<string, string>>[];
  error?: string;
}

const TEAM = 'test' as TeamId;

function keysOf(rule: RuleFile['rule'], fields: unknown): Record<string, string> {
  const f =
    typeof fields === 'object' && fields !== null ? (fields as Record<string, unknown>) : {};
  const keys: Record<string, string> = {};
  for (const field of rule.groupBy) {
    keys[field] = keyValue(field, Object.hasOwn(f, field) ? f[field] : undefined);
  }
  return keys;
}

function byKey(rule: RuleFile['rule'], all: readonly Record<string, string>[]) {
  const map = new Map<string, Record<string, string>>();
  for (const keys of all) map.set(alertKey(TEAM, rule.id as RuleId, keys), keys);
  return map;
}

async function runCase(file: RuleFile, t: TestCase, engine: QueryEngine): Promise<CaseResult> {
  let firings: readonly unknown[];
  try {
    firings = await engine.run(file.query, t.at, t.input);
  } catch (e) {
    const error = e instanceof Error ? e.message : 'engine failed';
    return { name: t.name, passed: false, missing: [], unexpected: [], error };
  }
  // Firings with the same key at one evaluation are one Alert, so compare sets of keys.
  const got = byKey(
    file.rule,
    firings.map((f) => keysOf(file.rule, f)),
  );
  const want = byKey(
    file.rule,
    t.fires.map((f) => keysOf(file.rule, f)),
  );
  const missing = [...want].filter(([k]) => !got.has(k)).map(([, v]) => v);
  const unexpected = [...got].filter(([k]) => !want.has(k)).map(([, v]) => v);
  return { name: t.name, passed: missing.length + unexpected.length === 0, missing, unexpected };
}

// Runs every test case of a rule with the engine for its language.
export async function runRuleTests(
  file: RuleFile,
  engines: readonly QueryEngine[],
): Promise<CaseResult[]> {
  const engine = engines.find((e) => e.language === file.language);
  const failAll = (error: string) =>
    file.tests.map((t) => ({ name: t.name, passed: false, missing: [], unexpected: [], error }));
  if (!engine) return failAll(`no test engine for language ${file.language}`);
  if (file.evidence !== undefined && engine.logLines === false) {
    return failAll(
      `a ${file.language} rule cannot have an evidence query: its Source holds no log lines`,
    );
  }
  try {
    engine.validate?.(file);
  } catch (e) {
    return failAll(e instanceof Error ? e.message : 'the query is not supported');
  }
  const results: CaseResult[] = [];
  for (const t of file.tests) results.push(await runCase(file, t, engine));
  return results;
}
