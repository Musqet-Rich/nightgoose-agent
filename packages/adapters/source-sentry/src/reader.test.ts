import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseRuleFile } from '@nightgoose/rule-format';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { sentryReader } from './reader.ts';

// A stand-in Sentry: records each request and answers from a script. The answers follow the
// shape of Sentry's events API, with synthetic values.
let close: (() => void) | undefined;
afterEach(() => close?.());

async function stub(answer: (url: URL, res: ServerResponse) => void) {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    seen.push(req);
    answer(new URL(req.url ?? '', 'http://x'), res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  close = () => server.close();
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    reader: sentryReader({ sentryUrl: url, organization: 'acme', token: 'tok' }),
  };
}

const json = (res: ServerResponse, data: unknown, link?: string) => {
  if (link) res.setHeader('Link', link);
  res.end(JSON.stringify({ data, meta: {} }));
};
const link = (cursor: string, more: boolean) =>
  `<https://sentry.example.com/x>; rel="previous"; results="false"; cursor="0:0:1", ` +
  `<https://evil.example.com/x>; rel="next"; results="${more}"; cursor="${cursor}"`;
const AT = Date.UTC(2026, 10, 14, 10, 5);
const QUERY =
  'level:error tags[route]:/sign-in count():>=5 | by user.ip as ip, tags[route] as route | over 10m';

describe('sentryReader query', () => {
  it('searches the errors of every project over the window, grouped, with the token', async () => {
    const s = await stub((_, res) =>
      json(res, [
        { 'user.ip': '192.0.2.1', 'tags[route]': '/sign-in', 'count()': 7 },
        { 'user.ip': null, 'tags[route]': '/sign-in', 'count()': 5 },
      ]),
    );
    expect(s.reader.language).toBe('sentry');
    // Sentry reads times to the whole second, so a time part-way through one is rounded down.
    expect(await s.reader.query(QUERY, AT + 999)).toEqual([
      { ip: '192.0.2.1', route: '/sign-in' },
      { ip: '', route: '/sign-in' },
    ]);
    const [req] = s.seen;
    const url = new URL(req?.url ?? '', s.url);
    expect(url.pathname).toBe('/api/0/organizations/acme/events/');
    expect([...url.searchParams]).toEqual([
      ['dataset', 'errors'],
      ['project', '-1'],
      ['query', 'level:"error" tags[route]:"/sign-in" count():>=5'],
      ['field', 'user.ip'],
      ['field', 'tags[route]'],
      ['field', 'count()'],
      ['start', '2026-11-14T09:55:00.000Z'],
      ['end', '2026-11-14T10:05:00.000Z'],
      ['sort', '-count()'],
      ['sort', 'user.ip'],
      ['sort', 'tags[route]'],
      ['per_page', '100'],
    ]);
    expect(req?.method).toBe('GET');
    expect(req?.headers.authorization).toBe('Bearer tok');
  });

  it('follows the next cursor on the same host, and stops past 1,000 groups', async () => {
    const row = { 'user.ip': '192.0.2.1', 'tags[route]': '/', 'count()': 9 };
    const s = await stub((url, res) => {
      const page = Number(url.searchParams.get('cursor')?.split(':')[1] ?? 0) / 100;
      json(
        res,
        Array.from({ length: 100 }, () => row),
        link(`0:${(page + 1) * 100}:0`, true),
      );
    });
    expect(await s.reader.query(QUERY, AT)).toHaveLength(1_100);
    expect(s.seen.map((r) => new URL(r.url ?? '', s.url).searchParams.get('cursor'))).toEqual([
      null,
      ...Array.from({ length: 10 }, (_, i) => `0:${(i + 1) * 100}:0`),
    ]);
    expect(s.seen.every((r) => r.headers.host === new URL(s.url).host)).toBe(true);
  });

  it('stops when Sentry says there are no more results', async () => {
    const s = await stub((_, res) =>
      json(res, [{ 'user.ip': '192.0.2.1', 'tags[route]': '/' }], link('0:100:0', false)),
    );
    expect(await s.reader.query(QUERY, AT)).toHaveLength(1);
    expect(s.seen).toHaveLength(1);
  });

  it.each([
    ['an empty page', () => link('0:100:0', true), 0],
    ['a repeated cursor', () => link('0:100:0', true), 1],
    ['a malformed cursor', () => link('0:1 00', true), 1],
  ])('stops paging at %s', async (_, next, n) => {
    const s = await stub((__, res) =>
      json(
        res,
        Array.from({ length: n }, () => ({ 'user.ip': '192.0.2.1' })),
        next(),
      ),
    );
    await s.reader.query(QUERY, AT);
    expect(s.seen).toHaveLength(n === 1 && next().includes('0:100:0') ? 2 : 1);
  });

  it('stops paging after the pages enough rows need, even if short pages keep coming', async () => {
    let n = 0;
    const s = await stub((_, res) =>
      json(res, [{ 'user.ip': '192.0.2.1' }], link(`0:${++n}:0`, true)),
    );
    expect(await s.reader.query(QUERY, AT)).toHaveLength(12);
    expect(s.seen).toHaveLength(12);
  });

  it('refuses a query outside the subset before asking Sentry', async () => {
    const s = await stub((_, res) => json(res, []));
    await expect(
      s.reader.query('level:error OR level:fatal | by level | over 10m', AT),
    ).rejects.toThrow(/OR and AND are not supported/);
    expect(s.seen).toHaveLength(0);
  });

  it('reports a refused search with its status', async () => {
    const s = await stub((_, res) => {
      res.statusCode = 400;
      res.end('{"detail":"Invalid query"}');
    });
    await expect(s.reader.query(QUERY, AT)).rejects.toThrow(
      'Sentry refused the search (HTTP 400): {"detail":"Invalid query"}',
    );
  });

  it.each([
    ['not JSON', 'nope', /other than JSON/],
    ['no rows', '{"meta":{}}', /without a list of rows/],
    [
      'a value that is not text',
      '{"data":[{"user.ip":{"a":1},"tags[route]":"/"}]}',
      /user.ip as something other than text/,
    ],
  ])('refuses an answer with %s', async (_, body, message) => {
    const s = await stub((__, res) => res.end(body));
    await expect(s.reader.query(QUERY, AT)).rejects.toThrow(message);
  });

  it('refuses a page too large to hold', async () => {
    const s = await stub((_, res) => {
      const chunk = 'x'.repeat(1024 * 1024);
      for (let i = 0; i < 5; i++) res.write(chunk);
      res.end();
    });
    await expect(s.reader.query(QUERY, AT)).rejects.toThrow(/larger than 4 MiB/);
  });

  it('does not follow a redirect with the token', async () => {
    const s = await stub((_, res) => {
      res.statusCode = 302;
      res.setHeader('Location', 'http://127.0.0.1:9/steal');
      res.end();
    });
    await expect(s.reader.query(QUERY, AT)).rejects.toThrow(/did not answer/);
    expect(s.seen).toHaveLength(1);
  });

  it('stops a search when the signal aborts', async () => {
    const s = await stub(() => undefined);
    const stop = new AbortController();
    const pending = s.reader.query(QUERY, AT, stop.signal);
    setTimeout(() => stop.abort(), 50);
    await expect(pending).rejects.toThrow(/did not answer/);
  });
});

