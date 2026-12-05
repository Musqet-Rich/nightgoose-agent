import { summaryDay } from '@nightgoose/core';
import { analyst, analystProvider, CANNOT } from './analyst.ts';
import { controlPlaneCredential } from './config.ts';
import { Cause, Effect, Exit } from 'effect';
import { AgentLog, controlPlaneLink, type Link } from './link.ts';
import { err, runMain, startEvaluator } from './start.ts';

const MINUTE = 60_000;

// Usage: node apps/agent/src/main.ts <config file> [--once]
// Evaluates the Team's Detection Rules every minute and writes each Alert raised as one JSON
// line on stdout. With `control_plane` in the config it also sends each Alert to the Control
// Plane, and exits 1 if the Control Plane turns it away for good. With `analyst` in the config,
// each Alert's explanation follows as a line of its own, {"explanation":{"alertId","text"}}, and
// goes to the Control Plane too. So does the Analyst's answer to each Responder question from
// the Control Plane, after a line of its own, {"answer":{"questionId","text"}}, and its account of
// each day's Alerts for the Daily Summary, {"account":{"day","text"}}, written once the summary
// falls due at 08:00 UTC, and its draft of an Executive Summary an Incident Lead asks for,
// {"draft":{"draftId","text"}}.
// --once runs every rule a single time and exits, with 1 if any query failed; it does not connect.
export async function main(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  out: (line: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  const once = args.includes('--once');
  const rest = args.filter((a) => a !== '--once');
  const [configPath] = rest;
  if (!configPath || rest.length !== 1) {
    err('usage: agent <config file> [--once]');
    return 2;
  }
  const started = await startEvaluator(configPath, env);
  if (!started) return 1;
  const { config, engine, failures } = started;

  // Aborts a tick in progress, on Ctrl-C or when the Control Plane turns the Agent away. The
  // tick still returns the Alerts of the rules that finished, so none raised are lost.
  const stop = new AbortController();
  signal?.addEventListener('abort', () => stop.abort(), { once: true });
  if (signal?.aborted) return 0;

  // The Control Plane link, once connected, for explanations that arrive after their tick.
  let linked: Link | undefined;
  // --once only runs the rules, so it explains nothing.
  const explainer =
    config.analyst && !once
      ? analyst({
          provider: analystProvider(config.analyst, env, stop.signal),
          dailyTokens: config.analyst.dailyTokens,
          done: (explanation) => {
            out(JSON.stringify({ explanation }));
            linked?.sendExplanation(explanation.alertId, explanation.text);
          },
          answered: (answer) => {
            out(JSON.stringify({ answer }));
            linked?.sendAnswer(answer.questionId, answer.text);
          },
          accounted: (account) => {
            out(JSON.stringify({ account }));
            linked?.sendAccount(account.day, account.text);
          },
          drafted: (draft) => {
            out(JSON.stringify({ draft }));
            linked?.sendDraft(draft.draftId, draft.text);
          },
          log: err,
          signal: stop.signal,
        })
      : undefined;

  // One run of every rule. Not interrupted part way: a stop aborts the queries instead, and the
  // Alerts raised by then are still written and sent.
  const tick = (link?: Link) =>
    Effect.uninterruptible(
      Effect.promise(() => engine.tick(Date.now(), stop.signal)).pipe(
        Effect.map((raised) => {
          for (const a of raised) {
            out(JSON.stringify(a));
            link?.sendAlert(a);
            explainer?.explain(a);
          }
        }),
      ),
    );

  // The day whose Daily Summary is due, so its account is asked for once as the next falls due.
  let summaryDue = summaryDay(Date.now());
  const accountDue = () => {
    const day = summaryDay(Date.now());
    if (day === summaryDue) return;
    summaryDue = day;
    explainer?.account(day);
  };

  // Wakes at the start of each minute.
  const loop = Effect.fnUntraced(function* (link?: Link) {
    while (true) {
      yield* tick(link);
      accountDue();
      yield* Effect.sleep(MINUTE - (Date.now() % MINUTE));
    }
  });

  // Ctrl-C interrupts the program, which closes the link; the Control Plane turning the Agent
  // away for good fails it.
  const controlPlane = once ? undefined : config.controlPlane;
  const program = controlPlane
    ? Effect.gen(function* () {
        const link = yield* controlPlaneLink({
          url: controlPlane.url,
          credential: controlPlaneCredential(controlPlane, env),
          // Without an Analyst a question still gets an answer, so nobody waits on it.
          onQuestion: (q) => (explainer ? explainer.ask(q) : linked?.sendAnswer(q.id, CANNOT.off)),
          onSummarise: (r) =>
            explainer ? explainer.draft(r) : linked?.sendDraft(r.id, CANNOT.off),
        });
        linked = link;
        // However the link ends, a stop for good or a crash, the tick in progress is cut short.
        const ended = link.ended.pipe(Effect.ensuring(Effect.sync(() => stop.abort())));
        return yield* Effect.raceFirst(loop(link), ended);
      }).pipe(Effect.scoped, Effect.provideService(AgentLog, err))
    : once
      ? tick()
      : loop();
  const exit = await Effect.runPromiseExit(program, { signal });
  // A failed query under --once must not read as "no Alerts", even when stopped part way.
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
    return once && failures() > 0 ? 1 : 0;
  }
  if (Exit.findErrorOption(exit)._tag === 'Some') return 1;
  throw Cause.squash(exit.cause);
}

if (import.meta.main) await runMain(main);
