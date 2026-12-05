import type { TeamId } from '@nightgoose/core';
import type { SourceReader } from '@nightgoose/rule-format';
import { parseRuleFile } from '@nightgoose/rule-format';
import { describe, expect, it } from 'vite-plus/test';
import { evaluator, MAX_FIRINGS } from './evaluate.ts';

const RULE = `
id: spike
name: Spike
severity: high
source: app-logs
language: logql
every_minutes: 5
query: q
group_by: [ip]
dedupe_window_minutes: 60
next_steps: [Look]
tests:
  - { name: fires, at: 2026-11-14T10:05:00Z, input: [], fires: [{ ip: 192.0.2.1 }] }
  - { name: quiet, at: 2026-11-14T10:05:00Z, input: [], fires: [] }
`;
const rule = (over = '') => ({ ...parseRuleFile(RULE + over), path: 'spike.rule.yaml' });
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 3, 12);

// A Source that answers each query from a script and records when it was asked. Evidence
// queries are answered by `lines` and recorded in `evidenceAsked`.
function source(
  answer: (at: number) => Record<string, unknown>[] | Error,
  lines: () => string[] | Error = () => [],
) {
  const asked: number[] = [];
  const evidenceAsked: { q: string; from: number; to: number; limit: number }[] = [];
  const reader: SourceReader = {
    language: 'logql',
    async query(_q, at) {
      asked.push(at);
      const a = answer(at);
      if (a instanceof Error) throw a;
      return a;
    },
    async lines(q, from, to, limit) {
      evidenceAsked.push({ q, from, to, limit });
      const l = lines();
      if (l instanceof Error) throw l;
      return l;
    },
  };
  return { reader, asked, evidenceAsked };
}

function setup(
  answer: Parameters<typeof source>[0],
  rules = [rule()],
  lines?: Parameters<typeof source>[1],
) {
  const { reader, asked, evidenceAsked } = source(answer, lines);
  const errors: string[] = [];
  let n = 0;
  const ev = evaluator({
    teamId: 'team-a' as TeamId,
    rules,
    readers: new Map([['app-logs', reader]]),
    onError: (path, m) => errors.push(`${path}: ${m}`),
    newId: () => `a${++n}`,
  });
  return { ev, asked, errors, evidenceAsked };
}

