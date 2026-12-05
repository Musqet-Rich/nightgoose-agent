import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AlertId, alert, detectionRule } from '@nightgoose/core';
import { type AgentMessage, encodeControlMessage, parseAgentMessage } from '@nightgoose/protocol';
import { Cause, Effect, Exit, Layer, ManagedRuntime, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';
import { type WebSocket, WebSocketServer } from 'ws';
import {
  AGENT_VERSION,
  AgentLog,
  backoffMs,
  controlPlaneLink,
  GATEWAY_PATH,
  type Link,
  type LinkOptions,
  type Question,
  type Summarise,
} from './link.ts';
import { main } from './main.ts';

const RULES = join(import.meta.dirname, '..', '..', '..', 'starter-pack', 'app-logs');
const CREDENTIAL = `ngk_${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}_${'A'.repeat(43)}`;

// A stand-in Control Plane: records each connection and lets a test script its replies.
interface Conn {
  ws: WebSocket;
  req: IncomingMessage;
  messages: AgentMessage[];
  next: () => Promise<AgentMessage>;
}

interface Fake {
  url: string;
  conns: Conn[];
  // Upgrade attempts, including refused ones.
  attempts: number;
  refuseUpgrades: boolean;
  // Take the TCP connection but never answer the upgrade.
  hangUpgrades: boolean;
  // Stop reading after the first message, like a wedged Control Plane.
  stallAfterHello: boolean;
  // Stop answering heartbeats, like a connection that died without a close.
  muteHeartbeats: boolean;
  nextConn: () => Promise<Conn>;
  close: () => Promise<void>;
}

async function fakeControlPlane(): Promise<Fake> {
  const server: Server = createServer((_, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  const waiting: ((c: Conn) => void)[] = [];
  const sockets: Duplex[] = [];
  const fake: Fake = {
    url: '',
    conns: [],
    attempts: 0,
    refuseUpgrades: false,
    hangUpgrades: false,
    stallAfterHello: false,
    muteHeartbeats: false,
    nextConn: () => {
      const seen = fake.conns.length;
      return new Promise((resolve) => {
        if (fake.conns.length > seen) resolve(fake.conns[seen]!);
        else waiting.push(resolve);
      });
    },
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      for (const socket of sockets) socket.destroy();
      wss.close();
      await new Promise((r) => server.close(r));
    },
  };
  server.on('upgrade', (req, socket, head) => {
    fake.attempts++;
    sockets.push(socket);
    if (fake.hangUpgrades) return;
    if (fake.refuseUpgrades) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const messages: AgentMessage[] = [];
      const inbox: AgentMessage[] = [];
      const want: ((m: AgentMessage) => void)[] = [];
      ws.on('message', (data) => {
        const m = parseAgentMessage((data as Buffer).toString('utf8'));
        messages.push(m);
        if (fake.stallAfterHello) ws.pause();
        if (m.type === 'heartbeat' && !fake.muteHeartbeats) {
          ws.send(encodeControlMessage({ v: 1, type: 'heartbeat', sentAt: m.sentAt }));
        }
        const w = want.shift();
        if (w) w(m);
        else inbox.push(m);
      });
      const conn: Conn = {
        ws,
        req,
        messages,
        next: () => {
          const m = inbox.shift();
          return m ? Promise.resolve(m) : new Promise((r) => want.push(r));
        },
      };
      fake.conns.push(conn);
      waiting.shift()?.(conn);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

const welcome = encodeControlMessage({ v: 1, type: 'welcome' });

// A running link, driven from promise-based tests.
interface Running extends Omit<Link, 'ended'> {
  // The tag of the error the link stopped with, or `closed` once closed by the test.
  ended: Promise<string>;
  close: () => void;
  // Moves the link's clock on, when started with a test clock.
  adjust: (ms: number) => Promise<void>;
}

let fake: Fake;
let link: Running | undefined;
const runtimes: { dispose: () => Promise<void> }[] = [];
const logs: string[] = [];
beforeAll(async () => {
  fake = await fakeControlPlane();
});
afterEach(async () => {
  link?.close();
  link = undefined;
  await Promise.all(runtimes.splice(0).map((r) => r.dispose()));
  fake.refuseUpgrades = false;
  fake.hangUpgrades = false;
  fake.stallAfterHello = false;
  fake.muteHeartbeats = false;
});
afterAll(async () => {
  await fake?.close();
});

const start = (extra: Partial<LinkOptions> = {}, clock: 'live' | 'test' = 'live'): Running => {
  const runtime = ManagedRuntime.make(clock === 'test' ? TestClock.layer() : Layer.empty);
  runtimes.push(runtime);
  const scope = runtime.runSync(Scope.make());
  const l = runtime.runSync(
    controlPlaneLink({
      url: fake.url,
      credential: CREDENTIAL,
      heartbeatMs: 40,
      welcomeTimeoutMs: 300,
      minBackoffMs: 20,
      maxBackoffMs: 80,
      ...extra,
    }).pipe(
      Scope.provide(scope),
      Effect.provideService(AgentLog, (line) => logs.push(line)),
    ),
  );
  const ended = runtime.runPromiseExit(l.ended).then(endOf);
  link = {
    ...l,
    ended,
    close: () => runtime.runSync(Scope.close(scope, Exit.void)),
    adjust: (ms) => runtime.runPromise(TestClock.adjust(ms)),
  };
  return link;
};

const endOf = (exit: Exit.Exit<never, { _tag: string }>) => {
  if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) return 'died';
  const e = Exit.findErrorOption(exit);
  return e._tag === 'Some' ? e.value._tag : 'closed';
};

async function welcomed(extra: Partial<LinkOptions> = {}, clock: 'live' | 'test' = 'live') {
  const conn = fake.nextConn();
  const l = start(extra, clock);
  const c = await conn;
  expect(await c.next()).toEqual({ v: 1, type: 'hello', agentVersion: AGENT_VERSION });
  c.ws.send(welcome);
  await expect.poll(() => l.ready()).toBe(true);
  return { l, c };
}

describe('backoffMs', () => {
  it('doubles from the minimum, caps at the maximum and draws from the upper half', () => {
    const top = () => 1;
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((n) => backoffMs(n, 1_000, 60_000, top))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000,
    ]);
    expect(backoffMs(0, 1_000, 60_000, () => 0)).toBe(500);
    expect(backoffMs(10_000, 1_000, 60_000, top)).toBe(60_000);
  });
});

describe('controlPlaneLink', () => {
  it('dials /agent with the credential as a Bearer header, says hello, then sends heartbeats', async () => {
    const { c } = await welcomed();
    expect(c.req.url).toBe(GATEWAY_PATH);
    expect(c.req.headers.authorization).toBe(`Bearer ${CREDENTIAL}`);
    expect((await c.next()).type).toBe('heartbeat');
    expect((await c.next()).type).toBe('heartbeat');
  });

  it('dials again when the Control Plane stops answering heartbeats', async () => {
    const { l, c } = await welcomed({ heartbeatMs: 40, silenceMs: 200 });
    // Answered heartbeats keep the connection.
    await new Promise((r) => setTimeout(r, 400));
    expect(fake.conns.at(-1)).toBe(c);
    const again = fake.nextConn();
    fake.muteHeartbeats = true;
    const next = await again;
    expect(await next.next()).toEqual({ v: 1, type: 'hello', agentVersion: AGENT_VERSION });
    expect(l.ready()).toBe(false);
    expect(logs.at(-1)).toMatch(/^no Control Plane connection \(no reply from the Control Plane\)/);
  });

  it('dials again once the Control Plane is silent for silenceMs, between heartbeats', async () => {
    fake.muteHeartbeats = true;
    const { c } = await welcomed({ heartbeatMs: 60_000, silenceMs: 200 });
    const again = fake.nextConn();
    expect((await again).ws).not.toBe(c.ws);
  });

  it('sends no heartbeat before welcome', async () => {
    const conn = fake.nextConn();
    start();
    const c = await conn;
    await new Promise((r) => setTimeout(r, 150));
    expect(c.messages.map((m) => m.type)).toEqual(['hello']);
  });

  it('reconnects when the Control Plane drops it, and says hello again', async () => {
    const { l, c } = await welcomed();
    const again = fake.nextConn();
    c.ws.terminate();
    const c2 = await again;
    expect((await c2.next()).type).toBe('hello');
    expect(l.ready()).toBe(false);
  });

  it.each([
    ['the Control Plane shutting down', 1001],
    ['a Control Plane error', 1011],
  ])('reconnects after %s', async (_, code) => {
    const { c } = await welcomed();
    const again = fake.nextConn();
    c.ws.close(code);
    expect((await (await again).next()).type).toBe('hello');
  });

  it('keeps retrying, with backoff, while upgrades are refused', async () => {
    fake.refuseUpgrades = true;
    const before = logs.length;
    const l = start();
    await new Promise((r) => setTimeout(r, 400));
    const retries = logs.slice(before).filter((line) => line.includes('retrying')).length;
    // Waits of 10-20, 20-40, 40-80, then 40-80 ms: about 6 to 11 retries in 400 ms.
    expect(retries).toBeGreaterThanOrEqual(4);
    expect(retries).toBeLessThanOrEqual(12);
    expect(l.ready()).toBe(false);
    expect(logs.join('\n')).not.toContain(CREDENTIAL);
  });

  it('reconnects when the Control Plane never answers hello', async () => {
    const conn = fake.nextConn();
    start();
    await conn;
    const again = fake.nextConn();
    expect((await (await again).next()).type).toBe('hello');
  });

  // Gap from a drop to the next upgrade, after `drops` welcome-then-drop cycles.
  async function gapAfter(drops: number, heartbeatMs: number, holdMs: number) {
    let next = fake.nextConn();
    start({ random: () => 1, minBackoffMs: 20, maxBackoffMs: 640, heartbeatMs });
    let gap = 0;
    for (let i = 0; i < drops; i++) {
      const c = await next;
      await c.next();
      c.ws.send(welcome);
      await new Promise((r) => setTimeout(r, holdMs));
      next = fake.nextConn();
      const dropped = Date.now();
      c.ws.terminate();
      await next;
      gap = Date.now() - dropped;
    }
    return gap;
  }

  it('keeps backing off when connections fail straight after welcome', async () => {
    // Waits of 20, 40, then 80 ms; a reset on welcome would make the third 20 ms.
    expect(await gapAfter(3, 10_000, 0)).toBeGreaterThanOrEqual(60);
  });

  it('starts backoff small again after a connection that lasted', async () => {
    expect(await gapAfter(3, 40, 60)).toBeLessThan(60);
  });

  it('gives up on a handshake that never finishes', async () => {
    fake.hangUpgrades = true;
    const before = fake.attempts;
    start();
    await expect.poll(() => fake.attempts - before, { timeout: 2_000 }).toBeGreaterThanOrEqual(2);
  });

  it('gives up on a Control Plane that stops reading, without waiting for its close frame', async () => {
    fake.stallAfterHello = true;
    const conn = fake.nextConn();
    start();
    await (await conn).next();
    fake.stallAfterHello = false;
    const again = fake.nextConn();
    expect((await (await again).next()).type).toBe('hello');
  });

  it.each([
    ['a message outside the Control Plane set', '{"v":1,"type":"query","q":"x"}'],
    ['malformed JSON', '{"v":1,'],
    ['a second welcome', welcome],
  ])('drops the connection with code 4000 and reconnects on %s', async (_, text) => {
    const { c } = await welcomed();
    const again = fake.nextConn();
    const closed = new Promise<number>((r) => c.ws.once('close', r));
    c.ws.send(text);
    expect(await closed).toBe(4000);
    expect((await (await again).next()).type).toBe('hello');
  });

  it('drops the connection on a binary frame', async () => {
    const { c } = await welcomed();
    const again = fake.nextConn();
    c.ws.send(Buffer.from(welcome));
    expect((await (await again).next()).type).toBe('hello');
  });

  it.each([
    ['refused credential', 'credential', 'CredentialRefused'],
    ['refused protocol version', 'protocol-version', 'VersionRefused'],
  ] as const)(
    'stops for good on %s, even if the close code says nothing',
    async (_, reason, end) => {
      const conn = fake.nextConn();
      const l = start();
      const c = await conn;
      await c.next();
      const before = fake.attempts;
      c.ws.send(encodeControlMessage({ v: 1, type: 'refused', reason }));
      c.ws.close(1000);
      expect(await l.ended).toBe(end);
      await new Promise((r) => setTimeout(r, 150));
      expect(fake.attempts).toBe(before);
    },
  );

  it.each([
    ['credential revoked', 4401, 'CredentialRefused'],
    ['another protocol version', 4400, 'VersionRefused'],
    ['replaced by another Agent', 4409, 'Replaced'],
  ] as const)('stops for good on the close code for %s, and says why', async (_, code, end) => {
    const { l, c } = await welcomed();
    const before = fake.attempts;
    const logged = logs.length;
    c.ws.close(code);
    expect(await l.ended).toBe(end);
    expect(logs.length).toBeGreaterThan(logged);
    await new Promise((r) => setTimeout(r, 150));
    expect(fake.attempts).toBe(before);
  });

  it('closes cleanly when stopped', async () => {
    const { l, c } = await welcomed();
    const closed = new Promise<number>((r) => c.ws.once('close', r));
    l.close();
    expect(await l.ended).toBe('closed');
    expect(await closed).toBe(1000);
  });
});

const anAlert = (i: number) =>
  alert(
    { id: `alert-${i}`, teamId: 'team-a', firedAt: 1_000 + i, fields: { ip: `192.0.2.${i}` } },
    detectionRule({
      id: 'failed-sign-in-spike',
      name: 'Failed sign-in spike per IP',
      severity: 'high',
      groupBy: ['ip'],
      nextSteps: ['Check whether the IP is a Known Source.'],
    }),
  );

// The IDs of the Alerts a connection has received so far, in order.
const alertIds = (c: Conn) =>
  c.messages.flatMap((m) => (m.type === 'alert' ? [m.alert.id as string] : []));
const ack = (c: Conn, id: string) =>
  c.ws.send(encodeControlMessage({ v: 1, type: 'ack', alertId: id as AlertId }));

// What a connection was sent, in order: `alert-1` for an Alert, `explanation-1` for one.
const sentIds = (c: Conn) =>
  c.messages.flatMap((m) =>
    m.type === 'alert'
      ? [m.alert.id as string]
      : m.type === 'explanation'
        ? [`explanation-${m.alertId.slice('alert-'.length)}`]
        : [],
  );
const explained = (c: Conn, id: string) =>
  c.ws.send(encodeControlMessage({ v: 1, type: 'explained', alertId: id as AlertId }));

describe('questions', () => {
  it('passes on each question, and sends its answer until acknowledged', async () => {
    const heard: Question[] = [];
    const { l, c } = await welcomed({ onQuestion: (q) => heard.push(q) });
    const question = {
      v: 1,
      type: 'question',
      id: 'q-1',
      about: { kind: 'alert', id: 'alert-1' },
      text: 'Where from?',
    } as const;
    c.ws.send(encodeControlMessage(question));
    await expect
      .poll(() => heard)
      .toEqual([{ id: 'q-1', about: { kind: 'alert', id: 'alert-1' }, text: 'Where from?' }]);
    l.sendAnswer('q-1', 'From 192.0.2.1.');
    await expect
      .poll(() => c.messages.filter((m) => m.type === 'answer'))
      .toEqual([{ v: 1, type: 'answer', questionId: 'q-1', text: 'From 192.0.2.1.' }]);
    expect(l.unsent()).toBe(1);
    c.ws.send(encodeControlMessage({ v: 1, type: 'answered', questionId: 'q-1' }));
    await expect.poll(() => l.unsent()).toBe(0);
  });
});

describe('drafts of Executive Summaries', () => {
  it('passes on each request, and sends its draft until acknowledged', async () => {
    const heard: Summarise[] = [];
    const { l, c } = await welcomed({ onSummarise: (r) => heard.push(r) });
    c.ws.send(
      encodeControlMessage({
        v: 1,
        type: 'summarise',
        id: 'd-1',
        alertIds: ['alert-1', 'alert-2'],
      }),
    );
    await expect.poll(() => heard).toEqual([{ id: 'd-1', alertIds: ['alert-1', 'alert-2'] }]);
    l.sendDraft('d-1', 'Someone guessed passwords.');
    await expect
      .poll(() => c.messages.filter((m) => m.type === 'draft'))
      .toEqual([{ v: 1, type: 'draft', draftId: 'd-1', text: 'Someone guessed passwords.' }]);
    expect(l.unsent()).toBe(1);
    // Another draft's acknowledgement leaves it waiting.
    c.ws.send(encodeControlMessage({ v: 1, type: 'drafted', draftId: 'd-2' }));
    c.ws.send(encodeControlMessage({ v: 1, type: 'heartbeat', sentAt: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(l.unsent()).toBe(1);
    c.ws.send(encodeControlMessage({ v: 1, type: 'drafted', draftId: 'd-1' }));
    await expect.poll(() => l.unsent()).toBe(0);
  });
});

describe('accounts for the Daily Summary', () => {
  it('sends an account until that day is acknowledged', async () => {
    const { l, c } = await welcomed();
    l.sendAccount('2026-12-05', 'Two spikes, both harmless.');
    await expect
      .poll(() => c.messages.filter((m) => m.type === 'account'))
      .toEqual([{ v: 1, type: 'account', day: '2026-12-05', text: 'Two spikes, both harmless.' }]);
    // Another day's acknowledgement leaves it waiting.
    c.ws.send(encodeControlMessage({ v: 1, type: 'accounted', day: '2026-12-04' }));
    c.ws.send(encodeControlMessage({ v: 1, type: 'heartbeat', sentAt: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(l.unsent()).toBe(1);
    c.ws.send(encodeControlMessage({ v: 1, type: 'accounted', day: '2026-12-05' }));
    await expect.poll(() => l.unsent()).toBe(0);
  });
});

describe('sending explanations', () => {
  it('sends an explanation after its Alert, and again after a reconnect until acknowledged', async () => {
    const { l, c } = await welcomed();
    l.sendAlert(anAlert(1));
    l.sendExplanation('alert-1' as AlertId, 'Six failed sign-ins.');
    await expect.poll(() => sentIds(c)).toEqual(['alert-1', 'explanation-1']);
    expect(c.messages.find((m) => m.type === 'explanation')).toEqual({
      v: 1,
      type: 'explanation',
      alertId: 'alert-1',
      text: 'Six failed sign-ins.',
    });
    // The Alert's ack does not acknowledge its explanation, nor the other way round.
    ack(c, 'alert-1');
    await expect.poll(() => l.unsent()).toBe(1);
    const again = fake.nextConn();
    c.ws.terminate();
    const c2 = await again;
    await c2.next();
    c2.ws.send(welcome);
    await expect.poll(() => sentIds(c2)).toEqual(['explanation-1']);
    ack(c2, 'alert-1');
    await new Promise((r) => setTimeout(r, 50));
    expect(l.unsent()).toBe(1);
    explained(c2, 'alert-1');
    await expect.poll(() => l.unsent()).toBe(0);
  });

  it('puts an unacknowledged Alert and its explanation back in order', async () => {
    const { l, c } = await welcomed();
    l.sendAlert(anAlert(1));
    l.sendExplanation('alert-1' as AlertId, 'Fine.');
    await expect.poll(() => sentIds(c)).toEqual(['alert-1', 'explanation-1']);
    const again = fake.nextConn();
    c.ws.terminate();
    const c2 = await again;
    await c2.next();
    c2.ws.send(welcome);
    await expect.poll(() => sentIds(c2)).toEqual(['alert-1', 'explanation-1']);
  });
});

describe('sending Alerts', () => {
  it('sends Alerts queued before welcome once welcomed, as the protocol message', async () => {
    const conn = fake.nextConn();
    const l = start();
    l.sendAlert(anAlert(1));
    const c = await conn;
    await new Promise((r) => setTimeout(r, 50));
    expect(alertIds(c)).toEqual([]);
    c.ws.send(welcome);
    await expect.poll(() => alertIds(c)).toEqual(['alert-1']);
    const sent = c.messages.find((m) => m.type === 'alert');
    const a = anAlert(1);
    expect(sent).toEqual({
      v: 1,
      type: 'alert',
      alert: {
        id: a.id,
        ruleId: a.ruleId,
        ruleName: a.ruleName,
        severity: a.severity,
        firedAt: a.firedAt,
        keys: a.keys,
        nextSteps: a.nextSteps,
        evidence: a.evidence,
      },
    });
  });

  it('sends unacknowledged Alerts again, in order, after a reconnect', async () => {
    const { l, c } = await welcomed();
    for (const i of [1, 2, 3]) l.sendAlert(anAlert(i));
    await expect.poll(() => alertIds(c)).toEqual(['alert-1', 'alert-2', 'alert-3']);
    ack(c, 'alert-2');
    await expect.poll(() => l.unsent()).toBe(2);
    const again = fake.nextConn();
    c.ws.terminate();
    const c2 = await again;
    await c2.next();
    l.sendAlert(anAlert(4));
    c2.ws.send(welcome);
    await expect.poll(() => alertIds(c2)).toEqual(['alert-1', 'alert-3', 'alert-4']);
    for (const id of ['alert-1', 'alert-3', 'alert-4']) ack(c2, id);
    await expect.poll(() => l.unsent()).toBe(0);
  });

  it('ignores an ack for an Alert not in flight', async () => {
    const { l, c } = await welcomed();
    l.sendAlert(anAlert(1));
    await expect.poll(() => alertIds(c)).toEqual(['alert-1']);
    ack(c, 'alert-9');
    ack(c, 'alert-1');
    ack(c, 'alert-1');
    await expect.poll(() => l.unsent()).toBe(0);
    expect(l.ready()).toBe(true);
    expect(fake.conns.at(-1)).toBe(c);
  });

  it('keeps at most maxInFlight Alerts unacknowledged', async () => {
    const { l, c } = await welcomed({ maxInFlight: 2 });
    for (const i of [1, 2, 3, 4]) l.sendAlert(anAlert(i));
    await expect.poll(() => alertIds(c)).toEqual(['alert-1', 'alert-2']);
    await new Promise((r) => setTimeout(r, 50));
    expect(alertIds(c)).toEqual(['alert-1', 'alert-2']);
    ack(c, 'alert-1');
    await expect.poll(() => alertIds(c)).toEqual(['alert-1', 'alert-2', 'alert-3']);
  });

  it('sends no more than alertsPerMinute, then the rest in the next minute', async () => {
    const { l, c } = await welcomed({ alertsPerMinute: 2, heartbeatMs: 3_600_000 }, 'test');
    for (const i of [1, 2, 3]) l.sendAlert(anAlert(i));
    await expect.poll(() => alertIds(c)).toEqual(['alert-1', 'alert-2']);
    for (const id of ['alert-1', 'alert-2']) ack(c, id);
    await new Promise((r) => setTimeout(r, 100));
    expect(alertIds(c)).toEqual(['alert-1', 'alert-2']);
    expect(l.unsent()).toBe(1);
    await l.adjust(59_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(alertIds(c)).toEqual(['alert-1', 'alert-2']);
    await l.adjust(1_000);
    await expect.poll(() => alertIds(c)).toEqual(['alert-1', 'alert-2', 'alert-3']);
  });

  it('sends Alerts put back after a drop once welcomed again, with nothing new queued', async () => {
    const { l, c } = await welcomed();
    for (const i of [1, 2]) l.sendAlert(anAlert(i));
    await expect.poll(() => alertIds(c)).toEqual(['alert-1', 'alert-2']);
    const again = fake.nextConn();
    c.ws.terminate();
    const c2 = await again;
    await c2.next();
    c2.ws.send(welcome);
    await expect.poll(() => alertIds(c2)).toEqual(['alert-1', 'alert-2']);
  });

  it('keeps the rate window across a reconnect', async () => {
    // Timers only move with the test clock, so the welcome timeout is put out of reach.
    const { l, c } = await welcomed(
      { alertsPerMinute: 2, heartbeatMs: 3_600_000, welcomeTimeoutMs: 3_600_000 },
      'test',
    );
    for (const i of [1, 2, 3]) l.sendAlert(anAlert(i));
    await expect.poll(() => alertIds(c)).toEqual(['alert-1', 'alert-2']);
    for (const id of ['alert-1', 'alert-2']) ack(c, id);
    await expect.poll(() => l.unsent()).toBe(1);
    const again = fake.nextConn();
    c.ws.terminate();
    await expect.poll(() => logs.at(-1)).toContain('retrying');
    // Past the backoff (at most 80 ms), well inside the minute.
    await l.adjust(100);
    const c2 = await again;
    await c2.next();
    c2.ws.send(welcome);
    await expect.poll(() => l.ready()).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(alertIds(c2)).toEqual([]);
    await l.adjust(59_900);
    await expect.poll(() => alertIds(c2)).toEqual(['alert-3']);
  });

  it('ends the link, rather than carrying on, when sending fails', async () => {
    const { l } = await welcomed();
    l.sendAlert({ ...anAlert(1), severity: 'bogus' } as unknown as ReturnType<typeof anAlert>);
    expect(await l.ended).toBe('died');
  });

  it('drops the oldest unsent Alerts past maxUnsent, and says so', async () => {
    const conn = fake.nextConn();
    const l = start({ maxUnsent: 2 });
    const before = logs.length;
    for (const i of [1, 2, 3, 4]) l.sendAlert(anAlert(i));
    expect(l.unsent()).toBe(2);
    expect(logs.slice(before).join('\n')).toContain('dropped the oldest');
    const c = await conn;
    await c.next();
    c.ws.send(welcome);
    await expect.poll(() => alertIds(c)).toEqual(['alert-3', 'alert-4']);
  });

  it('says how many Alerts were not acknowledged when stopped', async () => {
    const { l, c } = await welcomed();
    l.sendAlert(anAlert(1));
    await expect.poll(() => alertIds(c)).toEqual(['alert-1']);
    const before = logs.length;
    l.close();
    expect(logs.slice(before)).toContain('1 Alert was not acknowledged by the Control Plane');
  });
});

describe('agent main with a Control Plane', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agent-link-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function config() {
    const path = join(dir, 'agent.yaml');
    await writeFile(
      path,
      [
        'team: team-a',
        `rules: ${JSON.stringify(RULES)}`,
        "sources:\n  app-logs: { adapter: source-loki, loki_url: 'http://127.0.0.1:9' }",
        `control_plane: { url: ${JSON.stringify(fake.url)}, token_env: NG_CREDENTIAL }`,
        '',
      ].join('\n'),
    );
    return path;
  }

  it('exits 1 when the Control Plane refuses its credential', async () => {
    const conn = fake.nextConn();
    const run = main([await config()], { NG_CREDENTIAL: CREDENTIAL }, () => undefined);
    const c = await conn;
    expect((await c.next()).type).toBe('hello');
    c.ws.close(4401);
    expect(await run).toBe(1);
  });

  it('exits 1 when another Agent takes its place', async () => {
    const conn = fake.nextConn();
    const run = main([await config()], { NG_CREDENTIAL: CREDENTIAL }, () => undefined);
    const c = await conn;
    await c.next();
    c.ws.close(4409);
    expect(await run).toBe(1);
  });

  it('exits 0 when stopped, closing the connection', async () => {
    const stop = new AbortController();
    const conn = fake.nextConn();
    const run = main([await config()], { NG_CREDENTIAL: CREDENTIAL }, () => undefined, stop.signal);
    const c = await conn;
    await c.next();
    const closed = new Promise<number>((r) => c.ws.once('close', r));
    stop.abort();
    expect(await run).toBe(0);
    expect(await closed).toBe(1000);
  });

  it('refuses to start without the credential variable, naming it', async () => {
    await expect(main([await config()], {}, () => undefined)).rejects.toThrow(
      'control_plane: the environment variable NG_CREDENTIAL is not set',
    );
  });
});
