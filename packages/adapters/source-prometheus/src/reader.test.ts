import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { grafanaPrometheusReader, prometheusReader } from './reader.ts';

// A stand-in Prometheus or Grafana: records each request and answers with a vector. The real
// Prometheus is tested in ./test-engine.test.ts.
let close: (() => void) | undefined;
afterEach(() => close?.());

async function stub(answer: (req: IncomingMessage, res: ServerResponse) => void) {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    seen.push(req);
    answer(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  close = () => server.close();
  return { url: `http://localhost:${(server.address() as AddressInfo).port}`, seen };
}

const vector = (_: IncomingMessage, res: ServerResponse) =>
  res.end(
    JSON.stringify({
      status: 'success',
      data: { resultType: 'vector', result: [{ metric: { instance: 'web-1' }, value: [0, '5'] }] },
    }),
  );

describe('grafanaPrometheusReader', () => {
  it('queries through the data source proxy with the token', async () => {
    const g = await stub(vector);
    const reader = grafanaPrometheusReader({
      grafanaUrl: `${g.url}/grafana/`,
      datasourceUid: 'abc_1',
      token: 'tok',
    });
    expect(reader.language).toBe('promql');
    expect(await reader.query('up == 0', 1_500)).toEqual([{ instance: 'web-1' }]);
    const [req] = g.seen;
    const url = new URL(req?.url ?? '', g.url);
    expect(url.pathname).toBe('/grafana/api/datasources/proxy/uid/abc_1/api/v1/query');
    expect(Object.fromEntries(url.searchParams)).toEqual({ query: 'up == 0', time: '1.500' });
    expect(req?.method).toBe('GET');
    expect(req?.headers.authorization).toBe('Bearer tok');
  });

  it('never shows the token when it cannot be sent', async () => {
    const g = await stub((_, res) => res.end());
    const pending = grafanaPrometheusReader({
      grafanaUrl: g.url,
      datasourceUid: 'abc',
      token: 'secret\nvalue',
    }).query('q', 0);
    await expect(pending).rejects.toThrow(/did not answer/);
    await expect(pending).rejects.not.toThrow(/secret/);
  });

  it('does not follow a redirect with the token', async () => {
    const g = await stub((_, res) => {
      res.statusCode = 302;
      res.setHeader('Location', 'http://127.0.0.1:9/steal');
      res.end();
    });
    const reader = grafanaPrometheusReader({ grafanaUrl: g.url, datasourceUid: 'abc', token: 't' });
    await expect(reader.query('q', 0)).rejects.toThrow(/did not answer/);
    expect(g.seen).toHaveLength(1);
  });

  it.each([
    ['plain http to another host', { grafanaUrl: 'http://grafana.example.com' }, /must use https/],
    ['a URL with a password', { grafanaUrl: 'https://u:p@grafana.example.com' }, /must not carry/],
    ['not a URL', { grafanaUrl: 'grafana' }, /not a URL/],
    ['a UID that could change the path', { datasourceUid: '../admin' }, /datasource_uid/],
    ['an empty token', { token: ' ' }, /token is empty/],
  ])('refuses %s', (_, over, message) => {
    const base = { grafanaUrl: 'https://grafana.example.com', datasourceUid: 'abc', token: 'tok' };
    expect(() => grafanaPrometheusReader({ ...base, ...over })).toThrow(message);
  });
});

describe('prometheusReader', () => {
  it('reports a refused query with its status', async () => {
    const p = await stub((_, res) => {
      res.statusCode = 400;
      res.end('{"status":"error","error":"parse error"}');
    });
    await expect(prometheusReader({ prometheusUrl: p.url }).query('q', 0)).rejects.toThrow(
      'Prometheus refused the query (HTTP 400): {"status":"error","error":"parse error"}',
    );
  });

  it.each([
    ['a scalar', { resultType: 'scalar', result: [0, '1'] }],
    ['a range vector', { resultType: 'matrix', result: [] }],
  ])('refuses a result that is %s', async (_, data) => {
    const p = await stub((__, res) => res.end(JSON.stringify({ status: 'success', data })));
    await expect(prometheusReader({ prometheusUrl: p.url }).query('q', 0)).rejects.toThrow(
      /instant vector/,
    );
  });

  it('refuses a result too large to hold', async () => {
    const p = await stub((_, res) => {
      const chunk = 'x'.repeat(1024 * 1024);
      for (let i = 0; i < 17; i++) res.write(chunk);
      res.end();
    });
    await expect(prometheusReader({ prometheusUrl: p.url }).query('q', 0)).rejects.toThrow(
      /larger than 16 MiB/,
    );
  });

  it('stops a query when the signal aborts', async () => {
    const p = await stub(() => undefined);
    const stop = new AbortController();
    const pending = prometheusReader({ prometheusUrl: p.url }).query('q', 0, stop.signal);
    setTimeout(() => stop.abort(), 50);
    await expect(pending).rejects.toThrow(/did not answer/);
  });

  it('has no evidence lines', () => {
    expect(prometheusReader({ prometheusUrl: 'http://127.0.0.1:9' }).lines).toBeUndefined();
  });

  it('refuses plain http to another host', () => {
    expect(() => prometheusReader({ prometheusUrl: 'http://prometheus.example.com' })).toThrow(
      /prometheus_url must use https/,
    );
  });
});
