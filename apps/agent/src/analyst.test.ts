import type {
  Alert,
  AlertId,
  AlertKey,
  LlmReply,
  LlmRequest,
  RuleId,
  TeamId,
} from '@nightgoose/core';
import { encodeAgentMessage, explanationMessage } from '@nightgoose/protocol';
import { describe, expect, it } from 'vite-plus/test';
import {
  type Account,
  analyst,
  analystProvider,
  type Answer,
  CANNOT,
  type Draft,
  type Explanation,
  MAX_KNOWN,
  MAX_WAITING,
} from './analyst.ts';

const NOW = Date.UTC(2026, 11, 4, 12);
let n = 0;
const alert = (over: Partial<Alert> = {}): Alert => ({
  id: `a-${++n}` as AlertId,
  teamId: 't' as TeamId,
  ruleId: 'failed-sign-in-spike' as RuleId,
  ruleName: 'Failed sign-in spike per IP',
  severity: 'high',
  firedAt: NOW,
  keys: { ip: '192.0.2.1' },
  key: 'k' as AlertKey,
  nextSteps: [],
  evidence: ['POST /login 401'],
  ...over,
});

// A stand-in LLM: answers each request with `answer`, recording what it was asked.
function fake(answer: (r: LlmRequest) => LlmReply | Promise<LlmReply>) {
  const asked: LlmRequest[] = [];
  return {
    asked,
    provider: {
      complete: async (r: LlmRequest) => {
        asked.push(r);
        return await answer(r);
      },
    },
  };
}

function run(
  provider: { complete: (r: LlmRequest) => Promise<LlmReply> },
  dailyTokens = 1000,
  now = () => NOW,
) {
  const done: Explanation[] = [];
  const answers: Answer[] = [];
  const logged: string[] = [];
  const accounts: Account[] = [];
  const drafts: Draft[] = [];
  const a = analyst({
    provider,
    dailyTokens,
    done: (e) => done.push(e),
    answered: (x) => answers.push(x),
    accounted: (x) => accounts.push(x),
    drafted: (x) => drafts.push(x),
    log: (l) => logged.push(l),
    now,
  });
  return { a, done, answers, logged, accounts, drafts };
}