describe('sentryReader lines', () => {
  it('reads the newest events as time, message and user fields', async () => {
    const s = await stub((_, res) =>
      json(res, [
        {
          timestamp: '2026-11-14T10:04:00+00:00',
          message: 'sign-in failed',
          'user.ip': '192.0.2.1',
          'user.id': '',
          'user.email': 'eve@example.com',
        },
        { timestamp: '2026-11-14T10:03:30+00:00', message: 'x', 'user.id': 42 },
        { timestamp: '2026-11-14T10:03:00+00:00', message: null, 'user.ip': null },
      ]),
    );
    expect(await s.reader.lines?.('message:"sign-in"', AT - 900_000, AT, 1_000)).toEqual([
      '2026-11-14T10:04:00+00:00 sign-in failed user.ip=192.0.2.1',
      '2026-11-14T10:03:30+00:00 x user.id=42',
      '2026-11-14T10:03:00+00:00',
    ]);
    const url = new URL(s.seen[0]?.url ?? '', s.url);
    expect(url.searchParams.get('query')).toBe('message:"sign-in"');
    expect(url.searchParams.getAll('field')).toEqual([
      'timestamp',
      'message',
      'user.ip',
      'user.id',
    ]);
    expect(url.searchParams.get('sort')).toBe('-timestamp');
    // The window includes its end, and Sentry excludes its own, read to the whole second.
    expect(url.searchParams.get('end')).toBe('2026-11-14T10:05:01.000Z');
  });

  it('reads no more than the limit', async () => {
    const s = await stub((_, res) =>
      json(
        res,
        Array.from({ length: 3 }, () => ({ timestamp: 't', message: 'm' })),
        link('0:3:0', true),
      ),
    );
    expect(await s.reader.lines?.('level:error', 0, AT, 5)).toHaveLength(5);
    expect(s.seen).toHaveLength(2);
    expect(new URL(s.seen[0]?.url ?? '', s.url).searchParams.get('per_page')).toBe('5');
  });
});

describe('sentryReader', () => {
  it('validates a rule against the subset', () => {
    const reader = sentryReader({
      sentryUrl: 'https://sentry.example.com',
      organization: 'acme',
      token: 't',
    });
    const rule = (query: string) =>
      parseRuleFile(`id: r
name: R
severity: high
source: errors
language: sentry
every_minutes: 5
query: '${query}'
group_by: [ip]
dedupe_window_minutes: 60
next_steps: [Look]
tests:
  - { name: fires, at: 2026-11-14T10:05:00Z, input: [], fires: [{ ip: 192.0.2.1 }] }
  - { name: quiet, at: 2026-11-14T10:05:00Z, input: [], fires: [] }
`);
    expect(() =>
      reader.validate?.(rule('level:error | by user.ip as ip | over 10m')),
    ).not.toThrow();
    expect(() =>
      reader.validate?.(rule('level:error OR x:y | by user.ip as ip | over 10m')),
    ).toThrow(/query: OR and AND/);
  });

  it.each([
    ['plain http to another host', { sentryUrl: 'http://sentry.example.com' }, /must use https/],
    ['a URL with a password', { sentryUrl: 'https://u:p@sentry.example.com' }, /must not carry/],
    ['not a URL', { sentryUrl: 'sentry' }, /not a URL/],
    [
      'an organization that could change the path',
      { organization: '../admin' },
      /organization must be/,
    ],
    ['an empty token', { token: ' ' }, /token is empty/],
    ['a token with a line break', { token: 'abc\ndef' }, /line break/],
  ])('refuses %s', (_, over, message) => {
    const base = { sentryUrl: 'https://sentry.example.com', organization: 'acme', token: 'tok' };
    expect(() => sentryReader({ ...base, ...over })).toThrow(message);
  });
});
