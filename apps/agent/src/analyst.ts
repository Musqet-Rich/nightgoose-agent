import {
  type Alert,
  type AlertId,
  type AnalystBudget,
  budgetAllows,
  answerQuestionRequest,
  dailyAccountRequest,
  draftSummaryRequest,
  explainAlertRequest,
  freshBudget,
  type LlmProvider,
  type LlmRequest,
  spend,
  summaryDay,
  summaryWindow,
  tidyExplanation,
} from '@nightgoose/core';
import { anthropicProvider } from '@nightgoose/llm-anthropic';
import type { AnalystConfig } from './config.ts';
import { redact } from './evidence.ts';

// The Analyst in the Agent (ADR 0002): explains each Alert raised, answers Responders' questions
// about them, writes its account of each day for the Daily Summary and drafts Executive
// Summaries, one at a time, on the Team's own LLM key and within its daily token budget. What it
// writes is redacted here like Evidence Excerpts, since a poisoned log line could try to make it
// quote a secret. It has no tools.

// Alerts waiting to be explained. Past this, new ones go unexplained, so a flood cannot queue
// work for hours.
export const MAX_WAITING = 50;
// Alerts kept to answer questions about: the latest this Agent raised since it started.
export const MAX_KNOWN = 1000;

export interface Explanation {
  alertId: AlertId;
  text: string;
}

export interface Answer {
  questionId: string;
  text: string;
}

// The Analyst's account of the Alerts raised in the 24 hours before `day`'s Daily Summary.
export interface Account {
  day: string;
  text: string;
}

// The Analyst's draft of an Incident's Executive Summary, which its Incident Lead edits before
// publishing.
export interface Draft {
  draftId: string;
  text: string;
}

// An Incident Lead's request for a draft, as the Control Plane sends it: the Incident's Alerts
// this Agent raised.
export interface DraftRequest {
  id: string;
  alertIds: readonly string[];
}

// A Responder's question, as the Control Plane sends it.
export interface AskedQuestion {
  id: string;
  about: { kind: 'alert' | 'incident'; id: string };
  text: string;
}

// Fixed answers for questions the Analyst cannot put to the model.
export const CANNOT = {
  incident: 'The Analyst can only answer questions about a single Alert for now.',
  unheld: `This Agent no longer holds any of the Incident's Alerts, so the Analyst cannot draft its Executive Summary. It keeps the last ${MAX_KNOWN.toLocaleString('en-GB')} Alerts it raised, until it restarts.`,
  unknown: `This Agent no longer holds that Alert, so the Analyst cannot answer. It keeps the last ${MAX_KNOWN.toLocaleString('en-GB')} Alerts it raised, until it restarts.`,
  busy: 'The Analyst has too much waiting. Ask again in a few minutes.',
  budget: "The Analyst has used today's token budget. Ask again after midnight UTC.",
  failed: 'The Analyst could not answer just now. Ask again in a few minutes.',
  off: "The Analyst is not set up in this Team's Agent.",
} as const;

export interface Analyst {
  // Queues the Alert. `done` hears its explanation, if it gets one.
  explain(alert: Alert): void;
  // Queues a question. `answered` hears its answer, which may be one of CANNOT. A question
  // already taken is ignored, as the Control Plane sends it again after a reconnect.
  ask(question: AskedQuestion): void;
  // Queues the account of `day` (YYYY-MM-DD) from the Alerts this Agent raised in the 24 hours
  // before its Daily Summary. `accounted` hears it. A day without Alerts gets no account, as the
  // Daily Summary's counts say it was quiet; nor does one this Agent did not see from its start.
  account(day: string): void;
  // Queues a draft of an Executive Summary from the Alerts asked about that this Agent holds.
  // `drafted` hears it, which may be one of CANNOT. A request already taken is ignored, likewise.
  draft(request: DraftRequest): void;
  // Resolves once everything queued is done or given up.
  idle(): Promise<void>;
}

