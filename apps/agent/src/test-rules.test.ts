import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { lokiTestEngine } from '@nightgoose/source-loki';
import { startTestLoki, type TestLoki } from '@nightgoose/source-loki/testing';
import { prometheusTestEngine } from '@nightgoose/source-prometheus';
import { testPrometheus, type TestPrometheusHandle } from '@nightgoose/source-prometheus/testing';
import { sentryTestEngine } from '@nightgoose/source-sentry';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { testRules } from './test-rules.ts';

// These tests run rules on a real, throwaway Loki and Prometheus in Docker.
const fixtures = join(import.meta.dirname, '..', 'fixtures');
const pack = join(import.meta.dirname, '..', '..', '..', 'starter-pack');
const cli = join(import.meta.dirname, 'test-rules.ts');
const at = Date.UTC(2026, 10, 14, 10, 5);
const line = (ip: string, time = '2026-11-14T10:04:00Z') => ({
  at: time,
  labels: { app: 'api' },
  line: JSON.stringify({ msg: 'sign-in failed', ip }),
});
const COUNT = 'sum by (ip) (count_over_time({app="api"} | json [5m]))';

let loki: TestLoki;
let prometheus: TestPrometheusHandle;
const engines = () => [
  lokiTestEngine(loki.url),
  prometheusTestEngine(prometheus),
  sentryTestEngine(),
];
beforeAll(async () => {
  loki = await startTestLoki();
  prometheus = testPrometheus();
}, 180_000);
afterAll(async () => {
  await Promise.all([loki?.stop(), prometheus?.stop()]);
});
const R8 = join(pack, 'host-metrics', 'host-security-updates.rule.yaml');

describe('testRules', () => {
  it('passes the Starter Pack', async () => {
    // Every rule in the Starter Pack must pass, so a rule there with a failing case fails
    // pnpm check.
    const report = await testRules(pack, engines());
    expect(report.lines.filter((l) => !l.startsWith('pass '))).toEqual([]);
    expect(report.ok).toBe(true);
    // The Sentry rules are held out of a release (scripts/export-agent.ts), so the published
    // Starter Pack has none.
    const sentry = existsSync(join(pack, 'app-errors'))
      ? [
          'pass app-errors/failed-sign-in-rate-limit.rule.yaml',
          'pass app-errors/failed-sign-in-spike.rule.yaml',
        ]
      : [];
    expect(report.lines.map((l) => l.replace(/ \(.*/, ''))).toEqual([
      ...sentry,
      'pass app-logs/account-lockout-wave.rule.yaml',
      'pass app-logs/failed-sign-in-rate-limit.rule.yaml',
      'pass app-logs/failed-sign-in-spike.rule.yaml',
      'pass app-logs/guessed-record-ids.rule.yaml',
      'pass app-logs/invoice-creation-spike.rule.yaml',
      'pass app-logs/password-reset-flood.rule.yaml',
      'pass app-logs/staff-sign-in-new-ip.rule.yaml',
      'pass findings/cloud-high-severity-finding.rule.yaml',
      'pass findings/server-breach-scan-difference.rule.yaml',
      'pass findings/server-code-changed.rule.yaml',
      'pass host-metrics/host-security-updates.rule.yaml',
    ]);
  }, 120_000);

  it('fails a PromQL rule with an evidence query', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'evidence-'));
    try {
      const text = await readFile(R8, 'utf8');
      await writeFile(
        join(dir, 'r8.rule.yaml'),
        text.replace('group_by:', "evidence: 'node_reboot_required'\ngroup_by:"),
      );
      const report = await testRules(dir, engines());
      expect(report.ok).toBe(false);
      expect(report.lines[0]).toBe(
        'FAIL r8.rule.yaml: security updates pending for four days fire: a promql rule cannot have an evidence query: its Source holds no log lines',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails a rule whose test case is wrong, naming the case and key', async () => {
    const report = await testRules(join(fixtures, 'failing-rules'), engines());
    expect(report).toEqual({
      ok: false,
      lines: [
        'FAIL failed-sign-in-spike.rule.yaml: five failures from one IP in five minutes fire: did not fire for ip="198.51.100.7"',
      ],
    });
  });

  it('fails a folder with no rules', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'no-rules-'));
    try {
      const report = await testRules(empty, engines());
      expect(report.ok).toBe(false);
      expect(report.lines[0]).toMatch(/no rule files/);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});