describe('evaluator', () => {
  it('raises an Alert per firing, keyed by the grouping fields', async () => {
    const { ev } = setup(() => [{ ip: '192.0.2.1', app: 'api' }, { ip: '198.51.100.7' }]);
    const alerts = await ev.tick(T0);
    expect(alerts.map((a) => [a.id, a.teamId, a.ruleId, a.firedAt, a.keys])).toEqual([
      ['a1', 'team-a', 'spike', T0, { ip: '192.0.2.1' }],
      ['a2', 'team-a', 'spike', T0, { ip: '198.51.100.7' }],
    ]);
    expect(alerts[0]?.severity).toBe('high');
  });

  it('runs a rule every every_minutes', async () => {
    const { ev, asked } = setup(() => []);
    for (let m = 0; m <= 10; m++) await ev.tick(T0 + m * MIN);
    expect(asked).toEqual([T0, T0 + 5 * MIN, T0 + 10 * MIN]);
  });

  it('keeps the schedule when ticks wake a little early or late in their minute', async () => {
    const everyMinute = parseRuleFile(RULE.replace('every_minutes: 5', 'every_minutes: 1'));
    const { ev, asked } = setup(() => [], [{ ...everyMinute, path: 'x.rule.yaml' }]);
    for (const ms of [5, MIN + 1, 2 * MIN + 3, 3 * MIN + 1, 4 * MIN]) await ev.tick(T0 + ms);
    expect(asked).toHaveLength(5);
  });

  it('keeps to whole minutes after a start part-way through one', async () => {
    const { ev, asked } = setup(() => []);
    for (const ms of [30_000, 5 * MIN - 10, 5 * MIN + 2]) await ev.tick(T0 + ms);
    expect(asked).toEqual([T0 + 30_000, T0 + 5 * MIN + 2]);
  });

  it('runs again at once after the clock goes back', async () => {
    const { ev, asked } = setup(() => []);
    await ev.tick(T0);
    await ev.tick(T0 - 60 * MIN);
    expect(asked).toEqual([T0, T0 - 60 * MIN]);
  });

  it('stops a tick when the signal aborts', async () => {
    const stop = new AbortController();
    stop.abort();
    const { ev, asked } = setup(() => [{ ip: '192.0.2.1' }]);
    expect(await ev.tick(T0, stop.signal)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('drops a repeat inside the Dedupe Window and raises again after it', async () => {
    const { ev } = setup(() => [{ ip: '192.0.2.1' }]);
    const raised = [];
    for (let m = 0; m <= 65; m += 5) raised.push((await ev.tick(T0 + m * MIN)).length);
    // Raised at 0, deduped until the window from that Alert ends at 60, raised again at 60.
    expect(raised).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
  });

  it('treats IP spellings of one address as one key', async () => {
    let i = 0;
    const { ev } = setup(() => [{ ip: ['2001:db8::1', '2001:DB8:0::1'][i++ % 2] }]);
    expect(await ev.tick(T0)).toHaveLength(1);
    expect(await ev.tick(T0 + 5 * MIN)).toHaveLength(0);
  });

  it('reports a failed query and runs the rule again when next due', async () => {
    let fail = true;
    const { ev, errors } = setup(() =>
      fail ? new Error('Loki refused the query') : [{ ip: '192.0.2.1' }],
    );
    expect(await ev.tick(T0)).toEqual([]);
    expect(errors).toEqual(['spike.rule.yaml: Loki refused the query']);
    fail = false;
    expect(await ev.tick(T0 + MIN)).toEqual([]);
    expect(await ev.tick(T0 + 5 * MIN)).toHaveLength(1);
  });

  it('keeps other rules running when one fails', async () => {
    const other = {
      ...parseRuleFile(RULE.replace('id: spike', 'id: other')),
      path: 'other.rule.yaml',
    };
    const { ev, errors } = setup((at) => (at === T0 ? [{ ip: '192.0.2.1' }] : []), [rule(), other]);
    expect((await ev.tick(T0)).map((a) => a.ruleId)).toEqual(['spike', 'other']);
    expect(errors).toEqual([]);
  });

  it('cuts a flood of firings short and says so', async () => {
    const many = Array.from({ length: MAX_FIRINGS + 5 }, (_, i) => ({
      ip: `10.0.${i >> 8}.${i & 255}`,
    }));
    const { ev, errors } = setup(() => many);
    expect(await ev.tick(T0)).toHaveLength(MAX_FIRINGS);
    expect(errors).toEqual([
      `spike.rule.yaml: query returned ${MAX_FIRINGS + 5} firings; only the first ${MAX_FIRINGS} were kept`,
    ]);
  });

  it('refuses to start when a rule names a Source with no reader', () => {
    const typo = {
      ...parseRuleFile(RULE.replace('source: app-logs', 'source: app-log')),
      path: 'x.rule.yaml',
    };
    expect(() => setup(() => [], [typo])).toThrow(
      'no configured Source reads these rules: x.rule.yaml (source app-log, logql)',
    );
  });

  it('refuses to start when the Source reads another query language', () => {
    const promql = {
      ...parseRuleFile(RULE.replace('language: logql', 'language: promql')),
      path: 'x.rule.yaml',
    };
    expect(() => setup(() => [], [promql])).toThrow(/x\.rule\.yaml \(source app-logs, promql\)/);
  });

  it('refuses to start when a rule has an evidence query its Source cannot read', () => {
    const { reader } = source(() => []);
    const numbers: SourceReader = {
      language: reader.language,
      query: (...a) => reader.query(...a),
    };
    const start = (r: ReturnType<typeof rule>) =>
      evaluator({
        teamId: 't' as TeamId,
        rules: [r],
        readers: new Map([['app-logs', numbers]]),
        onError: () => undefined,
      });
    expect(() => start(rule("evidence: 'e'\n"))).toThrow(
      'these rules have an evidence query, but their Source holds no log lines: spike.rule.yaml (source app-logs)',
    );
    expect(() => start(rule())).not.toThrow();
  });

  it('refuses to start when its Source refuses a rule, naming the reason', () => {
    const { reader } = source(() => []);
    const strict: SourceReader = {
      ...reader,
      validate: (f) => {
        if (f.query === 'q') throw new Error('query: q is not supported');
      },
    };
    const start = (r: ReturnType<typeof rule>) =>
      evaluator({
        teamId: 't' as TeamId,
        rules: [r],
        readers: new Map([['app-logs', strict]]),
        onError: () => undefined,
      });
    expect(() => start(rule())).toThrow(
      'these rules use syntax their Source does not support: spike.rule.yaml (query: q is not supported)',
    );
    expect(() => start({ ...rule(), query: 'ok' })).not.toThrow();
  });

  describe('Evidence Excerpts', () => {
    const withEvidence = () => [rule('evidence: \'{app="api"} |= "sign-in failed"\'\n')];
    const lines = () => [
      '{"msg":"sign-in failed","ip":"192.0.2.1","password":"hunter2"}',
      '{"msg":"sign-in failed","ip":"198.51.100.7"}',
      '{"msg":"sign-in failed","ip":"192.0.2.1","user":"sam@example.com"}',
    ];

    it("attaches each Alert's own lines, redacted, from one evidence query", async () => {
      const { ev, evidenceAsked } = setup(
        () => [{ ip: '192.0.2.1' }, { ip: '198.51.100.7' }],
        withEvidence(),
        lines,
      );
      const alerts = await ev.tick(T0);
      expect(alerts.map((a) => a.evidence)).toEqual([
        [
          '{"msg":"sign-in failed","ip":"192.0.2.1","password":"[redacted]"}',
          '{"msg":"sign-in failed","ip":"192.0.2.1","user":"[hidden]@example.com"}',
        ],
        ['{"msg":"sign-in failed","ip":"198.51.100.7"}'],
      ]);
      // The rule runs every 5 minutes, so the last 15 are read.
      expect(evidenceAsked).toEqual([
        { q: '{app="api"} |= "sign-in failed"', from: T0 - 15 * MIN, to: T0, limit: 1_000 },
      ]);
    });

    it("reads back over the rule's interval when it is longer than 15 minutes", async () => {
      const { ev, evidenceAsked } = setup(
        () => [{ ip: '192.0.2.1' }],
        [{ ...rule('evidence: q2\n'), everyMinutes: 60 }],
        lines,
      );
      await ev.tick(T0);
      expect(evidenceAsked.map((e) => e.from)).toEqual([T0 - 60 * MIN]);
    });

    it('asks nothing when no Alert is raised or the rule has no evidence query', async () => {
      const quiet = setup(() => [], withEvidence(), lines);
      await quiet.ev.tick(T0);
      expect(quiet.evidenceAsked).toEqual([]);
      const none = setup(() => [{ ip: '192.0.2.1' }], [rule()], lines);
      expect((await none.ev.tick(T0)).map((a) => a.evidence)).toEqual([[]]);
      expect(none.evidenceAsked).toEqual([]);
    });

    it('still raises the Alerts, without excerpts, when the evidence query fails', async () => {
      const { ev, errors } = setup(
        () => [{ ip: '192.0.2.1' }],
        withEvidence(),
        () => new Error('Loki refused the evidence query (HTTP 400): bad'),
      );
      const alerts = await ev.tick(T0);
      expect(alerts.map((a) => [a.keys, a.evidence])).toEqual([[{ ip: '192.0.2.1' }, []]]);
      expect(errors).toEqual([
        'spike.rule.yaml: evidence query: Loki refused the evidence query (HTTP 400): bad',
      ]);
    });

    it('reports a failed evidence query as a warning when given one, not a failed query', async () => {
      const { reader } = source(
        () => [{ ip: '192.0.2.1' }],
        () => new Error('bad'),
      );
      const errors: string[] = [];
      const warnings: string[] = [];
      const ev = evaluator({
        teamId: 'team-a' as TeamId,
        rules: withEvidence(),
        readers: new Map([['app-logs', reader]]),
        onError: (_, m) => errors.push(m),
        onWarning: (_, m) => warnings.push(m),
      });
      expect(await ev.tick(T0)).toHaveLength(1);
      expect([errors, warnings]).toEqual([[], ['evidence query: bad']]);
    });
  });
});
