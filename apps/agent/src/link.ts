import type { Alert, AlertId } from '@nightgoose/core';
import {
  type AgentMessage,
  alertMessage,
  type ControlMessage,
  accountMessage,
  answerMessage,
  draftMessage,
  encodeAgentMessage,
  explanationMessage,
  PROTOCOL_VERSION,
  parseControlMessage,
} from '@nightgoose/protocol';
import { Cause, Clock, Context, Data, Effect, Fiber, Queue, type Scope } from 'effect';

// The Agent's version, sent in `hello`. A release tag must match it (docs/release.md).
export const AGENT_VERSION = '0.1.1';

export const GATEWAY_PATH = '/agent';

// Close codes from the Control Plane that mean "do not come back" (docs/protocol.md).
const CLOSE_VERSION = 4400;
const CLOSE_CREDENTIAL = 4401;
const CLOSE_REPLACED = 4409;
// The Agent's own code for a Control Plane message it does not accept. A WebSocket client may
// only send 1000 or 3000-4999.
const CLOSE_UNACCEPTABLE = 4000;

const MINUTE = 60_000;

// One line for the Agent's log. Never holds the credential or message text.
export class AgentLog extends Context.Service<AgentLog, (line: string) => void>()(
  'nightgoose/agent/AgentLog',
) {}

// Why the link stopped for good. A link stopped by the Agent itself ends by interruption.
export class CredentialRefused extends Data.TaggedError('CredentialRefused') {}
export class VersionRefused extends Data.TaggedError('VersionRefused') {}
export class Replaced extends Data.TaggedError('Replaced') {}
export type LinkStopped = CredentialRefused | VersionRefused | Replaced;

export interface LinkOptions {
  // The Control Plane's WebSocket base URL, already checked (config.ts).
  url: string;
  credential: string;
  heartbeatMs?: number;
  // How long the Agent waits to hear anything from the Control Plane, which answers every
  // heartbeat, before it takes the connection as dead and dials again.
  silenceMs?: number;
  // How long the Control Plane has to answer `hello`.
  welcomeTimeoutMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  random?: () => number;
  // Unsent Alerts and explanations kept while the Control Plane is out of reach; past this the
  // oldest go.
  maxUnsent?: number;
  // Alerts sent but not yet acknowledged.
  maxInFlight?: number;
  // A burst across two minutes, plus hello and heartbeats, stays within the Control Plane's
  // limit of 600 messages a minute.
  alertsPerMinute?: number;
  // Hears each Responder question the Control Plane sends. The same question can come again
  // after a reconnect until its answer is acknowledged.
  onQuestion?: (q: Question) => void;
  // Hears each request for a draft of an Executive Summary, which can likewise come again.
  onSummarise?: (r: Summarise) => void;
}

export type Question = Omit<ControlMessage & { type: 'question' }, 'v' | 'type'>;
export type Summarise = Omit<ControlMessage & { type: 'summarise' }, 'v' | 'type'>;

export interface Link {
  // Fails once the link has stopped for good. Never succeeds.
  ended: Effect.Effect<never, LinkStopped>;
  // True between `welcome` and the connection closing.
  ready: () => boolean;
  // Queues an Alert for the Control Plane. It is sent again after a reconnect until acknowledged.
  sendAlert: (a: Alert) => void;
  // Queues the Analyst's explanation of an Alert, after the Alert, and likewise until
  // acknowledged.
  sendExplanation: (alertId: AlertId, text: string) => void;
  // Queues the Analyst's answer to a question, likewise.
  sendAnswer: (questionId: string, text: string) => void;
  // Queues the Analyst's account of a day for the Daily Summary, likewise.
  sendAccount: (day: string, text: string) => void;
  // Queues the Analyst's draft of an Executive Summary, likewise.
  sendDraft: (draftId: string, text: string) => void;
  // Alerts, explanations, answers, accounts and drafts queued or sent but not yet acknowledged.
  unsent: () => number;
}

