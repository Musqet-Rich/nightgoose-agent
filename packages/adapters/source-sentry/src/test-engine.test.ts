import { parseRuleFile, runRuleTests } from '@nightgoose/rule-format';
import { describe, expect, it } from 'vite-plus/test';
import { sentryTestEngine } from './test-engine.ts';

const engine = sentryTestEngine();
const AT = '2026-11-14T10:10:00Z';
const at = Date.parse(AT);
const ev = (time: string, fields: Record<string, string>) => ({ at: time, fields });
const run = (query: string, input: unknown[]) => engine.run(query, at, input);

describe('sentryTestEngine', () => {
  it('fires once per group that meets count(), naming fields by their as names', async () => {
    const input = [
      ev('2026-11-14T10:01:00Z', { level: 'error', 'user.ip': '192.0.2.1' }),
      ev('2026-11-14T10:02:00Z', { level: 'error', 'user.ip': '192.0.2.1' }),
      ev('2026-11-14T10:03:00Z', { level: 'error', 'user.ip': '192.0.2.2' }),
      ev('2026-11-14T10:04:00Z', { level: 'info', 'user.ip': '192.0.2.2' }),
    ];
    expect(await run('level:error count():>=2 | by user.ip as ip | over 10m', input)).toEqual([
      { ip: '192.0.2.1' },
    ]);
    expect(await run('level:error count():>1 | by user.ip as ip | over 10m', input)).toHaveLength(
      1,
    );
    expect(await run('level:error | by user.ip as ip | over 10m', input)).toHaveLength(2);
  });

  it('counts events from the start of the window up to, not including, its end', async () => {
    const input = [
      ev('2026-11-14T10:00:00Z', { level: 'error' }),
      ev(AT, { level: 'error' }),
      ev('2026-11-14T09:59:59.999Z', { level: 'error' }),
    ];
    expect(await run('count():>=1 | by level | over 10m', input)).toEqual([{ level: 'error' }]);
    expect(await run('count():>=2 | by level | over 10m', input)).toEqual([]);
  });

  it('matches exactly and case-sensitively, an absent field as empty', async () => {
    const input = [ev('2026-11-14T10:01:00Z', { level: 'Error' }), ev('2026-11-14T10:01:00Z', {})];
    expect(await run('level:error | by level | over 10m', input)).toEqual([]);
    // The event with no level passes the negation and groups under an empty value.
    expect(await run('!level:Error | by level | over 10m', input)).toEqual([{ level: '' }]);
    expect(await run('has:level | by level | over 10m', input)).toEqual([{ level: 'Error' }]);
    expect(await run('!has:level | by level | over 10m', input)).toEqual([{ level: '' }]);
    expect(await run('level:[x, Error] | by level | over 10m', input)).toHaveLength(1);
    expect(await run('!level:[x, Error] | by level | over 10m', input)).toEqual([{ level: '' }]);
  });

  it('never lets a negated environment match hold for an event with no environment', async () => {
    const input = [
      ev('2026-11-14T10:01:00Z', { environment: 'prod', level: 'a' }),
      ev('2026-11-14T10:01:00Z', { level: 'b' }),
    ];
    for (const q of ['!environment:dev', '!environment:[dev, test]', '!environment:d*']) {
      expect(await run(`${q} | by level | over 10m`, input)).toEqual([{ level: 'a' }]);
    }
    expect(await run('!has:environment | by level | over 10m', input)).toEqual([{ level: 'b' }]);
  });

  it('matches wildcards on the whole value ignoring case, and across line breaks', async () => {
    const input = [
      ev('2026-11-14T10:01:00Z', { 'user.email': 'Eve@Example.com' }),
      ev('2026-11-14T10:01:00Z', { 'user.email': 'eve@example.com.evil' }),
      ev('2026-11-14T10:01:00Z', { 'user.email': 'x\n@example.com' }),
    ];
    expect(await run('user.email:*@example.com | by user.email as e | over 10m', input)).toEqual([
      { e: 'Eve@Example.com' },
      { e: 'x\n@example.com' },
    ]);
    expect(await run('user.email:e?e* | by user.email as e | over 10m', input)).toEqual([]);
  });

  it('matches message as text inside, folding ASCII case only', async () => {
    const input = [
      ev('2026-11-14T10:01:00Z', { message: 'Sign-in FAILED for x', level: 'a' }),
      ev('2026-11-14T10:01:00Z', { message: 'ÉCHEC failed', level: 'b' }),
    ];
    expect(await run('message:"sign-in failed" | by level | over 10m', input)).toEqual([
      { level: 'a' },
    ]);
    expect(await run('!message:"sign-in failed" | by level | over 10m', input)).toEqual([
      { level: 'b' },
    ]);
  });

  it('compares IPs as addresses', async () => {
    const input = [ev('2026-11-14T10:01:00Z', { 'user.ip': '2001:DB8:0::1' })];
    expect(await run('user.ip:2001:db8::1 | by user.ip as ip | over 10m', input)).toEqual([
      { ip: '2001:db8::1' },
    ]);
  });

  it.each([
    [[{ at: AT }], /fields must map/],
    [[{ at: 'yesterday', fields: {} }], /at must be a UTC time/],
    [[{ at: AT, fields: {}, extra: 1 }], /unknown field extra/],
    [[ev(AT, { release: '1.0' })], /release is not a supported field/],
    [[ev(AT, { 'tags[level]': 'error' })], /tags\[level\] is not a supported field/],
    [[ev(AT, { level: '' })], /leave out a missing one/],
    [[ev(AT, { 'user.ip': 'x' })], /must be an IP address/],
  ])('refuses a bad record %#', async (input, reason) => {
    await expect(run('| by level | over 1m', input)).rejects.toThrow(reason);
  });
});

const RULE = `
id: error-spike-per-ip
name: Error spike per IP
severity: medium
source: app-errors
language: sentry
query: 'level:error count():>=2 | by user.ip as ip | over 10m'
group_by: [ip]
next_steps: [Check the IP]
tests:
  - name: two errors fire
    at: ${AT}
    input:
      - { at: 2026-11-14T10:01:00Z, fields: { level: error, user.ip: 192.0.2.1 } }
      - { at: 2026-11-14T10:02:00Z, fields: { level: error, user.ip: 192.0.2.1 } }
    fires: [{ ip: 192.0.2.1 }]
  - name: one error does not
    at: ${AT}
    input:
      - { at: 2026-11-14T10:01:00Z, fields: { level: error, user.ip: 192.0.2.1 } }
    fires: []
`;

describe('a Sentry rule file', () => {
  it('passes its tests', async () => {
    const results = await runRuleTests(parseRuleFile(RULE), [engine]);
    expect(results.every((r) => r.passed)).toBe(true);
  });

  it.each([
    ["'level:error OR level:fatal | by user.ip as ip | over 10m'", /^query: OR and AND/],
    [
      "'level:error | by user.ip as addr | over 10m'",
      /by names \(addr\) must be the rule's group_by \(ip\)/,
    ],
  ])('fails every case of a rule whose query is refused: %s', async (query, reason) => {
    const file = parseRuleFile(RULE.replace(/^query: .*$/m, `query: ${query}`));
    const results = await runRuleTests(file, [engine]);
    expect(results).toHaveLength(2);
    for (const r of results) expect(r.error).toMatch(reason);
  });

  it('fails a rule whose evidence is refused', async () => {
    const file = parseRuleFile(RULE.replace(/^query:/m, "evidence: 'count():>1'\nquery:"));
    const [r] = await runRuleTests(file, [engine]);
    expect(r?.error).toMatch(/^evidence: .*count/);
  });
});
