import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pushTestLines, startTestLoki, type TestLoki } from '@nightgoose/source-loki/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { main, replay, replayWindow } from './replay.ts';

// Replay over synthetic fixtures of a made-up attack fires R1 to R3.
// fixtures/replay/attack.json is a made-up morning on documentation IPs:
// 1. 08:00 203.0.113.10 guesses passwords until the app's limiter blocks it (R1, R2).
// 2. 09:00 the attacker rotates to 203.0.113.11, blocked after two tries (R2 only).
// 3. 10:00 203.0.113.12 walks record IDs it does not own, getting 404s (R3).
// 4. All morning 192.0.2.1 is a normal user: one mistyped password and two ordinary 404s.
const fixtures = join(import.meta.dirname, '..', 'fixtures');
const appRules = join(import.meta.dirname, '..', '..', '..', 'starter-pack', 'app-logs');
const NOW = Date.UTC(2026, 11, 3);
let loki: TestLoki;
let dir: string;
beforeAll(async () => {
  loki = await startTestLoki();
  dir = await mkdtemp(join(tmpdir(), 'replay-'));
}, 180_000);
afterAll(async () => {
  await loki?.stop();
  await rm(dir, { recursive: true, force: true });
});

async function config(records: readonly unknown[], rules = appRules) {
  const tenant = `t-${randomUUID()}`;
  await pushTestLines(loki.url, tenant, records);
  const path = join(dir, `${tenant}.yaml`);
  await writeFile(
    path,
    `team: team-a\nrules: ${JSON.stringify(rules)}\nsources:\n  app-logs: { adapter: source-loki, loki_url: ${JSON.stringify(loki.url)}, tenant: ${tenant} }\n`,
  );
  return path;
}

async function run(args: string[]) {
  const out: string[] = [];
  const code = await main(args, {}, (l) => out.push(l), undefined, NOW);
  return { code, alerts: out.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe('replay', () => {
  it('fires R1 to R3 on the reference attack, and not for normal traffic', async () => {
    const attack = JSON.parse(await readFile(join(fixtures, 'replay', 'attack.json'), 'utf8'));
    const path = await config(attack);
    const { code, alerts } = await run([
      path,
      '--from',
      '2026-11-16T07:55Z',
      '--to',
      '2026-11-16T11:00Z',
    ]);
    expect(code).toBe(0);
    expect(
      alerts.map((a) => [a.ruleId, (a.keys as { ip: string }).ip, new Date(a.firedAt as number)]),
    ).toEqual([
      ['failed-sign-in-spike', '203.0.113.10', new Date('2026-11-16T08:02Z')],
      ['failed-sign-in-rate-limit', '203.0.113.10', new Date('2026-11-16T08:05Z')],
      ['failed-sign-in-rate-limit', '203.0.113.11', new Date('2026-11-16T09:01Z')],
      ['guessed-record-ids', '203.0.113.12', new Date('2026-11-16T10:05Z')],
    ]);
  }, 120_000);

  it('stops at the first failed query and exits 1, so a gap does not read as quiet', async () => {
    const path = join(dir, 'down.yaml');
    await writeFile(
      path,
      `team: team-a\nrules: ${JSON.stringify(appRules)}\nsources:\n  app-logs: { adapter: source-loki, loki_url: 'http://127.0.0.1:9' }\n`,
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(await run([path, '--from', '2026-11-16T08:00Z', '--to', '2026-11-17T08:00Z'])).toEqual(
        {
          code: 1,
          alerts: [],
        },
      );
      const failures = stderr.mock.calls.filter(([l]) => String(l).startsWith('rule '));
      expect(failures).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
  });

  it('warns on a failed evidence query and still sends the Alert, exiting 0', async () => {
    const rules = join(dir, 'bad-evidence');
    await mkdir(rules, { recursive: true });
    const rule = await readFile(join(appRules, 'failed-sign-in-spike.rule.yaml'), 'utf8');
    await writeFile(
      join(rules, 'r.rule.yaml'),
      rule.replace(/^evidence: .*$/m, `evidence: '{app="api"} |= '`),
    );
    const attack = JSON.parse(await readFile(join(fixtures, 'replay', 'attack.json'), 'utf8'));
    const path = await config(attack, rules);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const { code, alerts } = await run([
        path,
        '--from',
        '2026-11-16T08:00Z',
        '--to',
        '2026-11-16T08:05Z',
      ]);
      expect(code).toBe(0);
      expect(alerts.map((a) => [a.ruleId, a.evidence])).toEqual([['failed-sign-in-spike', []]]);
      const warnings = stderr.mock.calls.filter(([l]) => String(l).includes('evidence query'));
      expect(warnings).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
  });

  it('refuses bad arguments before reading the config', async () => {
    for (const args of [
      [],
      ['missing.yaml', '--from', '2026-11-16T08:00Z'],
      [
        'missing.yaml',
        '--from',
        '2026-11-16T08:00Z',
        '--from',
        '2026-11-16T08:00Z',
        '--to',
        '2026-11-16T09:00Z',
      ],
      ['missing.yaml', '--from', '2026-11-16T09:00Z', '--to', '2026-11-16T08:00Z'],
    ]) {
      expect(await run(args)).toEqual({ code: 2, alerts: [] });
    }
  });

  it('steps each whole minute in the window and stops when aborted', async () => {
    const at: number[] = [];
    const engine = { tick: async (now: number) => (at.push(now), []) };
    await replay(engine, Date.UTC(2026, 10, 16, 8, 0, 30), Date.UTC(2026, 10, 16, 8, 3), () => {});
    expect(at).toEqual([1, 2, 3].map((m) => Date.UTC(2026, 10, 16, 8, m)));
    const stop = new AbortController();
    stop.abort();
    at.length = 0;
    await replay(engine, 0, 10 * 60_000, () => {}, stop.signal);
    expect(at).toEqual([]);
  });
});

describe('replayWindow', () => {
  it.each([
    ['2026-11-16', '2026-11-17T00:00Z', 'times must be UTC'],
    ['2026-11-16T00:00+01:00', '2026-11-17T00:00Z', 'times must be UTC'],
    ['2026-02-30T00:00Z', '2026-03-01T00:00Z', 'not a real date'],
    ['2026-11-17T00:00Z', '2026-11-17T00:00Z', '--from must be before --to'],
    ['2026-12-02T00:00Z', '2026-12-04T00:00Z', '--to is in the future'],
    ['2026-10-01T00:00Z', '2026-11-02T00:00Z', 'longer than 31 days'],
  ])('refuses %s to %s', (from, to, reason) => {
    expect(replayWindow(from, to, NOW)).toContain(reason);
  });

  it('accepts a past window of up to 31 days', () => {
    expect(replayWindow('2026-10-01T00:00Z', '2026-11-01T00:00:00Z', NOW)).toEqual({
      from: Date.UTC(2026, 9, 1),
      to: Date.UTC(2026, 10, 1),
    });
  });
});
