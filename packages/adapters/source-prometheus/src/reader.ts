import type { SourceReader } from '@nightgoose/rule-format';
import { type Call, instantQuery, prometheusCall } from './prometheus-api.ts';
import { LANGUAGE } from './test-engine.ts';

const DATASOURCE_UID = /^[A-Za-z0-9_-]{1,40}$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// A token may only travel over HTTPS, or plain HTTP to this machine.
function baseUrl(text: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${what} is not a URL`);
  }
  const local = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !local) {
    throw new Error(`${what} must use https (plain http only to localhost)`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${what} must not carry a user, password, query or fragment`);
  }
  return url;
}

// Reads Prometheus through Grafana's data source proxy with a Grafana service account token.
// Only queries are sent, so a Viewer token is enough; the Agent never writes to the Source.
export function grafanaPrometheusReader(options: {
  grafanaUrl: string;
  datasourceUid: string;
  token: string;
}): SourceReader {
  const grafana = baseUrl(options.grafanaUrl, 'grafana_url');
  if (!DATASOURCE_UID.test(options.datasourceUid)) {
    throw new Error('datasource_uid must be letters, digits, _ or -');
  }
  if (options.token.trim() === '') throw new Error('the Grafana token is empty');
  const path = `${grafana.pathname.replace(/\/+$/, '')}/api/datasources/proxy/uid/${options.datasourceUid}`;
  return readerFor(
    prometheusCall(new URL(path, grafana).toString(), {
      Authorization: `Bearer ${options.token}`,
    }),
  );
}

// Reads a Prometheus directly, such as one on the Agent's own network.
export function prometheusReader(options: { prometheusUrl: string }): SourceReader {
  return readerFor(prometheusCall(baseUrl(options.prometheusUrl, 'prometheus_url').toString()));
}

function readerFor(call: Call): SourceReader {
  return {
    language: LANGUAGE,
    query: (q, at, signal) => instantQuery(call, q, at, signal ? { signal } : {}),
    // Prometheus holds numbers, not log lines, so it has no `lines` and a PromQL rule has no
    // evidence query.
  };
}