describe('lokiTestEngine on Loki', () => {
  it('returns one firing per series, with its labels as fields', async () => {
    const engine = lokiTestEngine(loki.url);
    const input = [line('192.0.2.1'), line('192.0.2.1', '2026-11-14T10:04:01Z'), line('192.0.2.2')];
    const got = await engine.run(`${COUNT} >= 2`, at, input);
    expect(got).toEqual([{ ip: '192.0.2.1' }]);
  });

  it('keeps each case to its own lines', async () => {
    const engine = lokiTestEngine(loki.url);
    expect(await engine.run(COUNT, at, [line('192.0.2.1')])).toHaveLength(1);
    expect(await engine.run(COUNT, at, [])).toEqual([]);
  });

  it('evaluates at the case time, over past dates', async () => {
    const engine = lokiTestEngine(loki.url);
    const old = [line('192.0.2.1', '2025-01-01T00:00:00Z')];
    expect(await engine.run(COUNT, Date.UTC(2025, 0, 1, 0, 1), old)).toHaveLength(1);
    expect(await engine.run(COUNT, Date.UTC(2025, 0, 1, 0, 6), old)).toEqual([]);
  });

  it("reports Loki's error for a query that does not parse", async () => {
    const engine = lokiTestEngine(loki.url);
    await expect(engine.run('sum(rate({app="api"}[5m]', at, [])).rejects.toThrow(
      /Loki refused the query \(HTTP 400\): .*parse error/,
    );
  });

  it('refuses a log query, which has no series to fire on', async () => {
    const engine = lokiTestEngine(loki.url);
    await expect(engine.run('{app="api"}', at, [line('192.0.2.1')])).rejects.toThrow(
      /Loki refused the query \(HTTP 400\): log queries are not supported/,
    );
  });

  it('refuses a query that returns a single number', async () => {
    const engine = lokiTestEngine(loki.url);
    await expect(engine.run('1 + 1', at, [])).rejects.toThrow(/metric query/);
  });

  it('counts identical lines at the same instant once, as Loki does', async () => {
    const engine = lokiTestEngine(loki.url);
    const twice = [line('192.0.2.1'), line('192.0.2.1')];
    expect(await engine.run(`${COUNT} >= 2`, at, twice)).toEqual([]);
  });
});

describe('test-rules command', () => {
  const run = promisify(execFile);
  const exitCode = (args: string[]) =>
    run('node', [cli, ...args]).then(
      () => 0,
      (e: { code?: number }) => e.code,
    );

  it('exits 0 for passing rules and 1 for failing ones', async () => {
    expect(await exitCode([pack, '--loki-url', loki.url])).toBe(0);
    expect(await exitCode([join(fixtures, 'failing-rules'), '--loki-url', loki.url])).toBe(1);
  }, 120_000);

  it('uses Loki only for LogQL rules', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'promql-'));
    try {
      await copyFile(R8, join(dir, 'r8.rule.yaml'));
      // Nothing listens on port 9, so any LogQL case would fail.
      expect(await exitCode([dir, '--loki-url', 'http://127.0.0.1:9'])).toBe(0);
      await copyFile(
        join(pack, 'app-logs', 'failed-sign-in-spike.rule.yaml'),
        join(dir, 'r1.rule.yaml'),
      );
      expect(await exitCode([dir, '--loki-url', 'http://127.0.0.1:9'])).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('runs Sentry rules on the evaluator, with no Loki', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sentry-'));
    const rule = (query: string) => `
id: error-spike
name: Error spike per IP
severity: low
source: app-errors
language: sentry
query: '${query} | by user.ip as ip | over 10m'
group_by: [ip]
next_steps: [Check the IP]
tests:
  - name: fires
    at: 2026-11-14T10:05:00Z
    input: [{ at: 2026-11-14T10:01:00Z, fields: { level: error, user.ip: 192.0.2.1 } }]
    fires: [{ ip: 192.0.2.1 }]
  - name: does not fire
    at: 2026-11-14T10:05:00Z
    input: []
    fires: []
`;
    try {
      await writeFile(join(dir, 'a.rule.yaml'), rule('level:error'));
      expect(await exitCode([dir, '--loki-url', 'http://127.0.0.1:9'])).toBe(0);
      // Syntax outside the subset fails the rule.
      await writeFile(join(dir, 'a.rule.yaml'), rule('level:error OR level:fatal'));
      expect(await exitCode([dir, '--loki-url', 'http://127.0.0.1:9'])).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('exits 2 with usage for bad arguments', async () => {
    expect(await exitCode([])).toBe(2);
    expect(await exitCode([pack, '--loki-url'])).toBe(2);
    expect(await exitCode(['a', 'b', '--loki-url', loki.url])).toBe(2);
  });
});