export function analyst(options: {
  provider: LlmProvider;
  dailyTokens: number;
  done: (e: Explanation) => void;
  answered: (a: Answer) => void;
  accounted: (a: Account) => void;
  drafted: (d: Draft) => void;
  log: (line: string) => void;
  now?: () => number;
  signal?: AbortSignal;
}): Analyst {
  const now = options.now ?? Date.now;
  let budget: AnalystBudget = freshBudget(now());
  let warnedDay = '';
  let waiting = 0;
  // Set while the queue is full, so a flood is logged once rather than once an Alert.
  let full = false;
  let chain = Promise.resolve();
  // Alerts raised, oldest first (a Map keeps insertion order), and the questions taken.
  const known = new Map<string, Alert>();
  const taken = new Set<string>();
  // When this Agent started, and how many Alerts it raised in each Daily Summary's 24 hours, by
  // the day before the summary's (summaryDay of the Alert's time). Only the latest few are kept.
  const started = now();
  const raisedIn = new Map<string, number>();

  // Asks the model, and returns its text redacted and tidied, or undefined when it cannot.
  const call = async (request: LlmRequest, keys: Alert['keys']): Promise<string | undefined> => {
    if (!budgetAllows(budget, options.dailyTokens, now())) {
      if (warnedDay !== budget.day) {
        warnedDay = budget.day;
        options.log(
          `analyst budget spent for ${budget.day}: Alerts go unexplained until tomorrow (UTC)`,
        );
      }
      return undefined;
    }
    try {
      const reply = await options.provider.complete(request);
      budget = spend(budget, reply, now());
      // Redacted before it is cut, so a cut cannot split a secret and hide it from redaction.
      const lines = reply.text.replace(/\r\n?/g, '\n').split('\n');
      const redacted = lines.map((l) => redact(l, keys, Number.MAX_SAFE_INTEGER));
      const text = tidyExplanation(redacted.join('\n'));
      return text.trim() === '' ? undefined : text;
    } catch (e) {
      const cost = e as { inputTokens?: unknown; outputTokens?: unknown };
      const tokens = (v: unknown) => (typeof v === 'number' ? v : 0);
      budget = spend(
        budget,
        {
          text: '',
          inputTokens: tokens(cost.inputTokens),
          outputTokens: tokens(cost.outputTokens),
        },
        now(),
      );
      // A stop cuts the call short on purpose: that is no failure.
      if (!options.signal?.aborted) {
        options.log(`analyst: ${e instanceof Error ? e.message : 'the call failed'}`);
      }
      return undefined;
    }
  };

  const explainOne = async (alert: Alert) => {
    if (options.signal?.aborted) return;
    const text = await call(explainAlertRequest(alert), alert.keys);
    if (text !== undefined) options.done({ alertId: alert.id, text });
  };

  const answerOne = async (q: AskedQuestion) => {
    if (options.signal?.aborted) return;
    const reply = (text: string) => options.answered({ questionId: q.id, text });
    if (q.about.kind !== 'alert') return reply(CANNOT.incident);
    const alert = known.get(q.about.id);
    if (!alert) return reply(CANNOT.unknown);
    const before = budgetAllows(budget, options.dailyTokens, now());
    const text = await call(answerQuestionRequest(alert, q.text), alert.keys);
    if (options.signal?.aborted) return;
    reply(text ?? (before ? CANNOT.failed : CANNOT.budget));
  };

  const accountOne = async (day: string, held: Alert[], raised: number) => {
    if (options.signal?.aborted) return;
    // Redaction leaves the Alerts' own key values readable, as it does in an explanation.
    const keys = Object.fromEntries(
      held.flatMap((a, i) => Object.entries(a.keys).map(([k, v]) => [`${i}.${k}`, v])),
    );
    const text = await call(dailyAccountRequest(held, raised), keys);
    if (text !== undefined && !options.signal?.aborted) options.accounted({ day, text });
  };

  const draftOne = async (r: DraftRequest) => {
    if (options.signal?.aborted) return;
    const reply = (text: string) => options.drafted({ draftId: r.id, text });
    const held = r.alertIds.flatMap((id) => known.get(id) ?? []);
    if (held.length === 0) return reply(CANNOT.unheld);
    // Redaction leaves the Alerts' own key values readable, as it does in an explanation.
    const keys = Object.fromEntries(
      held.flatMap((a, i) => Object.entries(a.keys).map(([k, v]) => [`${i}.${k}`, v])),
    );
    const before = budgetAllows(budget, options.dailyTokens, now());
    const text = await call(draftSummaryRequest(held), keys);
    if (options.signal?.aborted) return;
    reply(text ?? (before ? CANNOT.failed : CANNOT.budget));
  };

  // Runs `work` after everything queued, unless MAX_WAITING are already waiting.
  const enqueue = (work: () => Promise<void>): boolean => {
    if (waiting >= MAX_WAITING) {
      if (!full) {
        full = true;
        options.log(
          `analyst: ${MAX_WAITING} Alerts, questions, accounts or drafts already waiting, so new ones are dropped until there is room`,
        );
      }
      return false;
    }
    full = false;
    waiting += 1;
    chain = chain.then(work).finally(() => {
      waiting -= 1;
    });
    return true;
  };

  return {
    explain(alert) {
      known.delete(alert.id);
      known.set(alert.id, alert);
      if (known.size > MAX_KNOWN) known.delete(known.keys().next().value!);
      const before = summaryDay(alert.firedAt);
      raisedIn.set(before, (raisedIn.get(before) ?? 0) + 1);
      if (raisedIn.size > 3) raisedIn.delete(raisedIn.keys().next().value!);
      enqueue(() => explainOne(alert));
    },
    ask(q) {
      if (taken.has(q.id)) return;
      if (!enqueue(() => answerOne(q))) {
        options.answered({ questionId: q.id, text: CANNOT.busy });
      }
      taken.add(q.id);
      if (taken.size > MAX_KNOWN) taken.delete(taken.values().next().value!);
    },
    draft(r) {
      const key = `draft:${r.id}`;
      if (taken.has(key)) return;
      if (!enqueue(() => draftOne(r))) options.drafted({ draftId: r.id, text: CANNOT.busy });
      taken.add(key);
      if (taken.size > MAX_KNOWN) taken.delete(taken.values().next().value!);
    },
    account(day) {
      const { from, to } = summaryWindow(day);
      // Its first minute is allowed: rules look back over minutes, so nothing raised is missed.
      if (started > from + 60_000) {
        options.log(`analyst: no account for ${day}, as this Agent started part way through it`);
        return;
      }
      const held = [...known.values()].filter((a) => a.firedAt >= from && a.firedAt < to);
      const raised = raisedIn.get(summaryDay(from)) ?? 0;
      if (held.length > 0) enqueue(() => accountOne(day, held, raised));
    },
    idle: () => chain,
  };
}

// The configured provider, with the key from the variable the config names. A missing key is
// named, never shown.
export function analystProvider(
  config: AnalystConfig,
  env: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
): LlmProvider {
  const apiKey = env[config.apiKeyEnv]?.trim();
  if (!apiKey) throw new Error(`analyst: the environment variable ${config.apiKeyEnv} is not set`);
  return anthropicProvider({ apiKey, model: config.model, signal });
}
