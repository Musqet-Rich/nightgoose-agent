import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { grafanaLokiReader, lokiReader } from './reader.ts';

// A stand-in Grafana: records each request and answers with a vector. The real Loki path is
// tested in apps/agent against Loki in Docker.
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
      data: { resultType: 'vector', result: [{ metric: { ip: '192.0.2.1' }, value: [0, '5'] }] },
    }),
  );

describe('grafanaLokiReader', () => {
  it('queries through the data source proxy with the token', async () => {
    const g = await stub(vector);
    const reader = grafanaLokiReader({
      grafanaUrl: `${g.url}/grafana/`,
      datasourceUid: 'abc_1',
      token: 'tok',
    });
    expect(await reader.query('sum by (ip) (x)', 1_000)).toEqual([{ ip: '192.0.2.1' }]);
    const [req] = g.seen;
    const url = new URL(req?.url ?? '', g.url);
    expect(url.pathname).toBe('/grafana/api/datasources/proxy/uid/abc_1/loki/api/v1/query');
    expect(url.searchParams.get('query')).toBe('sum by (ip) (x)');
    expect(url.searchParams.get('time')).toBe('1000000000');
    expect(req?.method).toBe('GET');
    expect(req?.headers.authorization).toBe('Bearer tok');
  });

  it('never shows the token when it cannot be sent', async () => {
    const g = await stub((_, res) => res.end());
    const pending = grafanaLokiReader({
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
    const reader = grafanaLokiReader({ grafanaUrl: g.url, datasourceUid: 'abc', token: 'tok' });
    await expect(reader.query('q', 0)).rejects.toThrow(/did not answer/);
    expect(g.seen).toHaveLength(1);
  });

  it('reports a refused query with its status', async () => {
    const g = await stub((_, res) => {
      res.statusCode = 400;
      res.end('parse error at line 1');
    });
    const reader = grafanaLokiReader({ grafanaUrl: g.url, datasourceUid: 'abc', token: 'tok' });
    await expect(reader.query('q', 0)).rejects.toThrow(
      'Loki refused the query (HTTP 400): parse error at line 1',
    );
  });

  it.each([
    ['plain http to another host', { grafanaUrl: 'http://grafana.example.com' }, /must use https/],
    ['a URL with a password', { grafanaUrl: 'https://u:p@grafana.example.com' }, /must not carry/],
    ['not a URL', { grafanaUrl: 'grafana' }, /not a URL/],
    ['a UID that could change the path', { datasourceUid: '../admin' }, /datasource_uid/],
    ['an empty token', { token: ' ' }, /token is empty/],
  ])('refuses %s', (_, over, message) => {
    const base = { grafanaUrl: 'https://grafana.example.com', datasourceUid: 'abc', token: 'tok' };
    expect(() => grafanaLokiReader({ ...base, ...over })).toThrow(message);
  });
});

describe('lokiReader', () => {
  it('recovers when a Loki that was down comes back', async () => {
    // Fails to connect once, then a Loki starts on the same port.
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, '127.0.0.1', r));
    const { port } = free.address() as AddressInfo;
    await new Promise<void>((r) => free.close(() => r()));
    const reader = lokiReader({ lokiUrl: `http://127.0.0.1:${port}` });
    await expect(reader.query('q', 0)).rejects.toThrow(/did not answer.*ECONNREFUSED/);
    const server = createServer(vector);
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    close = () => server.close();
    expect(await reader.query('q', 0)).toEqual([{ ip: '192.0.2.1' }]);
  });

  it('refuses a result too large to hold', async () => {
    const l = await stub((_, res) => {
      const chunk = 'x'.repeat(1024 * 1024);
      for (let i = 0; i < 17; i++) res.write(chunk);
      res.end();
    });
    await expect(lokiReader({ lokiUrl: l.url }).query('q', 0)).rejects.toThrow(
      /larger than 16 MiB/,
    );
  });

  it('stops a query when the signal aborts', async () => {
    const l = await stub(() => undefined);
    const stop = new AbortController();
    const pending = lokiReader({ lokiUrl: l.url }).query('q', 0, stop.signal);
    setTimeout(() => stop.abort(), 50);
    await expect(pending).rejects.toThrow(/did not answer/);
  });

  it('sends the tenant header', async () => {
    const l = await stub(vector);
    await lokiReader({ lokiUrl: l.url, tenant: 't1' }).query('q', 0);
    expect(l.seen[0]?.headers['x-scope-orgid']).toBe('t1');
  });

  it('refuses a result that is not a vector', async () => {
    const l = await stub((_, res) =>
      res.end(JSON.stringify({ data: { resultType: 'streams', result: [] } })),
    );
    await expect(lokiReader({ lokiUrl: l.url }).query('q', 0)).rejects.toThrow(/metric query/);
  });
});

describe('evidence lines', () => {
  const streams = (_: IncomingMessage, res: ServerResponse) =>
    res.end(
      JSON.stringify({
        data: {
          resultType: 'streams',
          result: [
            {
              stream: { app: 'api' },
              values: [
                ['3000000', 'c'],
                ['1000000', 'a'],
              ],
            },
            {
              stream: { app: 'web' },
              values: [
                ['2000000', 'b'],
                ['bad', 'x'],
                [1, 'y'],
              ],
            },
          ],
        },
      }),
    );

  it('reads a log query over the window, newest first across streams', async () => {
    const g = await stub(streams);
    const reader = lokiReader({ lokiUrl: g.url, tenant: 't1' });
    expect(await reader.lines('{app=~".+"}', 1_000, 5_000, 2)).toEqual(['c', 'b']);
    const url = new URL(g.seen[0]?.url ?? '', g.url);
    expect(url.pathname).toBe('/loki/api/v1/query_range');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      query: '{app=~".+"}',
      start: '1000000000',
      end: '5000000000',
      limit: '2',
      direction: 'backward',
    });
    expect(g.seen[0]?.headers['x-scope-orgid']).toBe('t1');
  });

  it('refuses a metric query as the evidence query', async () => {
    const g = await stub(vector);
    const reader = lokiReader({ lokiUrl: g.url });
    await expect(reader.lines('sum(x)', 0, 1, 10)).rejects.toThrow(/must be a log query/);
  });
});
