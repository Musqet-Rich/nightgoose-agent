import { loadRules, runRuleTests, type QueryEngine } from '@nightgoose/rule-format';
import { LANGUAGE as LOGQL, lokiTestEngine } from '@nightgoose/source-loki';
import { testLoki } from '@nightgoose/source-loki/testing';
import { prometheusTestEngine } from '@nightgoose/source-prometheus';
import { testPrometheus } from '@nightgoose/source-prometheus/testing';
import { sentryTestEngine } from '@nightgoose/source-sentry';
import { printable } from './printable.ts';

export interface RuleTestReport {
  ok: boolean;
  lines: string[];
}

const show = (keys: Readonly<Record<string, string>>) =>
  Object.entries(keys)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(' ');

// Loads every rule in `dir` and runs its test cases. Fails if any file is bad, any case fails,
// or the folder holds no rules at all, so a wrong path cannot pass silently.
export async function testRules(
  dir: string,
  engines: readonly QueryEngine[],
): Promise<RuleTestReport> {
  const { rules, errors } = await loadRules(dir);
  const lines = errors.map((e) => `FAIL ${e.path}: ${e.message}`);
  let ok = errors.length === 0;
  if (rules.length === 0 && errors.length === 0) {
    return { ok: false, lines: [`FAIL no rule files (*.rule.yaml or *.rule.yml) in ${dir}`] };
  }
  for (const file of rules) {
    const results = await runRuleTests(file, engines);
    const failed = results.filter((r) => !r.passed);
    if (failed.length === 0) {
      lines.push(`pass ${file.path} (${results.length} cases)`);
      continue;
    }
    ok = false;
    for (const r of failed) {
      const why = [
        r.error,
        ...r.missing.map((k) => `did not fire for ${show(k)}`),
        ...r.unexpected.map((k) => `fired unexpectedly for ${show(k)}`),
      ].filter(Boolean);
      lines.push(`FAIL ${file.path}: ${r.name}: ${why.join('; ')}`);
    }
  }
  return { ok, lines };
}

// Usage: node apps/agent/src/test-rules.ts <rules file or folder> [--loki-url <url>]
// LogQL rules run on a throwaway Loki in Docker, or on the Loki given; PromQL rules on a
// throwaway Prometheus in Docker. Each starts only if a rule needs it, and is removed afterwards.
// Sentry rules run on our own evaluator for the Sentry search subset (ADR 0010), with no Docker.
async function main(args: string[]): Promise<number> {
  const at = args.indexOf('--loki-url');
  const givenUrl = at >= 0 ? args[at + 1] : undefined;
  const rest = at >= 0 ? [...args.slice(0, at), ...args.slice(at + 2)] : args;
  const [dir] = rest;
  if (!dir || rest.length !== 1 || (at >= 0 && !givenUrl)) {
    process.stderr.write('usage: test-rules <rules file or folder> [--loki-url <url>]\n');
    return 2;
  }
  const loki = givenUrl ? undefined : testLoki();
  const prometheus = testPrometheus();
  const stop = () => Promise.all([loki?.stop(), prometheus.stop()]);
  // Remove the containers on Ctrl-C or SIGTERM too, even while they are starting, then exit
  // with the usual code for the signal.
  const onSignal = (code: number) => () => {
    void stop().finally(() => process.exit(code));
  };
  const onInt = onSignal(130);
  const onTerm = onSignal(143);
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);
  try {
    let logql: Promise<QueryEngine> | undefined;
    const lazyLoki: QueryEngine = {
      language: LOGQL,
      async run(query, time, input) {
        logql ??= (loki?.start() ?? Promise.resolve(givenUrl ?? '')).then(lokiTestEngine);
        return (await logql).run(query, time, input);
      },
    };
    const report = await testRules(dir, [
      lazyLoki,
      prometheusTestEngine(prometheus),
      sentryTestEngine(),
    ]);
    process.stdout.write(`${report.lines.map(printable).join('\n')}\n`);
    return report.ok ? 0 : 1;
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    await stop();
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2)).catch((e: unknown) => {
    process.stderr.write(`${printable(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  });
}
