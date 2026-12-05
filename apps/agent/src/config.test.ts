import { describe, expect, it } from 'vite-plus/test';
import { controlPlaneCredential, parseAgentConfig, sourceReaders } from './config.ts';

const GRAFANA = `
team: team-a
rules: rules
sources:
  app-logs:
    adapter: source-loki
    grafana_url: https://grafana.example.com
    datasource_uid: P8E80F9AEF21F6940
    token_env: GRAFANA_TOKEN
`;
const SENTRY = `team: t\nrules: r\nsources:\n  errors: { adapter: source-sentry, sentry_url: 'https://sentry.example.com', organization: acme, token_env: SENTRY_TOKEN }\n`;
const parse = (text: string) => parseAgentConfig(text, '/etc/nightgoose/agent.yaml');

describe('parseAgentConfig', () => {
  it('reads a Grafana-backed Source and resolves rules beside the config', () => {
    const c = parse(GRAFANA);
    expect(c.teamId).toBe('team-a');
    expect(c.rules).toBe('/etc/nightgoose/rules');
    expect(c.sources.get('app-logs')).toEqual({
      adapter: 'source-loki',
      grafanaUrl: 'https://grafana.example.com',
      datasourceUid: 'P8E80F9AEF21F6940',
      tokenEnv: 'GRAFANA_TOKEN',
    });
  });

  it('reads a direct Loki Source with a tenant', () => {
    const c = parse(
      `team: t\nrules: /r\nsources:\n  logs: { adapter: source-loki, loki_url: 'http://localhost:3100', tenant: t1 }\n`,
    );
    expect(c.rules).toBe('/r');
    expect(c.sources.get('logs')).toEqual({
      adapter: 'source-loki',
      lokiUrl: 'http://localhost:3100',
      tenant: 't1',
    });
  });

  it('reads a Prometheus Source, directly or through Grafana', () => {
    const c = parse(
      `${GRAFANA}  metrics: { adapter: source-prometheus, prometheus_url: 'http://localhost:9090' }\n` +
        `  grafana-metrics:\n    adapter: source-prometheus\n    grafana_url: https://grafana.example.com\n    datasource_uid: prom-1\n    token_env: GRAFANA_TOKEN\n`,
    );
    expect(c.sources.get('metrics')).toEqual({
      adapter: 'source-prometheus',
      prometheusUrl: 'http://localhost:9090',
    });
    expect(c.sources.get('grafana-metrics')).toEqual({
      adapter: 'source-prometheus',
      grafanaUrl: 'https://grafana.example.com',
      datasourceUid: 'prom-1',
      tokenEnv: 'GRAFANA_TOKEN',
    });
  });

  it('reads a Sentry Source', () => {
    expect(parse(SENTRY).sources.get('errors')).toEqual({
      adapter: 'source-sentry',
      sentryUrl: 'https://sentry.example.com',
      organization: 'acme',
      tokenEnv: 'SENTRY_TOKEN',
    });
  });

  it.each([
    [
      'a Sentry token value in the file',
      SENTRY.replace('token_env: SENTRY_TOKEN', 'token: x'),
      /unknown field token/,
    ],
    [
      'a Sentry Source with no organization',
      SENTRY.replace(' organization: acme,', ''),
      /organization must be text/,
    ],
    [
      'a Sentry token_env that is not a variable name',
      SENTRY.replace('SENTRY_TOKEN', 'sntrys_x'),
      /such as SENTRY_TOKEN/,
    ],
    ['an unknown top-level field', `${GRAFANA}extra: 1\n`, /unknown field extra/],
    [
      'a token value in the file',
      GRAFANA.replace('token_env: GRAFANA_TOKEN', 'token: glsa_x'),
      /unknown field token/,
    ],
    [
      'a token_env that is not a variable name',
      GRAFANA.replace('GRAFANA_TOKEN', 'glsa_abc'),
      /token_env must name/,
    ],
    [
      'another adapter',
      GRAFANA.replace('adapter: source-loki', 'adapter: source-x'),
      /adapter must be one of source-loki, source-prometheus, source-sentry/,
    ],
    [
      'a token for a direct Prometheus',
      `team: t\nrules: r\nsources:\n  m: { adapter: source-prometheus, prometheus_url: 'http://localhost:9090', token_env: T }\n`,
      /unknown field token_env/,
    ],
    [
      'a Loki address for Prometheus',
      `team: t\nrules: r\nsources:\n  m: { adapter: source-prometheus, loki_url: 'http://localhost:3100' }\n`,
      /unknown field loki_url/,
    ],
    [
      'a Prometheus address for Loki',
      `team: t\nrules: r\nsources:\n  m: { adapter: source-loki, prometheus_url: 'http://localhost:9090' }\n`,
      /unknown field prometheus_url/,
    ],
    ['no sources', 'team: t\nrules: r\nsources: {}\n', /at least one Source/],
    ['a bad Source name', GRAFANA.replace('app-logs:', 'App Logs:'), /Source name/],
    ['no team', GRAFANA.replace('team: team-a\n', ''), /team must be text/],
    ['a YAML alias', 'team: &t a\nrules: *t\nsources: {}\n', /aliases/],
  ])('refuses %s', (_, text, message) => {
    expect(() => parse(text)).toThrow(message);
  });
});

