import {
  type AlertId,
  isControl,
  isGroupField,
  isInvisible,
  isLoneSurrogate,
  MAX_EVIDENCE,
  MAX_EXCERPT_CHARS,
  MAX_DRAFT_ALERTS,
  MAX_EXPLANATION_CHARS,
  MAX_QUESTION_CHARS,
  MAX_GROUP_BY,
  MAX_KEY_VALUE,
  MAX_NEXT_STEP_CHARS,
  MAX_NEXT_STEPS,
  ruleId,
  SEVERITIES,
  type Severity,
} from '@nightgoose/core';
import {
  type AgentMessage,
  type ControlMessage,
  PROTOCOL_VERSION,
  QUESTION_SUBJECTS,
  type QuestionSubject,
  REFUSAL_REASONS,
  type RefusalReason,
  type WireAlert,
} from './messages.ts';

// The largest message either side accepts, in characters. JSON escaping can make an Alert at
// its limits about 51k.
export const MAX_MESSAGE_CHARS = 64 * 1024;
export { MAX_QUESTION_CHARS };
// A key value or Evidence Excerpt may carry a "[+N more]" note past its limit when cut short.
const MAX_WIRE_KEY_VALUE = MAX_KEY_VALUE + 40;
const MAX_WIRE_EXCERPT = MAX_EXCERPT_CHARS + 40;
// An explanation may carry the same note.
export const MAX_WIRE_EXPLANATION = MAX_EXPLANATION_CHARS + 40;
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const AGENT_VERSION = /^[0-9A-Za-z.+-]{1,50}$/;

// A real calendar day, as YYYY-MM-DD.
function day(value: unknown): string {
  const d = matching(value, 'day', /^\d{4}-\d{2}-\d{2}$/);
  if (
    Number.isNaN(Date.parse(`${d}T00:00:00Z`)) ||
    new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d
  ) {
    throw new ProtocolError('day must be a real date');
  }
  return d;
}

// A message was refused. `code` is `version` when it spoke another protocol version, so the
// receiver can say so, and `malformed` otherwise. Messages never echo the offending value.
export class ProtocolError extends Error {
  override name = 'ProtocolError';
  readonly code: 'malformed' | 'version';
  constructor(message: string, code: 'malformed' | 'version' = 'malformed') {
    super(message);
    this.code = code;
  }
}

type Fields = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Refuses an object with a missing or unknown field, so nothing rides along unchecked.
function exact(value: unknown, what: string, fields: readonly string[]): Fields {
  if (!isObject(value)) throw new ProtocolError(`${what} must be an object`);
  for (const k of Object.keys(value)) {
    if (!fields.includes(k)) throw new ProtocolError(`${what} has an unknown field`);
  }
  for (const k of fields) {
    if (!Object.hasOwn(value, k)) throw new ProtocolError(`${what} is missing ${k}`);
  }
  return value;
}

interface TextRules {
  max: number;
  blank?: boolean; // allow an empty or all-space value
  layout?: boolean; // allow tabs and line breaks
  invisible?: boolean; // allow zero-width and text-direction characters
}

// Plain text: no controls, no half surrogate pairs, and by default no zero-width or
// text-direction characters, which can make one value pose as another.
function plain(value: unknown, what: string, rules: TextRules): string {
  const refuse = () =>
    new ProtocolError(`${what} must be up to ${rules.max} characters of plain text`);
  if (typeof value !== 'string' || value.length > rules.max) throw refuse();
  if (!rules.blank && value.trim() === '') throw refuse();
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    if (rules.layout && (c === 0x09 || c === 0x0a || c === 0x0d)) continue;
    if (isControl(c) || isLoneSurrogate(c) || (isInvisible(c) && !rules.invisible)) throw refuse();
  }
  return value;
}

function matching(value: unknown, what: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new ProtocolError(`${what} is not valid`);
  }
  return value;
}

function oneOf<T extends string>(value: unknown, what: string, options: readonly T[]): T {
  if (!options.includes(value as T)) {
    throw new ProtocolError(`${what} must be one of ${options.join(', ')}`);
  }
  return value as T;
}

function time(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolError(`${what} must be a time in milliseconds`);
  }
  return value;
}

