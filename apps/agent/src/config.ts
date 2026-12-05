import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { TeamId } from '@nightgoose/core';
import type { SourceReader } from '@nightgoose/rule-format';
import { teamId } from '@nightgoose/core';
import { parseStrictYaml } from '@nightgoose/rule-format';
import { grafanaLokiReader, lokiReader } from '@nightgoose/source-loki';
import { grafanaPrometheusReader, prometheusReader } from '@nightgoose/source-prometheus';
import { sentryReader } from '@nightgoose/source-sentry';

// The Agent's config file, kept by the Team beside the Agent. It holds no secrets: a token is
// named by the environment variable that holds it.
export interface AgentConfig {
  teamId: TeamId;
  // A rule file or a folder of them, resolved against the config file's folder.
  rules: string;
  sources: ReadonlyMap<string, SourceConfig>;
  // Where to send Alerts. Without it the Agent writes them to stdout.
  controlPlane?: ControlPlaneConfig;
  // The Analyst, on the Team's own LLM key. Without it Alerts are not explained.
  analyst?: AnalystConfig;
}

export interface AnalystConfig {
  adapter: 'llm-anthropic';
  model: string;
  // The environment variable holding the Team's LLM API key.
  apiKeyEnv: string;
  // The most LLM tokens the Analyst may use in a UTC day.
  dailyTokens: number;
}

export const DEFAULT_ANALYST_MODEL = 'claude-opus-5-5';
export const DEFAULT_DAILY_TOKENS = 2_000_000;
const MODEL = /^[a-z0-9][a-z0-9.:-]{0,99}$/;

function analystConfig(value: unknown): AnalystConfig {
  const where = 'analyst: ';
  if (!isObj(value)) throw new Error(`${where}must be a mapping`);
  only(value, ['adapter', 'model', 'api_key_env', 'daily_tokens'], where);
  if (value.adapter !== 'llm-anthropic') throw new Error(`${where}adapter must be llm-anthropic`);
  const model = value.model === undefined ? DEFAULT_ANALYST_MODEL : str(value, 'model', where);
  if (!MODEL.test(model))
    throw new Error(`${where}model must be a model ID, such as ${DEFAULT_ANALYST_MODEL}`);
  const apiKeyEnv = str(value, 'api_key_env', where);
  if (!ENV.test(apiKeyEnv)) {
    throw new Error(
      `${where}api_key_env must name an environment variable, such as ANTHROPIC_API_KEY`,
    );
  }
  const daily = value.daily_tokens ?? DEFAULT_DAILY_TOKENS;
  if (typeof daily !== 'number' || !Number.isSafeInteger(daily) || daily < 1) {
    throw new Error(`${where}daily_tokens must be a whole number above 0`);
  }
  return { adapter: 'llm-anthropic', model, apiKeyEnv, dailyTokens: daily };
}

export interface ControlPlaneConfig {
  // The Control Plane's WebSocket base URL, such as wss://nightgoose.example.com.
  url: string;
  // The environment variable holding the Agent credential.
  tokenEnv: string;
}

// A Source read through Grafana, with a token named by its environment variable.
export interface GrafanaSourceConfig {
  adapter: 'source-loki' | 'source-prometheus';
  grafanaUrl: string;
  datasourceUid: string;
  tokenEnv: string;
}

export type SourceConfig =
  | GrafanaSourceConfig
  | { adapter: 'source-loki'; lokiUrl: string; tenant?: string }
  // Prometheus read directly takes no credential, so one behind a token is read through Grafana.
  | { adapter: 'source-prometheus'; prometheusUrl: string }
  | { adapter: 'source-sentry'; sentryUrl: string; organization: string; tokenEnv: string };

const ADAPTERS = ['source-loki', 'source-prometheus', 'source-sentry'] as const;

const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const ENV = /^[A-Z][A-Z0-9_]{0,99}$/;
const MAX_CONFIG_BYTES = 64 * 1024;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function only(o: Obj, allowed: readonly string[], where: string) {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new Error(`${where}unknown field ${extra.sort().join(', ')}`);
}

function str(o: Obj, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`${where}${key} must be text`);
  return v;
}

function sourceConfig(value: unknown, where: string): SourceConfig {
  if (!isObj(value)) throw new Error(`${where}a source must be a mapping`);
  const adapter = ADAPTERS.find((a) => a === value.adapter);
  if (!adapter) throw new Error(`${where}adapter must be one of ${ADAPTERS.join(', ')}`);
  const env = (example: string) => {
    const tokenEnv = str(value, 'token_env', where);
    if (!ENV.test(tokenEnv)) {
      throw new Error(`${where}token_env must name an environment variable, such as ${example}`);
    }
    return tokenEnv;
  };
  if (adapter === 'source-sentry') {
    only(value, ['adapter', 'sentry_url', 'organization', 'token_env'], where);
    return {
      adapter,
      sentryUrl: str(value, 'sentry_url', where),
      organization: str(value, 'organization', where),
      tokenEnv: env('SENTRY_TOKEN'),
    };
  }
  if (adapter === 'source-prometheus' && 'prometheus_url' in value) {
    only(value, ['adapter', 'prometheus_url'], where);
    return { adapter, prometheusUrl: str(value, 'prometheus_url', where) };
  }
  if (adapter === 'source-loki' && 'loki_url' in value) {
    only(value, ['adapter', 'loki_url', 'tenant'], where);
    const tenant = value.tenant === undefined ? undefined : str(value, 'tenant', where);
    return {
      adapter: 'source-loki',
      lokiUrl: str(value, 'loki_url', where),
      ...(tenant === undefined ? {} : { tenant }),
    };
  }
  only(value, ['adapter', 'grafana_url', 'datasource_uid', 'token_env'], where);
  const tokenEnv = env('GRAFANA_TOKEN');
  return {
    adapter,
    grafanaUrl: str(value, 'grafana_url', where),
    datasourceUid: str(value, 'datasource_uid', where),
    tokenEnv,
  };
}

