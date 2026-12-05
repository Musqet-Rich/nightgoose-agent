import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pushTestLines, startTestLoki, type TestLoki } from '@nightgoose/source-loki/testing';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type AgentMessage, encodeControlMessage, parseAgentMessage } from '@nightgoose/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { WebSocketServer } from 'ws';
import { summaryDay, summaryDueAt } from '@nightgoose/core';
import { CANNOT } from './analyst.ts';
import { main } from './main.ts';

// The Agent fires an Alert on a live Loki query. Runs the Agent once against a
// real, throwaway Loki in Docker with R1 from starter-pack/app-logs.
const rules = join(import.meta.dirname, '..', '..', '..', 'starter-pack', 'app-logs');
const CREDENTIAL = `ngk_${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}_${'A'.repeat(43)}`;
let loki: TestLoki;
let dir: string;
beforeAll(async () => {
  loki = await startTestLoki();
  dir = await mkdtemp(join(tmpdir(), 'agent-'));
}, 180_000);
afterAll(async () => {
  await loki?.stop();
  await rm(dir, { recursive: true, force: true });
});

// Pushes `lines` to a new Loki tenant and writes an Agent config for it.
async function configFor(lines: Record<string, string>[], extra = '') {
  const tenant = `t-${randomUUID()}`;
  const at = new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
  await pushTestLines(
    loki.url,
    tenant,
    lines.map((l, i) => ({
      at: at.replace(/:\d\dZ$/, `:${String(i).padStart(2, '0')}Z`),
      labels: { app: 'api' },
      line: JSON.stringify(l),
    })),
  );
  const config = join(dir, `${tenant}.yaml`);
  await writeFile(
    config,
    `team: team-a\nrules: ${JSON.stringify(rules)}\nsources:\n  app-logs: { adapter: source-loki, loki_url: ${JSON.stringify(loki.url)}, tenant: ${tenant} }\n${extra}`,
  );
  return config;
}

const failed = (ip: string) => ({ msg: 'sign-in failed', ip });