// What the Agent sends and keeps until acknowledged.
type Outgoing = AgentMessage & {
  type: 'alert' | 'explanation' | 'answer' | 'account' | 'draft';
};
const keyOf = (m: Outgoing) =>
  m.type === 'alert'
    ? `alert:${m.alert.id}`
    : m.type === 'explanation'
      ? `explanation:${m.alertId}`
      : m.type === 'answer'
        ? `answer:${m.questionId}`
        : m.type === 'draft'
          ? `draft:${m.draftId}`
          : `account:${m.day}`;

// The wait before reconnect attempt `failures` (from 0): doubling from `min` up to `max`, each
// drawn from its upper half so many Agents do not reconnect in step.
export function backoffMs(failures: number, min: number, max: number, random: () => number) {
  const ceiling = Math.min(max, min * 2 ** Math.min(failures, 30));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

// What happens on a connection, in order.
type SocketEvent =
  | { type: 'open' }
  | { type: 'message'; data: unknown }
  | { type: 'close'; code: number }
  | { type: 'no-welcome' }
  | { type: 'silent' }
  // The pump or heartbeat fiber failed: a bug, so the link must not carry on without it.
  | { type: 'crashed'; cause: Cause.Cause<unknown> };

// How a connection ended when the link goes on: why, and when it was welcomed, if it was.
interface Lost {
  why: string;
  welcomedAt?: number | undefined;
}

// The Agent's connection to the Control Plane, open until the scope closes. It only dials out
// (hard rule 3), sends its credential in the Authorization header, says hello, then sends a
// heartbeat on a timer. It reconnects with backoff and jitter after any failure, and stops for
// good only when the Control Plane refuses its credential or protocol version, or another Agent
// takes its place. Every message received is checked against the fixed Control Plane set;
// anything else drops the connection.
export const controlPlaneLink = Effect.fnUntraced(function* (options: LinkOptions) {
  const {
    url,
    credential,
    heartbeatMs = 30_000,
    silenceMs = heartbeatMs * 3,
    welcomeTimeoutMs = 15_000,
    minBackoffMs = 1_000,
    maxBackoffMs = 60_000,
    random = Math.random,
    maxUnsent = 1_000,
    maxInFlight = 20,
    alertsPerMinute = 290,
  } = options;
  const log = yield* AgentLog;

  let ready = false;
  let stopped = false;
  // Alerts and explanations waiting to be sent, oldest first, and those sent but not yet
  // acknowledged, by `keyOf`. An Alert's explanation always queues after it, and the Control
  // Plane handles messages in order, so the Alert is stored first.
  let waiting: Outgoing[] = [];
  const inFlight = new Map<string, Outgoing>();
  // The rate window outlives connections, so a reconnect does not reset it.
  let windowStart = -Infinity;
  let sentInWindow = 0;
  let dropped = 0;
  let droppedLoggedAt = -Infinity;
  // Rung whenever an Alert might now be sendable.
  const doorbell = yield* Queue.dropping<void>(1);
  const ring = () => void Queue.offerUnsafe(doorbell, undefined);

  // One connection, from dialling to its end. Fails only when the link must stop for good.
  const connection: Effect.Effect<Lost, LinkStopped> = Effect.gen(function* () {
    const events = yield* Queue.unbounded<SocketEvent>();
    let welcomedAt: number | undefined;
    let heardAt = 0;
    // The close code the Agent sends if it is the one leaving.
    let leaveCode = 1000;
    const leave = (code: number, why: string): Lost => {
      leaveCode = code;
      return { why, welcomedAt };
    };

    let socket: WebSocket;
    try {
      socket = new WebSocket(`${url}${GATEWAY_PATH}`, {
        headers: { Authorization: `Bearer ${credential}` },
      });
    } catch {
      // Its message can quote the header, so it is not shown.
      return { why: 'could not open a connection' };
    }
    // Starts closing the socket and lets go of it at once: Node's WebSocket waits for the
    // Control Plane's close frame for as long as it takes, and cannot force a close, so against
    // a wedged Control Plane the socket stays open until the Control Plane drops it (90s of
    // silence) or TCP gives up. Alerts in flight go back to the front, in order.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        ready = false;
        waiting = [...inFlight.values(), ...waiting];
        inFlight.clear();
        socket.onopen = socket.onmessage = socket.onclose = null;
        try {
          socket.close(leaveCode);
        } catch {
          // Already closing.
        }
      }),
    );
    socket.onopen = () => Queue.offerUnsafe(events, { type: 'open' });
    socket.onmessage = (e: MessageEvent) =>
      Queue.offerUnsafe(events, { type: 'message', data: e.data });
    socket.onclose = (e: CloseEvent) => Queue.offerUnsafe(events, { type: 'close', code: e.code });
    const send = (m: AgentMessage) => socket.send(encodeAgentMessage(m));

    // Covers the handshake as well as the wait for welcome.
    yield* Effect.sleep(welcomeTimeoutMs).pipe(
      Effect.andThen(Effect.sync(() => Queue.offerUnsafe(events, { type: 'no-welcome' }))),
      Effect.forkScoped,
    );

    // Sends waiting Alerts while within maxInFlight and the rate.
    const pump = Effect.gen(function* () {
      while (true) {
        yield* Queue.take(doorbell);
        while (waiting.length > 0 && inFlight.size < maxInFlight) {
          const now = yield* Clock.currentTimeMillis;
          if (now - windowStart >= MINUTE) {
            windowStart = now;
            sentInWindow = 0;
          }
          if (sentInWindow >= alertsPerMinute) {
            yield* Effect.sleep(windowStart + MINUTE - now);
            continue;
          }
          const m = waiting.shift()!;
          inFlight.set(keyOf(m), m);
          sentInWindow++;
          send(m);
        }
      }
    });

    // A child fiber's failure would otherwise go unseen; it ends the link instead.
    const watched = (child: Effect.Effect<never>) =>
      child.pipe(
        Effect.onError((cause) =>
          Effect.sync(() => {
            if (!Cause.hasInterruptsOnly(cause))
              Queue.offerUnsafe(events, { type: 'crashed', cause });
          }),
        ),
      );

    while (true) {
      const event = yield* Queue.take(events);
      if (event.type === 'crashed') return yield* Effect.die(Cause.squash(event.cause));
      if (event.type === 'silent') return leave(1000, 'no reply from the Control Plane');
      if (event.type === 'no-welcome') {
        if (welcomedAt === undefined) return leave(1000, 'no welcome in time');
        continue;
      }
      if (event.type === 'open') {
        send({ v: PROTOCOL_VERSION, type: 'hello', agentVersion: AGENT_VERSION });
        continue;
      }
      if (event.type === 'close') {
        if (event.code === CLOSE_CREDENTIAL) return yield* new CredentialRefused();
        if (event.code === CLOSE_VERSION) return yield* new VersionRefused();
        if (event.code === CLOSE_REPLACED) return yield* new Replaced();
        // Closing an already closed socket does nothing.
        return leave(1000, `close code ${event.code}`);
      }
      let m: ControlMessage;
      try {
        m = parseControlMessage(event.data);
      } catch {
        return leave(CLOSE_UNACCEPTABLE, 'a message the Agent does not accept');
      }
      heardAt = yield* Clock.currentTimeMillis;
      if (m.type === 'refused') {
        return yield* m.reason === 'credential' ? new CredentialRefused() : new VersionRefused();
      }
      if (m.type === 'welcome') {
        if (welcomedAt !== undefined) return leave(CLOSE_UNACCEPTABLE, 'a second welcome');
        welcomedAt = yield* Clock.currentTimeMillis;
        ready = true;
        log('connected to the Control Plane');
        const heartbeat = Effect.sleep(heartbeatMs).pipe(
          Effect.andThen(
            Effect.sync(() => send({ v: PROTOCOL_VERSION, type: 'heartbeat', sentAt: Date.now() })),
          ),
          Effect.forever,
        );
        // A connection can die without a close, and the Agent would otherwise send into it
        // unaware. So once nothing has been heard for `silenceMs`, it takes the link as dead.
        const silence = Clock.currentTimeMillis.pipe(
          Effect.andThen((now) =>
            heardAt + silenceMs <= now
              ? Effect.sync(() => Queue.offerUnsafe(events, { type: 'silent' })).pipe(
                  Effect.andThen(Effect.never),
                )
              : Effect.sleep(heardAt + silenceMs - now),
          ),
          Effect.forever,
        );
        yield* Effect.forkScoped(watched(heartbeat));
        yield* Effect.forkScoped(watched(silence));
        yield* Effect.forkScoped(watched(pump));
        // Alerts put back after the last connection go now, even if no new one arrives.
        ring();
        continue;
      }
      // Before welcome nothing else may arrive.
      if (welcomedAt === undefined) {
        return leave(CLOSE_UNACCEPTABLE, 'a message before welcome');
      }
      // A heartbeat reply needs nothing more: hearing it was the point.
      // An ack for an Alert not in flight, such as one already acknowledged, changes nothing.
      if (m.type === 'ack' && inFlight.delete(`alert:${m.alertId}`)) ring();
      if (m.type === 'explained' && inFlight.delete(`explanation:${m.alertId}`)) ring();
      if (m.type === 'answered' && inFlight.delete(`answer:${m.questionId}`)) ring();
      if (m.type === 'accounted' && inFlight.delete(`account:${m.day}`)) ring();
      if (m.type === 'drafted' && inFlight.delete(`draft:${m.draftId}`)) ring();
      if (m.type === 'question') options.onQuestion?.({ id: m.id, about: m.about, text: m.text });
      if (m.type === 'summarise') options.onSummarise?.({ id: m.id, alertIds: m.alertIds });
    }
  }).pipe(Effect.scoped);

  const run = Effect.gen(function* () {
    let failures = 0;
    while (true) {
      const lost = yield* connection;
      // Backoff starts again only after a connection that lasted, so one that fails straight
      // after welcome cannot loop quickly.
      const now = yield* Clock.currentTimeMillis;
      if (lost.welcomedAt !== undefined && now - lost.welcomedAt >= heartbeatMs) failures = 0;
      const wait = backoffMs(failures++, minBackoffMs, maxBackoffMs, random);
      log(`no Control Plane connection (${lost.why}); retrying in ${Math.ceil(wait / 1000)}s`);
      yield* Effect.sleep(wait);
    }
  }).pipe(
    Effect.tapError((e) =>
      Effect.sync(() =>
        log(
          e._tag === 'CredentialRefused'
            ? 'the Control Plane refused the Agent credential'
            : e._tag === 'VersionRefused'
              ? 'the Control Plane speaks another protocol version: upgrade the Agent'
              : 'another Agent connected with this credential; give each Agent its own',
        ),
      ),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        stopped = true;
        const all = [...waiting, ...inFlight.values()];
        for (const [type, noun] of [
          ['alert', 'Alert'],
          ['explanation', 'explanation'],
          ['answer', 'answer'],
          ['account', 'account'],
          ['draft', 'draft'],
        ] as const) {
          const n = all.filter((m) => m.type === type).length;
          if (n > 0) {
            log(`${n} ${noun}${n === 1 ? ' was' : 's were'} not acknowledged by the Control Plane`);
          }
        }
      }),
    ),
  );
  const fiber = yield* Effect.forkScoped(run);

  function queue(m: Outgoing) {
    if (stopped) return;
    waiting.push(m);
    if (waiting.length + inFlight.size > maxUnsent && waiting.length > 0) {
      waiting.shift();
      dropped++;
      if (Date.now() - droppedLoggedAt >= MINUTE) {
        droppedLoggedAt = Date.now();
        log(`over ${maxUnsent} messages unsent: dropped the oldest (${dropped} so far)`);
      }
    }
    ring();
  }

  const link: Link = {
    ended: Fiber.join(fiber),
    ready: () => ready,
    sendAlert: (a) => queue(alertMessage(a) as Outgoing),
    sendExplanation: (alertId, text) => queue(explanationMessage(alertId, text) as Outgoing),
    sendAnswer: (questionId, text) => queue(answerMessage(questionId, text) as Outgoing),
    sendAccount: (day, text) => queue(accountMessage(day, text) as Outgoing),
    sendDraft: (draftId, text) => queue(draftMessage(draftId, text) as Outgoing),
    unsent: () => waiting.length + inFlight.size,
  };
  return link;
}) satisfies (options: LinkOptions) => Effect.Effect<Link, never, Scope.Scope | AgentLog>;
