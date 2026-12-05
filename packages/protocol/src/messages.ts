import type { Alert, AlertId, RuleId, Severity } from '@nightgoose/core';

// The version both sides speak. A message with any other `v` is refused, and the Control Plane
// answers an Agent's `hello` from another version with `refused` (an Agent must be upgraded, not half understood).
export const PROTOCOL_VERSION = 1;

// An Alert as it crosses to the Control Plane. Its ID must match [A-Za-z0-9_-], stricter than
// core allows; the Agent uses UUIDs. No Team ID: the Control Plane takes the Team from
// the Agent's credential, so an Agent cannot file Alerts for another Team.
export interface WireAlert {
  id: AlertId;
  ruleId: RuleId;
  // The rule's name from the Team's rule file, so people see more than its ID.
  ruleName: string;
  severity: Severity;
  firedAt: number;
  keys: Readonly<Record<string, string>>;
  nextSteps: readonly string[];
  // Evidence Excerpts, redacted in the Agent. Source-derived: attacker-controlled text.
  evidence: readonly string[];
}

// Agent -> Control Plane. Nothing here can carry raw Source data or credentials: only an Alert's
// key values, next steps, redacted Evidence Excerpts and redacted Analyst output, all that may
// cross to the Control Plane (ADR 0001, 0002).
export type AgentMessage =
  | { v: typeof PROTOCOL_VERSION; type: 'hello'; agentVersion: string }
  | { v: typeof PROTOCOL_VERSION; type: 'heartbeat'; sentAt: number }
  | { v: typeof PROTOCOL_VERSION; type: 'alert'; alert: WireAlert }
  // The Analyst's explanation of an Alert this Agent sent, redacted in the Agent. Written by an
  // LLM from Source data, so attacker-controlled text.
  | { v: typeof PROTOCOL_VERSION; type: 'explanation'; alertId: AlertId; text: string }
  // The Analyst's answer to a Responder's question, redacted in the Agent. Attacker-controlled
  // text, as for an explanation.
  | { v: typeof PROTOCOL_VERSION; type: 'answer'; questionId: string; text: string }
  // The Analyst's account of the Alerts this Agent raised in the 24 hours before the Daily
  // Summary for `day` (YYYY-MM-DD) fell due, redacted in the Agent. Attacker-controlled text, as
  // for an explanation.
  | { v: typeof PROTOCOL_VERSION; type: 'account'; day: string; text: string }
  // The Analyst's draft of an Executive Summary asked for by `summarise`, redacted in the Agent.
  // Attacker-controlled text, as for an explanation.
  | { v: typeof PROTOCOL_VERSION; type: 'draft'; draftId: string; text: string };

export const REFUSAL_REASONS = ['protocol-version', 'credential'] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

export const QUESTION_SUBJECTS = ['alert', 'incident'] as const;
export type QuestionSubject = (typeof QUESTION_SUBJECTS)[number];

// Control Plane -> Agent: the whole set. There is no message that carries a query, a Detection
// Rule, a Known Source or code, and none that can suppress an Alert (ADR 0006).
// A question can only pick which Alert or Incident it is about.
export type ControlMessage =
  | { v: typeof PROTOCOL_VERSION; type: 'welcome' }
  | { v: typeof PROTOCOL_VERSION; type: 'refused'; reason: RefusalReason }
  | { v: typeof PROTOCOL_VERSION; type: 'ack'; alertId: AlertId }
  // The explanation of this Alert was received.
  | { v: typeof PROTOCOL_VERSION; type: 'explained'; alertId: AlertId }
  // The answer to this question was received.
  | { v: typeof PROTOCOL_VERSION; type: 'answered'; questionId: string }
  // The account for this day was received.
  | { v: typeof PROTOCOL_VERSION; type: 'accounted'; day: string }
  // The draft was received.
  | { v: typeof PROTOCOL_VERSION; type: 'drafted'; draftId: string }
  // The reply to the Agent's heartbeat, with its sentAt.
  | { v: typeof PROTOCOL_VERSION; type: 'heartbeat'; sentAt: number }
  | {
      v: typeof PROTOCOL_VERSION;
      type: 'question';
      id: string;
      about: { kind: QuestionSubject; id: string };
      text: string;
    }
  // An Incident Lead asks for a draft of the Incident's Executive Summary, from the Incident's
  // Alerts this Agent raised. It only picks Alerts.
  | { v: typeof PROTOCOL_VERSION; type: 'summarise'; id: string; alertIds: string[] };

// The Agent's message for an Alert's explanation.
export function explanationMessage(alertId: AlertId, text: string): AgentMessage {
  return { v: PROTOCOL_VERSION, type: 'explanation', alertId, text };
}

// The Agent's message for the Analyst's answer to a question.
export function answerMessage(questionId: string, text: string): AgentMessage {
  return { v: PROTOCOL_VERSION, type: 'answer', questionId, text };
}

// The Agent's message for the Analyst's account of a day.
export function accountMessage(day: string, text: string): AgentMessage {
  return { v: PROTOCOL_VERSION, type: 'account', day, text };
}

// The Agent's message for the Analyst's draft of an Executive Summary.
export function draftMessage(draftId: string, text: string): AgentMessage {
  return { v: PROTOCOL_VERSION, type: 'draft', draftId, text };
}

// The Agent's message for a raised Alert.
export function alertMessage(a: Alert): AgentMessage {
  return {
    v: PROTOCOL_VERSION,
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
  };
}