describe('the Analyst in the Agent', () => {
  it('explains each Alert, redacting what it wrote', async () => {
    const f = fake(() => ({
      text: 'Someone tried password=hunter2 and the key AKIAABCDEFGHIJKLMNOP from 192.0.2.1.\nCheck it.',
      inputTokens: 10,
      outputTokens: 5,
    }));
    const r = run(f.provider);
    const x = alert();
    r.a.explain(x);
    await r.a.idle();
    expect(r.done).toEqual([
      {
        alertId: x.id,
        text: 'Someone tried password=[redacted] and the key [redacted] from 192.0.2.1.\nCheck it.',
      },
    ]);
    expect(f.asked[0]?.user).toContain('POST /login 401');
  });

  it('stops for the day once the budget is spent, saying so once', async () => {
    let clock = NOW;
    const f = fake(() => ({ text: 'Fine.', inputTokens: 600, outputTokens: 0 }));
    const r = run(f.provider, 1000, () => clock);
    for (let i = 0; i < 4; i++) r.a.explain(alert());
    await r.a.idle();
    expect(f.asked).toHaveLength(2);
    expect(r.done).toHaveLength(2);
    expect(r.logged).toEqual([
      'analyst budget spent for 2026-12-04: Alerts go unexplained until tomorrow (UTC)',
    ]);
    clock = Date.UTC(2026, 11, 5, 0, 1);
    r.a.explain(alert());
    await r.a.idle();
    expect(f.asked).toHaveLength(3);
  });

  it('counts a failed call against the budget, and carries on', async () => {
    let calls = 0;
    const f = fake(() => {
      calls += 1;
      if (calls === 1)
        throw Object.assign(new Error('Anthropic declined to answer'), {
          inputTokens: 900,
          outputTokens: 200,
        });
      return { text: 'Fine.', inputTokens: 1, outputTokens: 1 };
    });
    const r = run(f.provider, 1000);
    r.a.explain(alert());
    r.a.explain(alert());
    await r.a.idle();
    expect(r.logged).toContain('analyst: Anthropic declined to answer');
    expect(f.asked).toHaveLength(1);
    expect(r.done).toEqual([]);
  });

  it('explains one at a time, and leaves a flood unexplained, saying so to a question or draft', async () => {
    let release = () => {};
    let inFlight = 0;
    let most = 0;
    const f = fake(async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      inFlight -= 1;
      return { text: 'Fine.', inputTokens: 0, outputTokens: 0 };
    });
    const r = run(f.provider, 1e9);
    for (let i = 0; i < MAX_WAITING + 3; i++) r.a.explain(alert());
    expect(r.logged.filter((l) => l.includes('dropped until there is room'))).toHaveLength(1);
    // A question or a draft that finds the queue full is told so at once.
    r.a.ask({ id: 'q-full', about: { kind: 'alert', id: 'a-1' }, text: 'Why?' });
    r.a.draft({ id: 'd-full', alertIds: ['a-1'] });
    expect(r.answers).toEqual([{ questionId: 'q-full', text: CANNOT.busy }]);
    expect(r.drafts).toEqual([{ draftId: 'd-full', text: CANNOT.busy }]);
    while (r.done.length < MAX_WAITING) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      release();
    }
    await r.a.idle();
    expect(most).toBe(1);
  });

  it('redacts a secret before cutting the text, so a cut cannot hide it', async () => {
    const f = fake(() => ({
      text: `${'a '.repeat(995)}AKIAABCDEFGHIJKLMNOP`,
      inputTokens: 1,
      outputTokens: 1,
    }));
    const r = run(f.provider);
    r.a.explain(alert());
    await r.a.idle();
    expect(r.done[0]?.text).not.toContain('AKIA');
  });

  it('only ever writes what the protocol accepts', async () => {
    const texts = [
      'Suspicious \u{1f600} sign-in from \u{1d400}\u{1d42d}\u{1d42d} '.repeat(80),
      `${'\u200b\u202e\u0007'.repeat(900)}\r\n${'\t'.repeat(10)}`,
      'a\n'.repeat(3000),
    ];
    const f = fake(() => ({
      text: texts[f.asked.length - 1] ?? '',
      inputTokens: 1,
      outputTokens: 1,
    }));
    const r = run(f.provider);
    for (const _ of texts) r.a.explain(alert());
    await r.a.idle();
    expect(r.done).toHaveLength(texts.length);
    for (const e of r.done) {
      expect(() => encodeAgentMessage(explanationMessage(e.alertId, e.text))).not.toThrow();
    }
  });

  it('logs no failure for a call cut short by a stop', async () => {
    const stop = new AbortController();
    const logged: string[] = [];
    const a = analyst({
      provider: {
        complete: () => {
          stop.abort();
          return Promise.reject(new Error('Anthropic did not answer'));
        },
      },
      dailyTokens: 1000,
      done: () => {},
      answered: () => {},
      accounted: () => {},
      drafted: () => {},
      log: (l) => logged.push(l),
      signal: stop.signal,
    });
    a.explain(alert());
    await a.idle();
    expect(logged).toEqual([]);
  });

  it('answers a question about an Alert it raised, from that Alert, redacted', async () => {
    const f = fake((r) => ({
      text: r.system.includes('question')
        ? 'It came from 192.0.2.1 with password=hunter2 today.'
        : 'Explained.',
      inputTokens: 1,
      outputTokens: 1,
    }));
    const r = run(f.provider);
    const x = alert();
    r.a.explain(x);
    r.a.ask({ id: 'q-1', about: { kind: 'alert', id: x.id }, text: 'Where from?' });
    await r.a.idle();
    expect(r.answers).toEqual([
      { questionId: 'q-1', text: 'It came from 192.0.2.1 with password=[redacted] today.' },
    ]);
    expect(f.asked[1]?.user).toContain('<question>\n"Where from?"\n</question>');
    expect(f.asked[1]?.user).toContain('POST /login 401');
  });

  it("writes an account of the day's Alerts, redacted, and none for a quiet day", async () => {
    const f = fake((r) => ({
      text: r.system.includes('Daily Summary')
        ? 'Two spikes from 192.0.2.1 and sam@example.test; password=hunter2 was sent once.'
        : 'Explained.',
      inputTokens: 1,
      outputTokens: 1,
    }));
    // Started at 08:00 on the 4th, so it saw all of the day the account is for.
    const r = run(f.provider, 1000, () => Date.UTC(2026, 11, 4, 8));
    // The Daily Summary for 5 December covers 08:00 on the 4th up to 08:00 on the 5th.
    const at = (h: number) => Date.UTC(2026, 11, 4, h);
    const before = alert({ firedAt: at(8) - 1 });
    const first = alert({ firedAt: at(8) });
    const last = alert({ firedAt: at(32) - 1, keys: { user: 'sam@example.test' } });
    const after = alert({ firedAt: at(32) });
    for (const x of [before, first, last, after]) r.a.explain(x);
    r.a.account('2026-12-05');
    r.a.account('2026-12-03');
    await r.a.idle();
    expect(r.accounts).toEqual([
      {
        day: '2026-12-05',
        text: 'Two spikes from 192.0.2.1 and sam@example.test; password=[redacted] was sent once.',
      },
    ]);
    const asked = f.asked.find((q) => q.system.includes('Daily Summary'))!;
    expect(asked.user).toContain('"total": 2');
    expect(asked.user).toContain(new Date(first.firedAt).toISOString());
    expect(asked.user).not.toContain(new Date(before.firedAt).toISOString());
    expect(asked.user).not.toContain(new Date(after.firedAt).toISOString());
    expect(f.asked.filter((q) => q.system.includes('Daily Summary'))).toHaveLength(1);
  });

  it('writes no account of a day it did not see from the start', async () => {
    const f = fake(() => ({ text: 'Fine.', inputTokens: 1, outputTokens: 1 }));
    // Started more than a minute into the 24 hours, as after a restart.
    const r = run(f.provider, 1000, () => Date.UTC(2026, 11, 4, 8, 1, 0, 1));
    r.a.explain(alert({ firedAt: Date.UTC(2026, 11, 4, 9) }));
    r.a.account('2026-12-05');
    await r.a.idle();
    expect(r.accounts).toEqual([]);
    expect(f.asked.filter((q) => q.system.includes('Daily Summary'))).toEqual([]);
    expect(r.logged).toContain(
      'analyst: no account for 2026-12-05, as this Agent started part way through it',
    );
  });

  it('counts every Alert of the day in an account, past those it still holds', async () => {
    const f = fake(() => ({ text: 'Busy day.', inputTokens: 0, outputTokens: 0 }));
    const r = run(f.provider, 1000, () => Date.UTC(2026, 11, 4, 8));
    const at = Date.UTC(2026, 11, 4, 9);
    for (let i = 0; i < MAX_KNOWN + 5; i++) r.a.explain(alert({ firedAt: at + i }));
    // One from the day before is not counted.
    r.a.explain(alert({ firedAt: Date.UTC(2026, 11, 4, 7) }));
    await r.a.idle();
    r.a.account('2026-12-05');
    await r.a.idle();
    const asked = f.asked.find((q) => q.system.includes('Daily Summary'))!;
    expect(asked.user).toContain(`"total": ${MAX_KNOWN + 5}`);
    expect(r.accounts).toEqual([{ day: '2026-12-05', text: 'Busy day.' }]);
  });

  it('answers what it cannot put to the model with a fixed answer', async () => {
    let fail = false;
    const f = fake(() => {
      if (fail) throw new Error('Anthropic did not answer');
      return { text: 'Fine.', inputTokens: 600, outputTokens: 0 };
    });
    const r = run(f.provider, 1000);
    const x = alert();
    r.a.explain(x);
    r.a.ask({ id: 'q-i', about: { kind: 'incident', id: 'i-1' }, text: 'Why?' });
    r.a.ask({ id: 'q-u', about: { kind: 'alert', id: 'a-gone' }, text: 'Why?' });
    await r.a.idle();
    fail = true;
    r.a.ask({ id: 'q-f', about: { kind: 'alert', id: x.id }, text: 'Why?' });
    await r.a.idle();
    fail = false;
    r.a.explain(alert());
    await r.a.idle();
    r.a.ask({ id: 'q-b', about: { kind: 'alert', id: x.id }, text: 'Why?' });
    await r.a.idle();
    expect(r.answers).toEqual([
      { questionId: 'q-i', text: CANNOT.incident },
      { questionId: 'q-u', text: CANNOT.unknown },
      { questionId: 'q-f', text: CANNOT.failed },
      { questionId: 'q-b', text: CANNOT.budget },
    ]);
  });

  it('drafts an Executive Summary from the Alerts asked about that it holds, redacted', async () => {
    const f = fake((r) => ({
      text: r.system.includes('Executive Summary')
        ? 'Someone tried password=hunter2 from 192.0.2.1.\nNo sign-in worked.'
        : 'Explained.',
      inputTokens: 1,
      outputTokens: 1,
    }));
    const r = run(f.provider);
    const held = alert({ evidence: ['POST /login 401 user=sam'] });
    const other = alert({ evidence: ['GET /admin 403'] });
    r.a.explain(held);
    r.a.explain(other);
    r.a.draft({ id: 'd-1', alertIds: [held.id, 'a-gone'] });
    await r.a.idle();
    expect(r.drafts).toEqual([
      {
        draftId: 'd-1',
        text: 'Someone tried password=[redacted] from 192.0.2.1.\nNo sign-in worked.',
      },
    ]);
    const asked = f.asked.find((q) => q.system.includes('Executive Summary'))!;
    expect(asked.user).toContain('POST /login 401 user=sam');
    expect(asked.user).not.toContain('GET /admin 403');
  });

  it('answers a draft it cannot put to the model with a fixed text, once', async () => {
    let fail = false;
    const f = fake(() => {
      if (fail) throw new Error('Anthropic did not answer');
      return { text: 'Fine.', inputTokens: 600, outputTokens: 0 };
    });
    const r = run(f.provider, 1000);
    const x = alert();
    r.a.explain(x);
    r.a.draft({ id: 'd-u', alertIds: ['a-gone'] });
    await r.a.idle();
    fail = true;
    r.a.draft({ id: 'd-f', alertIds: [x.id] });
    await r.a.idle();
    fail = false;
    r.a.explain(alert());
    await r.a.idle();
    r.a.draft({ id: 'd-b', alertIds: [x.id] });
    // Sent again after a reconnect: taken once.
    r.a.draft({ id: 'd-b', alertIds: [x.id] });
    await r.a.idle();
    expect(r.drafts).toEqual([
      { draftId: 'd-u', text: CANNOT.unheld },
      { draftId: 'd-f', text: CANNOT.failed },
      { draftId: 'd-b', text: CANNOT.budget },
    ]);
  });

  it('takes each question once, though the Control Plane sends it again', async () => {
    const f = fake(() => ({ text: 'Fine.', inputTokens: 1, outputTokens: 1 }));
    const r = run(f.provider);
    const x = alert();
    r.a.explain(x);
    const q = { id: 'q-1', about: { kind: 'alert' as const, id: x.id }, text: 'Why?' };
    r.a.ask(q);
    r.a.ask(q);
    await r.a.idle();
    r.a.ask(q);
    await r.a.idle();
    expect(r.answers).toHaveLength(1);
    expect(f.asked).toHaveLength(2);
  });

  it(`keeps the last ${MAX_KNOWN} Alerts to answer about`, async () => {
    const f = fake(() => ({ text: 'Fine.', inputTokens: 0, outputTokens: 0 }));
    const r = run(f.provider, 1e9);
    const first = alert();
    r.a.explain(first);
    await r.a.idle();
    for (let i = 0; i < MAX_KNOWN; i++) {
      r.a.explain(alert());
      if (i % 40 === 0) await r.a.idle();
    }
    await r.a.idle();
    const last = `a-${n}`;
    r.a.ask({ id: 'q-old', about: { kind: 'alert', id: first.id }, text: 'Why?' });
    r.a.ask({ id: 'q-new', about: { kind: 'alert', id: last }, text: 'Why?' });
    await r.a.idle();
    expect(r.answers).toEqual([
      { questionId: 'q-old', text: CANNOT.unknown },
      { questionId: 'q-new', text: 'Fine.' },
    ]);
  });

  it('needs its key variable, and never shows the key', () => {
    const config = {
      adapter: 'llm-anthropic',
      model: 'claude-opus-5-5',
      apiKeyEnv: 'LLM_KEY',
      dailyTokens: 1,
    } as const;
    expect(() => analystProvider(config, {})).toThrow(
      'analyst: the environment variable LLM_KEY is not set',
    );
    expect(analystProvider(config, { LLM_KEY: 'sk-ant-x' })).toHaveProperty('complete');
  });
});