describe('sourceReaders', () => {
  it('names a missing token variable without a value', () => {
    expect(() => sourceReaders(parse(GRAFANA), {})).toThrow(
      'sources.app-logs: the environment variable GRAFANA_TOKEN is not set',
    );
  });

  it('builds a reader when the token is set', () => {
    const readers = sourceReaders(parse(GRAFANA), { GRAFANA_TOKEN: 'secret' });
    expect(readers.get('app-logs')?.language).toBe('logql');
  });

  it('builds a PromQL reader for each Prometheus Source', () => {
    const c = parse(
      `${GRAFANA}  metrics: { adapter: source-prometheus, prometheus_url: 'http://localhost:9090' }\n` +
        `  grafana-metrics:\n    adapter: source-prometheus\n    grafana_url: https://grafana.example.com\n    datasource_uid: prom-1\n    token_env: PROM_TOKEN\n`,
    );
    expect(() => sourceReaders(c, { GRAFANA_TOKEN: 'secret' })).toThrow(
      'sources.grafana-metrics: the environment variable PROM_TOKEN is not set',
    );
    const readers = sourceReaders(c, { GRAFANA_TOKEN: 'secret', PROM_TOKEN: 'secret' });
    expect([...readers].map(([name, r]) => [name, r.language, r.lines === undefined])).toEqual([
      ['app-logs', 'logql', false],
      ['metrics', 'promql', true],
      ['grafana-metrics', 'promql', true],
    ]);
  });

  it('builds a Sentry reader, naming a missing token variable without a value', () => {
    expect(() => sourceReaders(parse(SENTRY), {})).toThrow(
      'sources.errors: the environment variable SENTRY_TOKEN is not set',
    );
    const reader = sourceReaders(parse(SENTRY), { SENTRY_TOKEN: 'secret' }).get('errors');
    expect([reader?.language, reader?.lines !== undefined, reader?.validate !== undefined]).toEqual(
      ['sentry', true, true],
    );
    expect(() =>
      sourceReaders(parse(SENTRY.replace('organization: acme', 'organization: ../x')), {
        SENTRY_TOKEN: 'secret',
      }),
    ).toThrow(/sources\.errors: organization must be/);
  });

  it('refuses a plain http Prometheus that is not this machine', () => {
    const text = `team: t\nrules: r\nsources:\n  m: { adapter: source-prometheus, prometheus_url: 'http://prometheus.example.com' }\n`;
    expect(() => sourceReaders(parse(text), {})).toThrow(/sources\.m: .*https/);
  });

  it('refuses a plain http Grafana that is not this machine', () => {
    const text = GRAFANA.replace('https://grafana.example.com', 'http://grafana.example.com');
    expect(() => sourceReaders(parse(text), { GRAFANA_TOKEN: 'secret' })).toThrow(/must use https/);
  });
});

