import { randomUUID } from 'node:crypto';
import { type Alert, alert, type AlertKey, isDuplicate, type TeamId } from '@nightgoose/core';
import type { RuleFile, SourceReader } from '@nightgoose/rule-format';
import { excerpter } from './evidence.ts';

// A query that returns more firings than this is cut short and reported, so one broad query
// cannot flood the Alert Queue.
export const MAX_FIRINGS = 1_000;
const MINUTE = 60_000;
// An evidence query reads the lines of the last EVIDENCE_MINUTES, or of the rule's interval
// when that is longer, up to EVIDENCE_LINES of them.
export const EVIDENCE_MINUTES = 15;
export const EVIDENCE_LINES = 1_000;

export interface Evaluator {
  // Runs every rule that is due at `now` and returns the Alerts raised, duplicates dropped.
  // `signal` stops the tick early, such as when the Agent is stopping.
  tick(now: number, signal?: AbortSignal): Promise<Alert[]>;
}

export interface EvaluatorOptions {
  teamId: TeamId;
  rules: readonly (RuleFile & { path: string })[];
  readers: ReadonlyMap<string, SourceReader>;
  // A rule's query failed or was cut short; it is retried when next due.
  onError: (rulePath: string, message: string) => void;
  // A rule's evidence query failed. Its Alerts were still raised, without Evidence Excerpts, so
  // this is not counted as a failed query. Defaults to onError.
  onWarning?: (rulePath: string, message: string) => void;
  newId?: () => string;
}

// Evaluates Detection Rules locally against the Team's Sources. Refuses to start if a rule
// names a Source with no reader, so a typo cannot silently turn a rule off.
export function evaluator(options: EvaluatorOptions): Evaluator {
  const { teamId, rules, readers, onError, onWarning = onError, newId = randomUUID } = options;
  const unread = rules
    .filter((r) => readers.get(r.source)?.language !== r.language)
    .map((r) => `${r.path} (source ${r.source}, ${r.language})`);
  if (unread.length > 0) {
    throw new Error(`no configured Source reads these rules: ${unread.join(', ')}`);
  }
  const lineless = rules
    .filter((r) => r.evidence !== undefined && !readers.get(r.source)?.lines)
    .map((r) => `${r.path} (source ${r.source})`);
  if (lineless.length > 0) {
    throw new Error(
      `these rules have an evidence query, but their Source holds no log lines: ${lineless.join(', ')}`,
    );
  }
  const refused = rules.flatMap((r) => {
    try {
      readers.get(r.source)?.validate?.(r);
      return [];
    } catch (e) {
      return [`${r.path} (${e instanceof Error ? e.message : String(e)})`];
    }
  });
  if (refused.length > 0) {
    throw new Error(`these rules use syntax their Source does not support: ${refused.join(', ')}`);
  }
  const nextAt = new Map<string, number>();
  // When an Alert was last raised per key, for the Dedupe Window.
  const lastRaised = new Map<AlertKey, { at: number; windowMs: number }>();

  async function run(
    file: (typeof rules)[number],
    now: number,
    signal?: AbortSignal,
  ): Promise<Alert[]> {
    const reader = readers.get(file.source);
    if (!reader) return [];
    let firings: readonly Readonly<Record<string, unknown>>[];
    try {
      firings = await reader.query(file.query, now, signal);
    } catch (e) {
      // A query cut off because the Agent is stopping is not a Source failure.
      if (signal?.aborted) return [];
      onError(file.path, e instanceof Error ? e.message : String(e));
      return [];
    }
    if (firings.length > MAX_FIRINGS) {
      onError(
        file.path,
        `query returned ${firings.length} firings; only the first ${MAX_FIRINGS} were kept`,
      );
      firings = firings.slice(0, MAX_FIRINGS);
    }
    const raised: Alert[] = [];
    for (const fields of firings) {
      const a = alert({ id: newId(), teamId, firedAt: now, fields }, file.rule);
      if (isDuplicate(lastRaised.get(a.key)?.at, now, file.rule)) continue;
      lastRaised.set(a.key, { at: now, windowMs: file.rule.dedupeWindowMs });
      raised.push(a);
    }
    if (file.evidence === undefined || !reader.lines || raised.length === 0) return raised;
    // One evidence query per rule run, shared by its Alerts. If it fails the Alerts are still
    // raised, without Evidence Excerpts.
    let lines: readonly string[];
    try {
      const from = now - Math.max(EVIDENCE_MINUTES, file.everyMinutes) * MINUTE;
      lines = await reader.lines(file.evidence, from, now, EVIDENCE_LINES, signal);
    } catch (e) {
      if (!signal?.aborted) {
        onWarning(file.path, `evidence query: ${e instanceof Error ? e.message : String(e)}`);
      }
      return raised;
    }
    const excerptsFor = excerpter(lines);
    return raised.map((a) => ({ ...a, evidence: excerptsFor(a.keys) }));
  }

  return {
    async tick(now, signal) {
      // Keys past their window can no longer dedupe anything, so memory tracks only recent ones.
      for (const [key, last] of lastRaised) {
        if (now - last.at >= last.windowMs) lastRaised.delete(key);
      }
      const raised: Alert[] = [];
      // Schedules run on whole minutes, so a tick that wakes a few milliseconds early or late
      // into its minute still runs every rule that is due.
      const minute = Math.floor(now / MINUTE) * MINUTE;
      for (const file of rules) {
        if (signal?.aborted) break;
        const due = nextAt.get(file.path) ?? minute;
        // A due time further off than one interval means the clock went back; run now.
        if (due > minute && due - minute <= file.everyMinutes * MINUTE) continue;
        nextAt.set(file.path, minute + file.everyMinutes * MINUTE);
        raised.push(...(await run(file, now, signal)));
      }
      return raised;
    },
  };
}
