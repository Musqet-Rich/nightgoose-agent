// Reads Sentry's errors through its events API with an auth token. Only searches are sent, so a
// token with org:read is enough; the Agent never writes to the Source. The search Sentry gets is
// rebuilt from our own parse (./search.ts), so it is exactly what the rule's tests ran.
import type { LogReader, RuleFile } from '@nightgoose/rule-format';
import { parseEvidence, parseQuery, toSentrySearch } from './search.ts';
import { LANGUAGE, validateRule } from './test-engine.ts';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
// Sentry organisation slugs: lower-case letters, digits, - and _.
const ORGANIZATION = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const TIMEOUT_MS = 30_000;
const MAX_ERROR = 300;
// A page larger than this is refused rather than held in memory.
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const PER_PAGE = 100;
const SECOND = 1_000;
// Paging stops once more groups than this are read; the Agent keeps the first 1,000 and says
// it cut the rest.
export const MAX_GROUPS = 1_000;
const CURSOR = /^[\w:.-]{1,100}$/;

// A token may only travel over HTTPS, or plain HTTP to this machine.
function baseUrl(text: string): URL {
  const url = URL.parse(text);
  if (!url) throw new Error('sentry_url is not a URL');
  const local = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !local) {
    throw new Error('sentry_url must use https (plain http only to localhost)');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('sentry_url must not carry a user, password, query or fragment');
  }
  return url;
}

type Row = Readonly<Record<string, unknown>>;
type Page = (
  params: URLSearchParams,
  signal?: AbortSignal,
) => Promise<{ rows: Row[]; next?: string }>;

// Reads at most `max` bytes of a body, then stops.
async function readCapped(res: Response, max: number): Promise<string | undefined> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

// The next page's cursor, from Sentry's Link header, if it says there are more results.
function nextCursor(link: string | null): string | undefined {
  for (const part of (link ?? '').split(',')) {
    if (!/\brel="next"/.test(part) || !/\bresults="true"/.test(part)) continue;
    const cursor = /\bcursor="([^"]*)"/.exec(part)?.[1];
    if (cursor !== undefined && CURSOR.test(cursor)) return cursor;
  }
  return undefined;
}

// One page of the organisation's events endpoint. Redirects are refused, so the token never
// follows one elsewhere.
function eventsPage(base: URL, organization: string, token: string): Page {
  const path = `${base.pathname.replace(/\/+$/, '')}/api/0/organizations/${organization}/events/`;
  const endpoint = new URL(path, base).toString();
  return async (params, signal) => {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${endpoint}?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      // Node's fetch puts the reason (refused, timed out, a redirect) in the cause. Without one,
      // only the error's name is shown: a bad header's message would hold the token.
      const reason =
        e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.name) : 'unknown';
      throw new Error(`Sentry did not answer at ${base.origin}: ${reason.slice(0, 200)}`, {
        cause: e,
      });
    }
    const text = await readCapped(res, MAX_PAGE_BYTES);
    if (!res.ok) {
      throw new Error(
        `Sentry refused the search (HTTP ${res.status}): ${(text ?? '').trim().slice(0, MAX_ERROR)}`,
      );
    }
    if (text === undefined) {
      throw new Error(`a page of results is larger than ${MAX_PAGE_BYTES / 1024 / 1024} MiB`);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error('Sentry answered with something other than JSON');
    }
    const data =
      typeof body === 'object' && body !== null && 'data' in body ? body.data : undefined;
    if (!Array.isArray(data) || !data.every((r) => typeof r === 'object' && r !== null)) {
      throw new Error('Sentry answered without a list of rows');
    }
    const next = nextCursor(res.headers.get('link'));
    return { rows: data as Row[], ...(next === undefined ? {} : { next }) };
  };
}

// A field's value as text. Sentry gives a missing value as null, which the evaluator reads as
// empty, as Sentry's own search does.
function text(row: Row, field: string): string {
  const v = row[field];
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  throw new Error(`Sentry gave ${field} as something other than text`);
}