// ngk_<agent id>_<secret>, as the Control Plane issues it.
const AGENT_CREDENTIAL = /^ngk_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// The credential may only travel over TLS, or plain ws to this machine.
function controlPlaneConfig(value: unknown): ControlPlaneConfig {
  const where = 'control_plane: ';
  if (!isObj(value)) throw new Error(`${where}must be a mapping`);
  only(value, ['url', 'token_env'], where);
  const text = str(value, 'url', where);
  const url = URL.parse(text);
  if (!url) throw new Error(`${where}url is not a URL`);
  const local = url.protocol === 'ws:' && LOOPBACK.has(url.hostname);
  if (url.protocol !== 'wss:' && !local) {
    throw new Error(`${where}url must use wss (plain ws only to localhost)`);
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error(`${where}url must be the Control Plane's address alone, with no path`);
  }
  const tokenEnv = str(value, 'token_env', where);
  if (!ENV.test(tokenEnv)) {
    throw new Error(
      `${where}token_env must name an environment variable, such as NIGHTGOOSE_CREDENTIAL`,
    );
  }
  return { url: url.origin, tokenEnv };
}

export function parseAgentConfig(text: string, configPath: string): AgentConfig {
  if (new TextEncoder().encode(text).length > MAX_CONFIG_BYTES) {
    throw new Error(`config is larger than ${MAX_CONFIG_BYTES / 1024} KiB`);
  }
  const root = parseStrictYaml(text, 'config');
  if (!isObj(root)) throw new Error('config must be a mapping');
  only(root, ['team', 'rules', 'sources', 'control_plane', 'analyst'], '');
  if (!isObj(root.sources) || Object.keys(root.sources).length === 0) {
    throw new Error('sources must name at least one Source');
  }
  const sources = new Map<string, SourceConfig>();
  for (const [name, value] of Object.entries(root.sources)) {
    if (!NAME.test(name))
      throw new Error('a Source name must be lower-case words joined by hyphens');
    sources.set(name, sourceConfig(value, `sources.${name}: `));
  }
  return {
    teamId: teamId(str(root, 'team', '')),
    rules: resolve(dirname(configPath), str(root, 'rules', '')),
    sources,
    ...(root.control_plane === undefined
      ? {}
      : { controlPlane: controlPlaneConfig(root.control_plane) }),
    ...(root.analyst === undefined ? {} : { analyst: analystConfig(root.analyst) }),
  };
}

// The Agent credential, from the variable the config names. A missing one is named, never shown.
export function controlPlaneCredential(
  config: ControlPlaneConfig,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const credential = env[config.tokenEnv]?.trim();
  if (!credential) {
    throw new Error(`control_plane: the environment variable ${config.tokenEnv} is not set`);
  }
  if (!AGENT_CREDENTIAL.test(credential)) {
    throw new Error(
      `control_plane: the environment variable ${config.tokenEnv} does not hold an Agent credential`,
    );
  }
  return credential;
}

export async function readAgentConfig(path: string): Promise<AgentConfig> {
  return parseAgentConfig(await readFile(path, 'utf8'), path);
}

// Builds a reader per Source. A missing token is named by its variable, never shown.
export function sourceReaders(
  config: AgentConfig,
  env: Readonly<Record<string, string | undefined>>,
): Map<string, SourceReader> {
  const readers = new Map<string, SourceReader>();
  for (const [name, s] of config.sources) {
    const where = `sources.${name}: `;
    try {
      if ('lokiUrl' in s) {
        readers.set(name, lokiReader(s));
        continue;
      }
      if ('prometheusUrl' in s) {
        readers.set(name, prometheusReader(s));
        continue;
      }
      const token = env[s.tokenEnv];
      if (!token) throw new Error(`the environment variable ${s.tokenEnv} is not set`);
      if (s.adapter === 'source-sentry') {
        readers.set(name, sentryReader({ ...s, token }));
        continue;
      }
      const grafana = s.adapter === 'source-loki' ? grafanaLokiReader : grafanaPrometheusReader;
      readers.set(name, grafana({ ...s, token }));
    } catch (e) {
      throw new Error(`${where}${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }
  return readers;
}