async function runOnce(lines: { ip: string; msg: string }[]) {
  const config = await configFor(lines);
  const out: string[] = [];
  const code = await main([config, '--once'], {}, (l) => out.push(l));
  return { code, alerts: out.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe('agent', () => {
  it('will not start the Analyst without its key, and --once leaves it out', async () => {
    const config = await configFor(
      [],
      'analyst: { adapter: llm-anthropic, api_key_env: NG_TEST_LLM_KEY }\n',
    );
    await expect(main([config], {}, () => {})).rejects.toThrow(
      'analyst: the environment variable NG_TEST_LLM_KEY is not set',
    );
    expect(await main([config, '--once'], {}, () => {})).toBe(0);
  });

  it('writes the explanation of each Alert after the Alert, and sends it to the Control Plane', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => wss.once('listening', r));
    const received: AgentMessage[] = [];
    wss.on('connection', (ws) =>
      ws.on('message', (data) => {
        const m = parseAgentMessage((data as Buffer).toString('utf8'));
        received.push(m);
        if (m.type === 'hello') ws.send(encodeControlMessage({ v: 1, type: 'welcome' }));
        if (m.type === 'alert') {
          ws.send(encodeControlMessage({ v: 1, type: 'ack', alertId: m.alert.id }));
        }
      }),
    );
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    const config = await configFor(
      Array.from({ length: 6 }, () => failed('192.0.2.1')),
      'analyst: { adapter: llm-anthropic, api_key_env: NG_TEST_LLM_KEY }\n' +
        `control_plane: { url: ${JSON.stringify(url)}, token_env: NG_CREDENTIAL }\n`,
    );
    // Calls to the LLM provider are answered here; Loki's go through.
    const real = globalThis.fetch;
    const asked: string[] = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const href = url instanceof Request ? url.url : url.toString();
      if (!href.startsWith('https://api.anthropic.com/')) return real(url, init);
      asked.push(typeof init?.body === 'string' ? init.body : '');
      const reply = {
        content: [{ type: 'text', text: 'Six failed sign-ins from 192.0.2.1.' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      };
      return new Response(JSON.stringify(reply), { status: 200 });
    });
    const stop = new AbortController();
    const out: string[] = [];
    const env = { NG_TEST_LLM_KEY: 'test-key', NG_CREDENTIAL: CREDENTIAL };
    const run = main([config], env, (l) => out.push(l), stop.signal);
    try {
      await expect.poll(() => out.length, { timeout: 10_000 }).toBe(2);
      const [alert, line] = out.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(alert).toMatchObject({ keys: { ip: '192.0.2.1' } });
      expect(line).toEqual({
        explanation: { alertId: alert!.id, text: 'Six failed sign-ins from 192.0.2.1.' },
      });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain('192.0.2.1');
      await expect
        .poll(() => received.filter((m) => m.type === 'alert' || m.type === 'explanation'), {
          timeout: 10_000,
        })
        .toMatchObject([
          { type: 'alert', alert: { id: alert!.id } },
          { type: 'explanation', alertId: alert!.id, text: 'Six failed sign-ins from 192.0.2.1.' },
        ]);
    } finally {
      stop.abort();
      await run;
      spy.mockRestore();
      wss.close();
    }
  });

  it("writes and sends the Analyst's account of the day once its Daily Summary falls due", async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => wss.once('listening', r));
    const received: AgentMessage[] = [];
    wss.on('connection', (ws) =>
      ws.on('message', (data) => {
        const m = parseAgentMessage((data as Buffer).toString('utf8'));
        received.push(m);
        if (m.type === 'hello') ws.send(encodeControlMessage({ v: 1, type: 'welcome' }));
        if (m.type === 'account') {
          ws.send(encodeControlMessage({ v: 1, type: 'accounted', day: m.day }));
        }
      }),
    );
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    // Only Date is faked, and held still: the Agent starts, and raises its Alert, a second before
    // the end of the first minute of a day's 24 hours, then the clock moves on to when that day's
    // summary falls due.
    const day = summaryDay(Date.now() - 2 * 60 * 60_000);
    const start = summaryDueAt(day) - 24 * 60 * 60_000 + 59_000;
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    const config = await configFor(
      Array.from({ length: 6 }, () => failed('192.0.2.1')),
      'analyst: { adapter: llm-anthropic, api_key_env: NG_TEST_LLM_KEY }\n' +
        `control_plane: { url: ${JSON.stringify(url)}, token_env: NG_CREDENTIAL }\n`,
    );
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const href = url instanceof Request ? url.url : url.toString();
      if (!href.startsWith('https://api.anthropic.com/')) return real(url, init);
      const body = typeof init?.body === 'string' ? init.body : '';
      const text = body.includes('<alerts>') ? 'One spike from 192.0.2.1.' : 'Six failures.';
      const reply = {
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      };
      return new Response(JSON.stringify(reply), { status: 200 });
    });
    const stop = new AbortController();
    const out: string[] = [];
    const env = { NG_TEST_LLM_KEY: 'test-key', NG_CREDENTIAL: CREDENTIAL };
    const run = main([config], env, (l) => out.push(l), stop.signal);
    try {
      await expect.poll(() => out.length, { timeout: 10_000, interval: 20 }).toBeGreaterThan(0);
      vi.setSystemTime(summaryDueAt(day) + 59_000);
      const account = { day, text: 'One spike from 192.0.2.1.' };
      await expect
        .poll(() => out.map((l) => JSON.parse(l) as unknown), { timeout: 10_000 })
        .toContainEqual({ account });
      await expect
        .poll(() => received.filter((m) => m.type === 'account'), { timeout: 10_000 })
        .toEqual([{ v: 1, type: 'account', ...account }]);
    } finally {
      vi.useRealTimers();
      stop.abort();
      await run;
      spy.mockRestore();
      wss.close();
    }
  });

  // A Control Plane that welcomes the Agent and, once it acknowledges an Alert, asks about it
  // and asks for a draft of an Executive Summary from it.
  async function askingControlPlane() {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => wss.once('listening', r));
    const received: AgentMessage[] = [];
    wss.on('connection', (ws) =>
      ws.on('message', (data) => {
        const m = parseAgentMessage((data as Buffer).toString('utf8'));
        received.push(m);
        if (m.type === 'hello') ws.send(encodeControlMessage({ v: 1, type: 'welcome' }));
        if (m.type === 'alert') {
          ws.send(encodeControlMessage({ v: 1, type: 'ack', alertId: m.alert.id }));
          const about = { kind: 'alert' as const, id: m.alert.id };
          ws.send(encodeControlMessage({ v: 1, type: 'question', id: 'q-1', about, text: 'Why?' }));
          ws.send(
            encodeControlMessage({ v: 1, type: 'summarise', id: 'd-1', alertIds: [m.alert.id] }),
          );
        }
      }),
    );
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    return { wss, received, url };
  }

  it('answers a question about its Alert and drafts a summary, writing and sending both', async () => {
    const { wss, received, url } = await askingControlPlane();
    const config = await configFor(
      Array.from({ length: 6 }, () => failed('192.0.2.1')),
      'analyst: { adapter: llm-anthropic, api_key_env: NG_TEST_LLM_KEY }\n' +
        `control_plane: { url: ${JSON.stringify(url)}, token_env: NG_CREDENTIAL }\n`,
    );
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const href = url instanceof Request ? url.url : url.toString();
      if (!href.startsWith('https://api.anthropic.com/')) return real(url, init);
      const body = typeof init?.body === 'string' ? init.body : '';
      const text = body.includes('<question>')
        ? 'Because of six failures.'
        : body.includes('Executive Summary')
          ? 'Someone guessed passwords.'
          : 'Six failures.';
      const reply = {
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      };
      return new Response(JSON.stringify(reply), { status: 200 });
    });
    const stop = new AbortController();
    const out: string[] = [];
    const env = { NG_TEST_LLM_KEY: 'test-key', NG_CREDENTIAL: CREDENTIAL };
    const run = main([config], env, (l) => out.push(l), stop.signal);
    try {
      await expect
        .poll(() => out.map((l) => JSON.parse(l) as unknown), { timeout: 10_000 })
        .toContainEqual({ answer: { questionId: 'q-1', text: 'Because of six failures.' } });
      await expect
        .poll(() => received.filter((m) => m.type === 'answer'), { timeout: 10_000 })
        .toEqual([{ v: 1, type: 'answer', questionId: 'q-1', text: 'Because of six failures.' }]);
      expect(out.map((l) => JSON.parse(l) as unknown)).toContainEqual({
        draft: { draftId: 'd-1', text: 'Someone guessed passwords.' },
      });
      await expect
        .poll(() => received.filter((m) => m.type === 'draft'), { timeout: 10_000 })
        .toEqual([{ v: 1, type: 'draft', draftId: 'd-1', text: 'Someone guessed passwords.' }]);
    } finally {
      stop.abort();
      await run;
      spy.mockRestore();
      wss.close();
    }
  });

  it('answers that the Analyst is not set up when it is not', async () => {
    const { wss, received, url } = await askingControlPlane();
    const config = await configFor(
      Array.from({ length: 6 }, () => failed('192.0.2.1')),
      `control_plane: { url: ${JSON.stringify(url)}, token_env: NG_CREDENTIAL }\n`,
    );
    const stop = new AbortController();
    const run = main([config], { NG_CREDENTIAL: CREDENTIAL }, () => {}, stop.signal);
    try {
      await expect
        .poll(() => received.filter((m) => m.type === 'answer'), { timeout: 15_000 })
        .toEqual([{ v: 1, type: 'answer', questionId: 'q-1', text: CANNOT.off }]);
      await expect
        .poll(() => received.filter((m) => m.type === 'draft'), { timeout: 15_000 })
        .toEqual([{ v: 1, type: 'draft', draftId: 'd-1', text: CANNOT.off }]);
    } finally {
      stop.abort();
      await run;
      wss.close();
    }
  });

  it('fires an Alert on a live Loki query', async () => {
    const { code, alerts } = await runOnce([
      ...Array.from({ length: 6 }, () => failed('192.0.2.1')),
      failed('198.51.100.7'),
    ]);
    expect(code).toBe(0);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      teamId: 'team-a',
      ruleId: 'failed-sign-in-spike',
      severity: 'high',
      keys: { ip: '192.0.2.1' },
    });
  });

  it('exits 1 under --once when a query fails', async () => {
    const config = join(dir, 'down.yaml');
    await writeFile(
      config,
      `team: team-a\nrules: ${JSON.stringify(rules)}\nsources:\n  app-logs: { adapter: source-loki, loki_url: 'http://127.0.0.1:9' }\n`,
    );
    const out: string[] = [];
    expect(await main([config, '--once'], {}, (l) => out.push(l))).toBe(1);
    expect(out).toEqual([]);
  });

  it('finishes the tick in progress when stopped, keeping the Alerts raised', async () => {
    // A Loki that answers the first query with a firing series and never answers the rest.
    let queries = 0;
    const hang = createServer((_, res) => {
      if (queries++ > 0) return;
      const result = [{ metric: { ip: '192.0.2.1' }, value: [0, '6'] }];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result } }));
    });
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    const config = join(dir, 'hang.yaml');
    const url = `http://127.0.0.1:${(hang.address() as AddressInfo).port}`;
    await writeFile(
      config,
      `team: team-a\nrules: ${JSON.stringify(join(rules, 'failed-sign-in-spike.rule.yaml'))}\nsources:\n  app-logs: { adapter: source-loki, loki_url: '${url}' }\n`,
    );
    const stop = new AbortController();
    const out: string[] = [];
    const run = main([config, '--once'], {}, (l) => out.push(l), stop.signal);
    try {
      await expect.poll(() => queries).toBeGreaterThanOrEqual(2);
      await new Promise((r) => setTimeout(r, 100));
      stop.abort();
      await run;
      expect(out).toHaveLength(1);
      expect(JSON.parse(out[0]!)).toMatchObject({ keys: { ip: '192.0.2.1' } });
    } finally {
      hang.closeAllConnections();
      hang.close();
    }
  });

  it('raises nothing when no rule fires', async () => {
    const { code, alerts } = await runOnce([{ msg: 'sign-in ok', ip: '192.0.2.1' }]);
    expect(code).toBe(0);
    expect(alerts).toEqual([]);
  });

  // Alerts arrive at the Control Plane, stood in for here by a WebSocket server
  // that welcomes the Agent and acknowledges each Alert.
  // It also proves no raw data crosses: the lines hold secrets and an email address, and every
  // frame the Agent sends is searched for them.
  it('sends the Alert it raises to the Control Plane, with redacted Evidence Excerpts', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => wss.once('listening', r));
    const received: AgentMessage[] = [];
    const frames: string[] = [];
    wss.on('connection', (ws) =>
      ws.on('message', (data) => {
        frames.push((data as Buffer).toString('utf8'));
        const m = parseAgentMessage((data as Buffer).toString('utf8'));
        received.push(m);
        if (m.type === 'hello') ws.send(encodeControlMessage({ v: 1, type: 'welcome' }));
        if (m.type === 'alert') {
          ws.send(encodeControlMessage({ v: 1, type: 'ack', alertId: m.alert.id }));
        }
      }),
    );
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    const secrets = ['hunter2', 'sam.lee', CREDENTIAL, 'sEcReTbEaReRtOkEn1'];
    const config = await configFor(
      [
        ...Array.from({ length: 3 }, () => failed('192.0.2.1')),
        { ...failed('192.0.2.1'), password: 'hunter2' },
        { ...failed('192.0.2.1'), user: 'sam.lee@example.com' },
        { ...failed('192.0.2.1'), header: `Bearer sEcReTbEaReRtOkEn1`, agent: CREDENTIAL },
      ],
      `control_plane: { url: ${JSON.stringify(url)}, token_env: NG_CREDENTIAL }\n`,
    );
    const stop = new AbortController();
    const out: string[] = [];
    const run = main([config], { NG_CREDENTIAL: CREDENTIAL }, (l) => out.push(l), stop.signal);
    try {
      await expect
        .poll(() => received.filter((m) => m.type === 'alert'), { timeout: 15_000 })
        .toHaveLength(1);
      const sent = received.find((m) => m.type === 'alert');
      expect(sent).toMatchObject({
        alert: { ruleId: 'failed-sign-in-spike', severity: 'high', keys: { ip: '192.0.2.1' } },
      });
      expect(JSON.parse(out[0]!)).toMatchObject({ id: sent?.type === 'alert' && sent.alert.id });
      const evidence = sent?.type === 'alert' ? sent.alert.evidence : [];
      expect(evidence).toHaveLength(5);
      expect(evidence).toContain(
        '{"msg":"sign-in failed","ip":"192.0.2.1","user":"[hidden]@example.com"}',
      );
      for (const s of secrets) expect(frames.join('\n')).not.toContain(s);
    } finally {
      stop.abort();
      expect(await run).toBe(0);
      wss.close();
    }
  });
});