const iso = (ms: number) => new Date(ms).toISOString();

function params(fields: readonly string[], search: string, from: number, to: number) {
  const p = new URLSearchParams({ dataset: 'errors', project: '-1', query: search });
  for (const f of fields) p.append('field', f);
  p.set('start', iso(from));
  p.set('end', iso(to));
  return p;
}

export function sentryReader(options: {
  sentryUrl: string;
  organization: string;
  token: string;
}): LogReader {
  const base = baseUrl(options.sentryUrl);
  if (!ORGANIZATION.test(options.organization)) {
    throw new Error(
      'organization must be the organisation slug: lower-case letters, digits, - or _',
    );
  }
  if (options.token.trim() === '') throw new Error('the Sentry token is empty');
  if (!/^[\x21-\x7e]+$/.test(options.token)) {
    throw new Error('the Sentry token holds a space, line break or other character no token has');
  }
  const page = eventsPage(base, options.organization, options.token);

  // Pages through a search until `enough` rows are read, or there are no more. An empty page,
  // a repeated cursor or more pages than `enough` needs also end it, so a Sentry that keeps
  // saying there is more cannot hold the Agent in a loop.
  async function all(p: URLSearchParams, enough: number, perPage: number, signal?: AbortSignal) {
    const rows: Row[] = [];
    const seen = new Set<string>();
    for (let pages = Math.ceil(enough / perPage) + 1; pages > 0; pages--) {
      const got = await page(p, signal);
      rows.push(...got.rows);
      if (got.next === undefined || got.rows.length === 0 || rows.length >= enough) break;
      if (seen.has(got.next)) break;
      seen.add(got.next);
      p.set('cursor', got.next);
    }
    return rows;
  }

  return {
    language: LANGUAGE,
    validate: (file: RuleFile) => void validateRule(file),
    async query(query, at, signal) {
      const q = parseQuery(query);
      const by = [...new Set(q.by.map((g) => g.field))];
      // Sentry reads times to the whole second, so the window is rounded to match the evaluator.
      const end = Math.floor(at / SECOND) * SECOND;
      const p = params([...by, 'count()'], toSentrySearch(q.terms, q.count), end - q.windowMs, end);
      // The largest groups first, so a cut keeps them; the fields break ties, so paging by
      // offset neither skips nor repeats a group.
      p.set('sort', '-count()');
      for (const f of by) p.append('sort', f);
      p.set('per_page', String(PER_PAGE));
      const rows = await all(p, MAX_GROUPS + 1, PER_PAGE, signal);
      return rows.map((r) => Object.fromEntries(q.by.map((g) => [g.name, text(r, g.field)])));
    },
    // An event's line is its time and message, then its user.ip and user.id, the user fields an
    // Alert is most often keyed on, so Evidence Excerpts can find the events of each key. The
    // email and username are left out: they would leave in excerpts.
    async lines(evidence, from, to, limit, signal) {
      const fields = ['timestamp', 'message', 'user.ip', 'user.id'];
      // [from, to] includes its end; Sentry's end is excluded and read to the whole second.
      const end = (Math.floor(to / SECOND) + 1) * SECOND;
      const p = params(fields, toSentrySearch(parseEvidence(evidence)), from, end);
      p.set('sort', '-timestamp');
      const perPage = Math.min(PER_PAGE, Math.max(1, limit));
      p.set('per_page', String(perPage));
      const rows = (await all(p, limit, perPage, signal)).slice(0, limit);
      return rows.map((r) =>
        [
          text(r, 'timestamp'),
          text(r, 'message'),
          ...fields.slice(2).map((f) => (text(r, f) === '' ? '' : `${f}=${text(r, f)}`)),
        ]
          .filter((part) => part !== '')
          .join(' '),
      );
    },
  };
}
