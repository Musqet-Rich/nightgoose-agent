import { loadRules } from '@nightgoose/rule-format';
import { type AgentConfig, readAgentConfig, sourceReaders } from './config.ts';
import { type Evaluator, evaluator } from './evaluate.ts';
import { printable } from './printable.ts';

export const err = (line: string) => process.stderr.write(`${printable(line)}\n`);

// Reads the config and rules and builds the evaluator, or reports why it cannot.
// `failures()` counts the queries that failed so far.
export async function startEvaluator(
  configPath: string,
  env: Readonly<Record<string, string | undefined>>,
  onFailure?: () => void,
): Promise<{ config: AgentConfig; engine: Evaluator; failures: () => number } | undefined> {
  const config = await readAgentConfig(configPath);
  const { rules, errors } = await loadRules(config.rules);
  // A bad rule file is reported and the rest still run, so one mistake does not stop
  // detection; `test-rules` in the Team's CI catches it before it ships.
  for (const e of errors) err(`rule skipped: ${e.path}: ${e.message}`);
  if (rules.length === 0) {
    err(`no rules to run in ${config.rules}`);
    return undefined;
  }
  let failures = 0;
  const engine = evaluator({
    teamId: config.teamId,
    rules,
    readers: sourceReaders(config, env),
    onError: (path, message) => {
      failures++;
      err(`rule ${path}: ${message}`);
      onFailure?.();
    },
    onWarning: (path, message) => err(`rule ${path}: ${message}`),
  });
  err(`running ${rules.length} rules`);
  return { config, engine, failures: () => failures };
}

// Runs a command's `main` as the process entry point: Ctrl-C and SIGTERM stop it cleanly.
export async function runMain(
  main: (
    args: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    out: (line: string) => void,
    signal?: AbortSignal,
  ) => Promise<number>,
) {
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  process.exitCode = await main(
    process.argv.slice(2),
    process.env,
    (line) => process.stdout.write(`${line}\n`),
    stop.signal,
  ).catch((e: unknown) => {
    err(e instanceof Error ? e.message : String(e));
    return 1;
  });
  // A connection still closing must not keep a stopped Agent alive.
  setTimeout(() => process.exit(), 2_000).unref();
}