// Reads the JSON text of one message and checks its version and type.
function envelope(text: unknown, types: readonly string[]): Fields & { type: string } {
  if (typeof text !== 'string') throw new ProtocolError('a message must be text');
  if (text.length > MAX_MESSAGE_CHARS) {
    throw new ProtocolError(`a message must be at most ${MAX_MESSAGE_CHARS} characters`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProtocolError('a message must be JSON');
  }
  if (!isObject(value)) throw new ProtocolError('a message must be a JSON object');
  if (!Number.isSafeInteger(value.v) || (value.v as number) < 1) {
    throw new ProtocolError('a message must give its protocol version');
  }
  if (value.v !== PROTOCOL_VERSION) {
    throw new ProtocolError(`protocol version ${String(value.v)} is not spoken here`, 'version');
  }
  if (typeof value.type !== 'string' || !types.includes(value.type)) {
    throw new ProtocolError('unknown message type');
  }
  return value as Fields & { type: string };
}

function wireAlert(value: unknown): WireAlert {
  const a = exact(value, 'alert', [
    'id',
    'ruleId',
    'ruleName',
    'severity',
    'firedAt',
    'keys',
    'nextSteps',
    'evidence',
  ]);
  let rule;
  try {
    rule = ruleId(typeof a.ruleId === 'string' ? a.ruleId : '');
  } catch {
    throw new ProtocolError('alert rule ID is not valid');
  }
  if (!isObject(a.keys)) throw new ProtocolError('alert keys must be an object');
  const names = Object.keys(a.keys);
  if (names.length === 0 || names.length > MAX_GROUP_BY || !names.every(isGroupField)) {
    throw new ProtocolError(`alert keys must name 1 to ${MAX_GROUP_BY} snake_case fields`);
  }
  const keys: Record<string, string> = {};
  for (const name of names) {
    // Blank is allowed: a firing missing a grouping field keys on blank (core keyValue).
    keys[name] = plain(a.keys[name], 'an alert key value', {
      max: MAX_WIRE_KEY_VALUE,
      blank: true,
    });
  }
  if (
    !Array.isArray(a.nextSteps) ||
    a.nextSteps.length < 1 ||
    a.nextSteps.length > MAX_NEXT_STEPS
  ) {
    throw new ProtocolError(`alert next steps must list 1 to ${MAX_NEXT_STEPS} steps`);
  }
  if (!Array.isArray(a.evidence) || a.evidence.length > MAX_EVIDENCE) {
    throw new ProtocolError(`alert evidence must list at most ${MAX_EVIDENCE} excerpts`);
  }
  return {
    id: matching(a.id, 'alert ID', ID) as AlertId,
    ruleId: rule,
    // Follows core's rule for a rule name.
    ruleName: plain(a.ruleName, 'alert rule name', { max: 200, invisible: true }),
    severity: oneOf<Severity>(a.severity, 'alert severity', SEVERITIES),
    firedAt: time(a.firedAt, 'alert firedAt'),
    keys,
    // Next steps come from the Team's rule file and follow core's rule for them.
    nextSteps: a.nextSteps.map((s: unknown) =>
      plain(s, 'a next step', { max: MAX_NEXT_STEP_CHARS, invisible: true }),
    ),
    // The Agent makes excerpts visible text, escaping controls and invisible characters.
    evidence: a.evidence.map((s: unknown) =>
      plain(s, 'an Evidence Excerpt', { max: MAX_WIRE_EXCERPT }),
    ),
  };
}

// The Control Plane's check of a message from an Agent. Throws ProtocolError when it is not
// one of the fixed Agent messages, exactly.
export function parseAgentMessage(text: unknown): AgentMessage {
  const m = envelope(text, [
    'hello',
    'heartbeat',
    'alert',
    'explanation',
    'answer',
    'account',
    'draft',
  ]);
  const v = PROTOCOL_VERSION;
  switch (m.type) {
    case 'hello':
      exact(m, 'hello', ['v', 'type', 'agentVersion']);
      return {
        v,
        type: 'hello',
        agentVersion: matching(m.agentVersion, 'agent version', AGENT_VERSION),
      };
    case 'heartbeat':
      exact(m, 'heartbeat', ['v', 'type', 'sentAt']);
      return { v, type: 'heartbeat', sentAt: time(m.sentAt, 'heartbeat sentAt') };
    case 'explanation':
      exact(m, 'explanation', ['v', 'type', 'alertId', 'text']);
      return {
        v,
        type: 'explanation',
        alertId: matching(m.alertId, 'alert ID', ID) as AlertId,
        // The Agent makes it visible text, escaping controls and invisible characters, but
        // keeps line breaks.
        text: plain(m.text, 'explanation', { max: MAX_WIRE_EXPLANATION, layout: true }),
      };
    case 'answer':
      exact(m, 'answer', ['v', 'type', 'questionId', 'text']);
      return {
        v,
        type: 'answer',
        questionId: matching(m.questionId, 'question ID', ID),
        text: plain(m.text, 'answer', { max: MAX_WIRE_EXPLANATION, layout: true }),
      };
    case 'account':
      exact(m, 'account', ['v', 'type', 'day', 'text']);
      return {
        v,
        type: 'account',
        day: day(m.day),
        text: plain(m.text, 'account', { max: MAX_WIRE_EXPLANATION, layout: true }),
      };
    case 'draft':
      exact(m, 'draft', ['v', 'type', 'draftId', 'text']);
      return {
        v,
        type: 'draft',
        draftId: matching(m.draftId, 'draft ID', ID),
        text: plain(m.text, 'draft', { max: MAX_WIRE_EXPLANATION, layout: true }),
      };
    default:
      exact(m, 'alert message', ['v', 'type', 'alert']);
      return { v, type: 'alert', alert: wireAlert(m.alert) };
  }
}

// The Agent's check of a message from the Control Plane, which it does not trust
// (ADR 0006). Throws ProtocolError when it is not one of the fixed Control messages, exactly.
export function parseControlMessage(text: unknown): ControlMessage {
  const m = envelope(text, [
    'welcome',
    'refused',
    'ack',
    'explained',
    'answered',
    'accounted',
    'heartbeat',
    'question',
    'drafted',
    'summarise',
  ]);
  const v = PROTOCOL_VERSION;
  switch (m.type) {
    case 'welcome':
      exact(m, 'welcome', ['v', 'type']);
      return { v, type: 'welcome' };
    case 'refused':
      exact(m, 'refused', ['v', 'type', 'reason']);
      return {
        v,
        type: 'refused',
        reason: oneOf<RefusalReason>(m.reason, 'reason', REFUSAL_REASONS),
      };
    case 'ack':
      exact(m, 'ack', ['v', 'type', 'alertId']);
      return { v, type: 'ack', alertId: matching(m.alertId, 'alert ID', ID) as AlertId };
    case 'explained':
      exact(m, 'explained', ['v', 'type', 'alertId']);
      return { v, type: 'explained', alertId: matching(m.alertId, 'alert ID', ID) as AlertId };
    case 'answered':
      exact(m, 'answered', ['v', 'type', 'questionId']);
      return { v, type: 'answered', questionId: matching(m.questionId, 'question ID', ID) };
    case 'accounted':
      exact(m, 'accounted', ['v', 'type', 'day']);
      return { v, type: 'accounted', day: day(m.day) };
    case 'heartbeat':
      exact(m, 'heartbeat', ['v', 'type', 'sentAt']);
      return { v, type: 'heartbeat', sentAt: time(m.sentAt, 'heartbeat sentAt') };
    case 'drafted':
      exact(m, 'drafted', ['v', 'type', 'draftId']);
      return { v, type: 'drafted', draftId: matching(m.draftId, 'draft ID', ID) };
    case 'summarise': {
      exact(m, 'summarise', ['v', 'type', 'id', 'alertIds']);
      const ids = m.alertIds;
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_DRAFT_ALERTS) {
        throw new ProtocolError(`summarise must list 1 to ${MAX_DRAFT_ALERTS} Alert IDs`);
      }
      const alertIds = ids.map((a: unknown) => matching(a, 'alert ID', ID));
      if (new Set(alertIds).size !== alertIds.length) {
        throw new ProtocolError('summarise lists an Alert ID twice');
      }
      return { v, type: 'summarise', id: matching(m.id, 'draft ID', ID), alertIds };
    }
    default: {
      exact(m, 'question', ['v', 'type', 'id', 'about', 'text']);
      const about = exact(m.about, 'question subject', ['kind', 'id']);
      return {
        v,
        type: 'question',
        id: matching(m.id, 'question ID', ID),
        about: {
          kind: oneOf<QuestionSubject>(about.kind, 'question subject', QUESTION_SUBJECTS),
          id: matching(about.id, 'question subject ID', ID),
        },
        text: plain(m.text, 'question text', {
          max: MAX_QUESTION_CHARS,
          layout: true,
          // A Responder's own text, often pasted: emoji sequences use zero-width joiners.
          invisible: true,
        }),
      };
    }
  }
}

// Messages are checked on the way out too, so a bug cannot send what the other side refuses.
export function encodeAgentMessage(message: AgentMessage): string {
  const text = JSON.stringify(message);
  parseAgentMessage(text);
  return text;
}

export function encodeControlMessage(message: ControlMessage): string {
  const text = JSON.stringify(message);
  parseControlMessage(text);
  return text;
}
