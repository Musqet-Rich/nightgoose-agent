import type { Alert } from '@nightgoose/core';
import type { Evaluator } from './evaluate.ts';
import { err, runMain, startEvaluator } from './start.ts';

const MINUTE = 60_000;
// Long enough to re-run a month-old attack; short enough that a typo in a date cannot send
// years of queries to the Team's Source.
export const MAX_REPLAY_DAYS = 31;
const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?Z$/;

// Runs the evaluator over a past window as if the Agent had been running then: one tick per
// whole minute from `from` to `to`, so each rule runs on its schedule, the Dedupe Window applies
// and each Alert's firedAt is the minute it would have fired.
export async function replay(
  engine: Evaluator,
  from: number,
  to: number,
  onAlert: (a: Alert) => void,
  signal?: AbortSignal,
): Promise<void> {
  for (let at = Math.ceil(from / MINUTE) * MINUTE; at <= to && !signal?.aborted; at += MINUTE) {
    for (const a of await engine.tick(at, signal)) onAlert(a);
  }
}

// Checks a Replay window: UTC times, `from` before `to`, not in the future, and at most
// MAX_REPLAY_DAYS long. Returns the window in milliseconds, or the reason it is refused.
export function replayWindow(
  from: string,
  to: string,
  now: number,
): { from: number; to: number } | string {
  if (!UTC.test(from) || !UTC.test(to)) {
    return 'times must be UTC, such as 2026-11-16T00:00Z';
  }
  const f = Date.parse(from);
  const t = Date.parse(to);
  // Date.parse rolls 30 February over to 2 March; a date that does not read back is refused.
  const real = (ms: number, text: string) =>
    !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 16) === text.slice(0, 16);
  if (!real(f, from) || !real(t, to)) return 'not a real date';
  if (f >= t) return '--from must be before --to';
  if (t > now) return '--to is in the future; Replay reads only the past';
  if (t - f > MAX_REPLAY_DAYS * 24 * 60 * MINUTE) {
    return `the window is longer than ${MAX_REPLAY_DAYS} days`;
  }
  return { from: f, to: t };
}

const USAGE = 'usage: replay <config file> --from <UTC time> --to <UTC time>';

// Usage: node apps/agent/src/replay.ts <config file> --from 2026-11-16T00:00Z --to 2026-11-18T00:00Z
// Runs the Team's Detection Rules over a past window and writes each Alert that would have been
// raised as one JSON line on stdout. Stops and exits 1 at the first failed query, so a gap is not
// read as quiet and a dead Source is not asked thousands more times.
export async function main(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  out: (line: string) => void,
  signal?: AbortSignal,
  now = Date.now(),
): Promise<number> {
  const rest: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--from' || a === '--to') {
      const value = args[++i];
      if (value === undefined || flags.has(a)) return (err(USAGE), 2);
      flags.set(a, value);
    } else rest.push(a);
  }
  const [configPath] = rest;
  const from = flags.get('--from');
  const to = flags.get('--to');
  if (!configPath || rest.length !== 1 || !from || !to) return (err(USAGE), 2);
  const window = replayWindow(from, to, now);
  if (typeof window === 'string') return (err(`replay refused: ${window}`), 2);
  const failed = new AbortController();
  const stop = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal;
  const started = await startEvaluator(configPath, env, () => failed.abort());
  if (!started) return 1;
  await replay(started.engine, window.from, window.to, (a) => out(JSON.stringify(a)), stop);
  if (stop.aborted) return (err('replay stopped before the end of the window'), 1);
  return 0;
}

if (import.meta.main) await runMain(main);
