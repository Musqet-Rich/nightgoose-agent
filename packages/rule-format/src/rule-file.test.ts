import { describe, expect, it } from 'vite-plus/test';
import { MAX_RULE_FILE_BYTES, parseRuleFile, parseUtcTime, RuleFileError } from './rule-file.ts';
import { GOOD } from './test-rule.ts';

const without = (key: string) =>
  GOOD.split('\n')
    .filter((l) => !l.startsWith(`${key}:`))
    .join('\n');
const replace = (from: string, to: string) => {
  if (!GOOD.includes(from)) throw new Error(`test setup: ${from} not in GOOD`);
  return GOOD.replace(from, to);
};
const refuses = (text: string, message: RegExp) =>
  expect(() => parseRuleFile(text)).toThrow(
    expect.objectContaining({ name: 'RuleFileError', message: expect.stringMatching(message) }),
  );

describe('parseUtcTime', () => {
  it('reads UTC times with optional milliseconds', () => {
    expect(parseUtcTime('2026-11-14T10:05:00Z')).toBe(Date.UTC(2026, 10, 14, 10, 5));
    expect(parseUtcTime('2026-11-14T10:05:00.5Z')).toBe(Date.UTC(2026, 10, 14, 10, 5, 0, 500));
    expect(parseUtcTime('2024-02-29T00:00:00Z')).toBe(Date.UTC(2024, 1, 29));
  });

  it.each(['2026-02-29T00:00:00Z', '2026-04-31T00:00:00Z', '2026-11-14T10:60:00Z', '2026-11-14'])(
    'refuses %s',
    (s) => {
      expect(parseUtcTime(s)).toBeUndefined();
    },
  );
});

