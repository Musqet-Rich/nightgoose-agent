import { type DetectionRule, detectionRule, DomainError } from '@nightgoose/core';
import { parseStrictYaml, RuleFileError } from './strict-yaml.ts';

export { RuleFileError };

// A rule file: a Detection Rule's native query inside the vendor-neutral wrapper (ADR 0006).
export interface RuleFile {
  rule: DetectionRule;
  // The Team's name for the Source the query runs against.
  source: string;
  // The query language, which picks the engine that runs the query and its test cases.
  language: string;
  query: string;
  // A log query whose lines become the Evidence Excerpts of the Alerts the rule raises.
  evidence?: string;
  everyMinutes: number;
  tests: readonly TestCase[];
}

export interface TestCase {
  name: string;
  // When the query is evaluated, in milliseconds.
  at: number;
  // Source records for the engine, in the language's fixture shape.
  input: readonly unknown[];
  // The grouping key values each expected Alert carries; empty when the rule must not fire.
  fires: readonly Readonly<Record<string, string>>[];
}

export const MAX_RULE_FILE_BYTES = 256 * 1024;
const MAX_TESTS = 100;
const MAX_INPUT = 10_000;
const MAX_QUERY = 10_000;
const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const ISO_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;
const TOP_LEVEL = new Set([
  'id',
  'name',
  'severity',
  'source',
  'language',
  'query',
  'evidence',
  'every_minutes',
  'group_by',
  'dedupe_window_minutes',
  'next_steps',
  'tests',
]);
const TEST_KEYS = new Set(['name', 'at', 'input', 'fires']);

// Reads a UTC time such as 2026-11-14T10:05:00Z in milliseconds. An impossible date such as
// 30 February is refused rather than rolled over into March.
export function parseUtcTime(text: string): number | undefined {
  const m = ISO_TIME.exec(text);
  if (!m) return undefined;
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return undefined;
  const fraction = (m[2] ?? '').padEnd(3, '0');
  return new Date(ms).toISOString() === `${m[1] ?? ''}.${fraction}Z` ? ms : undefined;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function fail(message: string): never {
  throw new RuleFileError(message);
}

function str(o: Obj, key: string, where = ''): string {
  const v = o[key];
  if (typeof v !== 'string') fail(`${where}${key} must be text`);
  return v;
}

function strList(o: Obj, key: string): string[] {
  const v = o[key];
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string'))
    fail(`${key} must be a list of text`);
  return v as string[];
}

function optInt(o: Obj, key: string): number | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v)) fail(`${key} must be a whole number`);
  return v;
}

function unknownKeys(o: Obj, allowed: Set<string>, where: string) {
  const extra = Object.keys(o).filter((k) => !allowed.has(k));
  if (extra.length > 0) fail(`${where}unknown field ${extra.sort().join(', ')}`);
}

// Parses and checks one rule file. YAML is read strictly: core schema only, no duplicate keys,
// no aliases or merge keys, so a file means exactly what it shows.
export function parseRuleFile(text: string): RuleFile {
  if (new TextEncoder().encode(text).length > MAX_RULE_FILE_BYTES) {
    fail(`rule file is larger than ${MAX_RULE_FILE_BYTES / 1024} KiB`);
  }
  const root = parseStrictYaml(text, 'rule file');
  if (!isObj(root)) fail('rule file must be a mapping');
  unknownKeys(root, TOP_LEVEL, '');

  let rule: DetectionRule;
  try {
    const minutes = optInt(root, 'dedupe_window_minutes');
    rule = detectionRule({
      id: str(root, 'id'),
      name: str(root, 'name'),
      severity: str(root, 'severity'),
      groupBy: strList(root, 'group_by'),
      ...(minutes === undefined ? {} : { dedupeWindowMinutes: minutes }),
      nextSteps: strList(root, 'next_steps'),
    });
  } catch (e) {
    if (e instanceof DomainError) fail(e.message);
    throw e;
  }

  const source = str(root, 'source');
  if (!NAME.test(source)) fail('source must be a lower-case name joined by hyphens');
  const language = str(root, 'language');
  if (!NAME.test(language)) fail('language must be a lower-case name joined by hyphens');
  const query = str(root, 'query');
  if (query.trim() === '' || query.length > MAX_QUERY) {
    fail(`query must be 1 to ${MAX_QUERY} characters`);
  }
  let evidence: string | undefined;
  if (root.evidence !== undefined) {
    evidence = str(root, 'evidence');
    if (evidence.trim() === '' || evidence.length > MAX_QUERY) {
      fail(`evidence must be 1 to ${MAX_QUERY} characters`);
    }
  }
  const everyMinutes = optInt(root, 'every_minutes') ?? 1;
  if (everyMinutes < 1 || everyMinutes > 24 * 60) {
    fail('every_minutes must be from 1 to 1440');
  }

  const tests = parseTests(root.tests, rule);
  return {
    rule,
    source,
    language,
    query,
    ...(evidence === undefined ? {} : { evidence }),
    everyMinutes,
    tests,
  };
}

function parseTests(value: unknown, rule: DetectionRule): TestCase[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TESTS) {
    fail(`tests must be a list of 1 to ${MAX_TESTS} cases`);
  }
  const names = new Set<string>();
  const tests = value.map((raw: unknown, i): TestCase => {
    const where = `tests[${i}]: `;
    if (!isObj(raw)) fail(`${where}a test case must be a mapping`);
    unknownKeys(raw, TEST_KEYS, where);
    const name = str(raw, 'name', where);
    if (name.trim() === '' || name.length > 200) fail(`${where}name must be 1 to 200 characters`);
    if (names.has(name)) fail(`${where}two test cases share a name`);
    names.add(name);
    const atText = str(raw, 'at', where);
    const at = parseUtcTime(atText);
    if (at === undefined) fail(`${where}at must be a UTC time such as 2026-11-14T10:05:00Z`);
    const input = raw.input;
    if (!Array.isArray(input) || input.length > MAX_INPUT) {
      fail(`${where}input must be a list of at most ${MAX_INPUT} records`);
    }
    return { name, at, input, fires: parseFires(raw.fires, rule, where) };
  });
  if (!tests.some((t) => t.fires.length > 0) || !tests.some((t) => t.fires.length === 0)) {
    fail('tests must include a case that fires and a case that does not');
  }
  return tests;
}

function parseFires(value: unknown, rule: DetectionRule, where: string) {
  if (!Array.isArray(value))
    fail(`${where}fires must be a list, empty when the rule must not fire`);
  const want = [...rule.groupBy].sort().join(',');
  return value.map((f: unknown) => {
    if (!isObj(f)) fail(`${where}each fires entry must map group_by fields to values`);
    if (Object.keys(f).sort().join(',') !== want) {
      fail(`${where}each fires entry must give exactly the group_by fields`);
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(f)) {
      if (typeof v !== 'string') {
        fail(`${where}fires value for ${k} must be text; quote numbers, such as '007'`);
      }
      out[k] = v;
    }
    return out;
  });
}
