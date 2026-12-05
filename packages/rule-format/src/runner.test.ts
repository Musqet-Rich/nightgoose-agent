import { describe, expect, it } from 'vite-plus/test';
import { parseRuleFile } from './rule-file.ts';
import { GOOD } from './test-rule.ts';
import { runRuleTests, type QueryEngine } from './runner.ts';

// A tiny engine for these tests: input lines are "failed <ip>", and the query is
// "count failed > N", firing once per IP with more than N lines.
const lines: QueryEngine = {
  language: 'test-lines',
  run(query, _at, input) {
    const limit = Number(/> (\d+)$/.exec(query)?.[1]);
    const counts = new Map<string, number>();
    for (const line of input) {
      const ip = String(line).split(' ')[1] ?? '';
      counts.set(ip, (counts.get(ip) ?? 0) + 1);
    }
    return Promise.resolve([...counts].filter(([, n]) => n > limit).map(([ip]) => ({ ip })));
  },
};

const file = (text = GOOD) => parseRuleFile(text);

describe('runRuleTests', () => {
  it('passes when every case fires as expected', async () => {
    const results = await runRuleTests(file(), [lines]);
    expect(results).toEqual([
      { name: 'three failures from one IP fire', passed: true, missing: [], unexpected: [] },
      { name: 'two failures do not fire', passed: true, missing: [], unexpected: [] },
    ]);
  });

  it('fails a case that should fire but does not', async () => {
    const [first] = await runRuleTests(file(GOOD.replace('count failed > 2', 'count failed > 5')), [
      lines,
    ]);
    expect(first).toMatchObject({ passed: false, missing: [{ ip: '192.0.2.1' }], unexpected: [] });
  });

  it('fails a case that should not fire but does', async () => {
    const [, second] = await runRuleTests(
      file(GOOD.replace('count failed > 2', 'count failed > 1')),
      [lines],
    );
    expect(second).toMatchObject({ passed: false, missing: [], unexpected: [{ ip: '192.0.2.1' }] });
  });

  it('fails when the wrong key fires', async () => {
    const text = GOOD.replace('      - ip: 192.0.2.1', '      - ip: 192.0.2.9');
    const [first] = await runRuleTests(file(text), [lines]);
    expect(first).toMatchObject({
      passed: false,
      missing: [{ ip: '192.0.2.9' }],
      unexpected: [{ ip: '192.0.2.1' }],
    });
  });

  it('compares IPs by address, not spelling', async () => {
    const text = GOOD.replace(/failed 192\.0\.2\.1/g, 'failed 2001:DB8::1').replace(
      '      - ip: 192.0.2.1',
      "      - ip: '2001:db8:0::1'",
    );
    const [first] = await runRuleTests(file(text), [lines]);
    expect(first?.passed).toBe(true);
  });

  it('counts repeat firings of one key as one Alert', async () => {
    const twice: QueryEngine = {
      ...lines,
      run: () => Promise.resolve([{ ip: '192.0.2.1' }, { ip: '192.0.2.1' }]),
    };
    const [first, second] = await runRuleTests(file(), [twice]);
    expect(first?.passed).toBe(true);
    expect(second?.passed).toBe(false);
  });

  it('fails every case when no engine handles the language', async () => {
    const results = await runRuleTests(file(), []);
    expect(
      results.every((r) => !r.passed && r.error === 'no test engine for language test-lines'),
    ).toBe(true);
  });

  it('fails every case of a rule with an evidence query its Source cannot read', async () => {
    let calls = 0;
    const numbers: QueryEngine = {
      ...lines,
      logLines: false,
      run: (...a) => {
        calls++;
        return lines.run(...a);
      },
    };
    const withEvidence = file(GOOD.replace(/^query:/m, "evidence: 'failed'\nquery:"));
    const results = await runRuleTests(withEvidence, [numbers]);
    expect(results.map((r) => [r.passed, r.error])).toEqual([
      [false, 'a test-lines rule cannot have an evidence query: its Source holds no log lines'],
      [false, 'a test-lines rule cannot have an evidence query: its Source holds no log lines'],
    ]);
    expect(calls).toBe(0);
    // Without one, the same engine runs the rule.
    expect((await runRuleTests(file(), [numbers])).every((r) => r.passed)).toBe(true);
  });

  it('fails every case of a rule its engine refuses, without running it', async () => {
    let calls = 0;
    const strict: QueryEngine = {
      ...lines,
      validate: (f) => {
        if (f.query.includes('failed')) throw new Error('query: failed is not supported');
      },
      run: (...a) => {
        calls++;
        return lines.run(...a);
      },
    };
    const results = await runRuleTests(file(), [strict]);
    expect(results.map((r) => [r.passed, r.error])).toEqual([
      [false, 'query: failed is not supported'],
      [false, 'query: failed is not supported'],
    ]);
    expect(calls).toBe(0);
  });

  it('fails a case whose engine throws, and carries on', async () => {
    let calls = 0;
    const flaky: QueryEngine = {
      language: 'test-lines',
      run: (q, at, input) => {
        calls++;
        if (calls === 1) return Promise.reject(new Error('query did not parse'));
        return lines.run(q, at, input);
      },
    };
    const [first, second] = await runRuleTests(file(), [flaky]);
    expect(first).toMatchObject({ passed: false, error: 'query did not parse' });
    expect(second?.passed).toBe(true);
  });

  it('passes the query, time and input to the engine', async () => {
    const seen: unknown[] = [];
    const spy: QueryEngine = {
      language: 'test-lines',
      run: (q, at, input) => {
        seen.push([q, at, input.length]);
        return lines.run(q, at, input);
      },
    };
    await runRuleTests(file(), [spy]);
    expect(seen).toEqual([
      ['count failed > 2', Date.UTC(2026, 10, 14, 10, 5), 3],
      ['count failed > 2', Date.UTC(2026, 10, 14, 10, 5, 0, 250), 2],
    ]);
  });
});