describe('parseRuleFile', () => {
  it('reads a rule file', () => {
    const f = parseRuleFile(GOOD);
    expect(f).toMatchObject({
      source: 'app-logs',
      language: 'test-lines',
      query: 'count failed > 2',
      everyMinutes: 5,
      rule: {
        id: 'failed-sign-in-spike',
        severity: 'high',
        groupBy: ['ip'],
        dedupeWindowMs: 30 * 60_000,
        nextSteps: ['Check whether the IP belongs to a Known Source'],
      },
    });
    expect(f.tests).toEqual([
      {
        name: 'three failures from one IP fire',
        at: Date.UTC(2026, 10, 14, 10, 5),
        input: ['failed 192.0.2.1', 'failed 192.0.2.1', 'failed 192.0.2.1'],
        fires: [{ ip: '192.0.2.1' }],
      },
      {
        name: 'two failures do not fire',
        at: Date.UTC(2026, 10, 14, 10, 5, 0, 250),
        input: ['failed 192.0.2.1', 'failed 192.0.2.1'],
        fires: [],
      },
    ]);
  });

  it('defaults every_minutes and the dedupe window', () => {
    const f = parseRuleFile(without('every_minutes').replace('dedupe_window_minutes: 30\n', ''));
    expect(f.everyMinutes).toBe(1);
    expect(f.rule.dedupeWindowMs).toBe(60 * 60_000);
  });

  it('needs fires values quoted when YAML would read them as numbers', () => {
    const text = replace('group_by: [ip]', 'group_by: [account_id]');
    refuses(text.replace('- ip: 192.0.2.1', '- account_id: 007'), /quote numbers/);
    const quoted = text.replace('- ip: 192.0.2.1', "- account_id: '007'");
    expect(parseRuleFile(quoted).tests[0]?.fires).toEqual([{ account_id: '007' }]);
  });

  it('gives the line of a YAML error', () => {
    refuses('id: a\nname: b\nid: c\n', /not valid YAML at line 3: DUPLICATE_KEY/);
  });

  it.each(['id', 'name', 'severity', 'source', 'language', 'query', 'group_by', 'next_steps'])(
    'refuses a file without %s',
    (key) => {
      expect(() => parseRuleFile(without(key))).toThrow(RuleFileError);
    },
  );

  it('refuses a file without tests', () => {
    refuses(GOOD.slice(0, GOOD.indexOf('tests:')), /tests must be a list/);
    refuses(`${GOOD.slice(0, GOOD.indexOf('tests:'))}tests: []`, /tests must be a list/);
  });

  it('turns core validation errors into rule file errors', () => {
    refuses(replace('severity: high', 'severity: urgent'), /severity must be one of/);
    refuses(replace('group_by: [ip]', 'group_by: [IP]'), /grouping fields/);
  });

  it('refuses unknown fields, so a misspelt field is not silently ignored', () => {
    refuses(`${GOOD}\ngroupby: [ip]\n`, /unknown field groupby/);
    refuses(
      replace('    fires: []', '    fires: []\n    expect: []'),
      /tests\[1\]: unknown field expect/,
    );
  });

  it.each([
    ['not YAML', 'id: [', /not valid YAML/],
    ['a list', '- a', /must be a mapping/],
    ['a duplicate key', `${GOOD}\nid: other\n`, /not valid YAML/],
    ['an alias', replace('source: app-logs', 'source: &s app-logs\nlanguage2: *s'), /aliases/],
    ['a merge key', `${GOOD}\nx: &m {a: 1}\ny:\n  <<: *m\n`, /aliases|unknown field/],
    ['a custom tag', replace('source: app-logs', 'source: !!js/function app-logs'), /YAML|text/],
  ])('refuses %s', (_, text, message) => {
    refuses(text, message);
  });

  it('refuses a file over the size limit', () => {
    refuses(`${GOOD}#${'x'.repeat(MAX_RULE_FILE_BYTES)}`, /larger than/);
  });

  it.each([
    ['source', 'source: app-logs', 'source: App Logs', /source must be/],
    ['language', 'language: test-lines', 'language: 1ql', /language must be/],
    ['blank query', 'query: count failed > 2', "query: ' '", /query must be/],
    ['every_minutes 0', 'every_minutes: 5', 'every_minutes: 0', /every_minutes/],
    ['every_minutes 1441', 'every_minutes: 5', 'every_minutes: 1441', /every_minutes/],
    ['fractional window', 'dedupe_window_minutes: 30', 'dedupe_window_minutes: 1.5', /whole/],
    ['text window', 'dedupe_window_minutes: 30', 'dedupe_window_minutes: soon', /whole/],
    ['non-text step', '  - Check whether', '  - 5\n  - Check whether', /list of text/],
  ])('refuses a bad %s', (_, from, to, message) => {
    refuses(replace(from, to), message);
  });

  it.each([
    ['local time', '2026-11-14T10:05:00', /UTC time/],
    ['date only', '2026-11-14', /UTC time/],
    ['impossible date', '2026-13-45T10:05:00Z', /UTC time/],
    ['30 February', '2026-02-30T10:05:00Z', /UTC time/],
    ['hour 24', '2026-11-14T24:00:00Z', /UTC time/],
    ['a leap second', '2026-12-31T23:59:60Z', /UTC time/],
    ['offset', '2026-11-14T10:05:00+01:00', /UTC time/],
  ])('refuses a test time in %s', (_, at, message) => {
    refuses(replace('at: 2026-11-14T10:05:00Z', `at: ${at}`), message);
  });

  it('refuses test cases that share a name', () => {
    refuses(replace('two failures do not fire', 'three failures from one IP fire'), /share a name/);
  });

  it('needs a case that fires and one that does not', () => {
    refuses(replace('    fires: []', '    fires:\n      - ip: 192.0.2.2'), /does not/);
    refuses(
      replace('      - ip: 192.0.2.1', '      []').replace('fires:\n      []', 'fires: []'),
      /fires/,
    );
  });

  it('needs fires entries to give exactly the group_by fields', () => {
    refuses(replace('      - ip: 192.0.2.1', '      - addr: 192.0.2.1'), /exactly the group_by/);
    refuses(replace('      - ip: 192.0.2.1', '      - ip: 192.0.2.1\n        port: 22'), /exactly/);
    refuses(replace('      - ip: 192.0.2.1', '      - ip: [192.0.2.1]'), /must be text/);
    refuses(replace('      - ip: 192.0.2.1', '      - 192.0.2.1'), /map group_by fields/);
  });

  it('refuses input that is not a list', () => {
    refuses(
      replace('    input: [failed 192.0.2.1, failed 192.0.2.1]\n', '    input: lots\n'),
      /input/,
    );
  });
});