describe('control_plane', () => {
  const withCp = (block: string) => parse(`${GRAFANA}control_plane: ${block}\n`);

  it('is optional', () => {
    expect(parse(GRAFANA).controlPlane).toBeUndefined();
  });

  it.each([
    ['wss://nightgoose.example.com', 'wss://nightgoose.example.com'],
    ['wss://nightgoose.example.com/', 'wss://nightgoose.example.com'],
    ['ws://localhost:8080', 'ws://localhost:8080'],
    ['ws://127.0.0.1:8080', 'ws://127.0.0.1:8080'],
  ])('reads %s', (url, origin) => {
    expect(withCp(`{ url: '${url}', token_env: NIGHTGOOSE_CREDENTIAL }`).controlPlane).toEqual({
      url: origin,
      tokenEnv: 'NIGHTGOOSE_CREDENTIAL',
    });
  });

  it.each([
    [
      'plain ws to another machine',
      `{ url: 'ws://nightgoose.example.com', token_env: X }`,
      /must use wss/,
    ],
    ['https', `{ url: 'https://nightgoose.example.com', token_env: X }`, /must use wss/],
    ['a path', `{ url: 'wss://nightgoose.example.com/agent', token_env: X }`, /no path/],
    ['a password', `{ url: 'wss://a:b@nightgoose.example.com', token_env: X }`, /no path/],
    ['a query', `{ url: 'wss://nightgoose.example.com?x=1', token_env: X }`, /no path/],
    ['not a URL', `{ url: 'nope', token_env: X }`, /not a URL/],
    [
      'a credential in the file',
      `{ url: 'wss://n.example.com', token: ngk_x }`,
      /unknown field token/,
    ],
    [
      'a token_env that is not a variable name',
      `{ url: 'wss://n.example.com', token_env: ngk_x }`,
      /token_env must name/,
    ],
    ['no token_env', `{ url: 'wss://n.example.com' }`, /token_env must be text/],
  ])('refuses %s', (_, block, message) => {
    expect(() => withCp(block)).toThrow(message);
  });

  it('names a missing credential variable without a value', () => {
    const cp = { url: 'wss://n.example.com', tokenEnv: 'NIGHTGOOSE_CREDENTIAL' };
    expect(() => controlPlaneCredential(cp, {})).toThrow(
      'control_plane: the environment variable NIGHTGOOSE_CREDENTIAL is not set',
    );
    const good = `ngk_${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}_${'A'.repeat(43)}`;
    expect(controlPlaneCredential(cp, { NIGHTGOOSE_CREDENTIAL: `${good}\n` })).toBe(good);
  });

  it.each([
    ['a line break inside', 'ngk_SECRETPART1\nSECRETPART2'],
    ['only spaces', '   '],
    ['something else', 'glsa_SECRETPART'],
  ])('refuses a credential with %s, without showing it', (_, value) => {
    const cp = { url: 'wss://n.example.com', tokenEnv: 'NIGHTGOOSE_CREDENTIAL' };
    let message = '';
    try {
      controlPlaneCredential(cp, { NIGHTGOOSE_CREDENTIAL: value });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^control_plane: the environment variable NIGHTGOOSE_CREDENTIAL /);
    expect(message).not.toContain('SECRET');
  });
});

describe('analyst', () => {
  const withAnalyst = (block: string) => parse(`${GRAFANA}analyst: ${block}\n`);

  it('is off unless configured', () => {
    expect(parse(GRAFANA).analyst).toBeUndefined();
  });

  it('reads the adapter, the key variable and defaults', () => {
    expect(
      withAnalyst('{ adapter: llm-anthropic, api_key_env: ANTHROPIC_API_KEY }').analyst,
    ).toEqual({
      adapter: 'llm-anthropic',
      model: 'claude-opus-5-5',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      dailyTokens: 2_000_000,
    });
    expect(
      withAnalyst(
        '{ adapter: llm-anthropic, api_key_env: LLM_KEY, model: claude-haiku-5-5, daily_tokens: 50000 }',
      ).analyst,
    ).toMatchObject({ model: 'claude-haiku-5-5', dailyTokens: 50_000 });
  });

  it.each([
    ['another adapter', '{ adapter: llm-other, api_key_env: K }', /adapter must be llm-anthropic/],
    [
      'a key in the file',
      '{ adapter: llm-anthropic, api_key_env: sk-ant-123 }',
      /api_key_env must name/,
    ],
    [
      'an unknown field',
      '{ adapter: llm-anthropic, api_key_env: K, api_key: x }',
      /unknown field api_key/,
    ],
    ['no budget', '{ adapter: llm-anthropic, api_key_env: K, daily_tokens: 0 }', /daily_tokens/],
    [
      'a budget that is not a number',
      "{ adapter: llm-anthropic, api_key_env: K, daily_tokens: '9' }",
      /daily_tokens/,
    ],
    [
      'a strange model',
      "{ adapter: llm-anthropic, api_key_env: K, model: 'a b' }",
      /model must be/,
    ],
  ])('refuses %s', (_, block, message) => {
    expect(() => withAnalyst(block)).toThrow(message);
  });

  it('never repeats a value it refuses', () => {
    expect(() => withAnalyst('{ adapter: llm-anthropic, api_key_env: sk-ant-hunter2 }')).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('hunter2') }),
    );
  });
});
