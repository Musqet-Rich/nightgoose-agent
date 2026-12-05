// The strict subset of Sentry search that Sentry rules use (ADR 0010). Anything outside it is
// refused with a reason, never read another way. Each construct behaves as Sentry's own search
// code does; docs/rule-format.md states how.
import { formatIp, isGroupField, MAX_GROUP_BY, parseIp } from '@nightgoose/core';

// What each field allows. `ip` values compare as addresses; `contains` matches text inside the
// value, ignoring ASCII case, as Sentry's `message` does.
interface FieldRule {
  wildcard: boolean;
  has: boolean;
  groupable: boolean;
  ip?: true;
  contains?: true;
}
const PLAIN: FieldRule = { wildcard: true, has: true, groupable: true };
const FIELDS: Readonly<Record<string, FieldRule>> = {
  environment: PLAIN,
  level: PLAIN,
  // has:transaction is refused to be safe: Sentry's Transactions dataset reads it as no filter.
  // `project` is by slug.
  transaction: { ...PLAIN, has: false },
  project: { wildcard: false, has: false, groupable: true },
  'user.id': PLAIN,
  'user.email': PLAIN,
  'user.username': PLAIN,
  'user.ip': { wildcard: false, has: true, groupable: true, ip: true },
  'http.method': PLAIN,
  'http.url': PLAIN,
  message: { wildcard: false, has: true, groupable: false, contains: true },
};
// Sentry tag keys are at most 32 characters.
const TAG = /^tags\[([a-zA-Z0-9_.-]{1,32})\]$/;
// Tags Sentry reads as a field above, so one value never has two names.
const FIELD_TAGS = new Set(['environment', 'level', 'url', 'transaction', 'user', 'release']);
const isTag = (name: string) => {
  const key = TAG.exec(name)?.[1];
  return key !== undefined && !FIELD_TAGS.has(key);
};

// A field an event may carry: one of the fixed list, or a tag as tags[name].
export const isField = (name: string) => Object.hasOwn(FIELDS, name) || isTag(name);
const MAX_TERMS = 50;
const MAX_LIST = 100;
const MAX_VALUE = 500;
export const MAX_WINDOW_MINUTES = 7 * 24 * 60;

export type Term =
  | { kind: 'match'; field: string; negated: boolean; values: string[]; wildcard: boolean }
  | { kind: 'contains'; field: string; negated: boolean; text: string }
  | { kind: 'has'; field: string; negated: boolean };

export interface Grouping {
  field: string;
  // The firing's field name: a rule's `group_by` entry.
  name: string;
}

export interface SentryQuery {
  terms: Term[];
  // At least this many events (or more than, with `>`) in a group; absent means at least one.
  count?: { op: '>' | '>='; value: number };
  by: Grouping[];
  windowMs: number;
}

function fail(message: string): never {
  throw new Error(message);
}

function fieldRule(field: string): FieldRule {
  if (isTag(field)) return PLAIN;
  if (TAG.test(field)) fail(`${field} is not supported: Sentry reads it as a field, not a tag`);
  return (
    (Object.hasOwn(FIELDS, field) ? FIELDS[field] : undefined) ??
    fail(
      `${field} is not a supported field; use one of ${Object.keys(FIELDS).join(', ')} or tags[name]`,
    )
  );
}

// Splits on `sep` outside double quotes, honouring `\"` inside them.
function splitOutsideQuotes(text: string, isSep: (c: string, depth: number) => boolean) {
  const parts: string[] = [];
  let quoted = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? '';
    if (quoted) {
      if (c === '\\' && text[i + 1] === '"') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (isSep(c, depth)) {
      parts.push(text.slice(start, i));
      start = i + 1;
    } else if (c === '[') depth++;
    else if (c === ']') depth--;
  }
  if (quoted) fail('a quoted value is not closed');
  parts.push(text.slice(start));
  return parts;
}

// One value: "quoted", where only \" is an escape, or bare.
function value(text: string, field: string): string {
  let v: string;
  if (text.startsWith('"')) {
    if (text.length < 2 || !text.endsWith('"') || text.endsWith('\\"')) {
      fail(`${field}: a quoted value must be one "..." with only \\" inside escaped`);
    }
    v = text.slice(1, -1);
    if (/(?<!\\)"/.test(v)) fail(`${field}: a quoted value must be one "..."`);
    v = v.replaceAll('\\"', '"');
  } else {
    if (/["()[\],\s]/.test(text)) fail(`${field}: quote a value holding a space, " ( ) [ ] or ,`);
    if (text.startsWith('//')) fail(`${field}: //regex// values are not supported`);
    if (/^[<>=!]/.test(text)) {
      fail(`${field}: comparisons are supported only on count(), as count():>=5`);
    }
    v = text;
  }
  if (v.includes('\\')) fail(`${field}: backslashes are not supported in values`);
  if (/\p{Cc}/u.test(v)) fail(`${field}: control characters are not supported in values`);
  if (v === '') fail(`${field}: an empty value is not supported; use has: or !has:`);
  if (v.length > MAX_VALUE) fail(`${field}: a value may be at most ${MAX_VALUE} characters`);
  return v;
}

function ipValue(v: string, field: string): string {
  const ip = parseIp(v);
  return ip ? formatIp(ip) : fail(`${field}: ${v} is not an IP address`);
}

function term(token: string): Term {
  if (/^(?:OR|AND)$/i.test(token)) {
    fail('OR and AND are not supported: every term must hold, so write terms side by side');
  }
  if (token.startsWith('(') || token.endsWith(')')) fail('brackets are not supported');
  const negated = token.startsWith('!');
  const body = negated ? token.slice(1) : token;
  const m = /^(tags\[[^\]]*\]|[a-zA-Z_][a-zA-Z_.]*):(.*)$/s.exec(body);
  if (!m) fail(`free text such as ${token} is not supported; use message:"..."`);
  const [, key = '', rest = ''] = m;
  if (key === 'has') {
    const r = fieldRule(rest);
    if (!r.has) fail(`has: is not supported for ${rest}`);
    return { kind: 'has', field: rest, negated };
  }
  const rule = fieldRule(key);
  if (rest.startsWith('[')) {
    if (!rest.endsWith(']')) fail(`${key}: a list must end with ]`);
    if (rule.contains) fail(`${key}: lists are not supported`);
    const items = splitOutsideQuotes(rest.slice(1, -1), (c) => c === ',').map((s) => s.trim());
    if (items.length > MAX_LIST) fail(`${key}: a list may hold at most ${MAX_LIST} values`);
    const values = items.map((s) => value(s, key));
    if (values.some((v) => v.includes('*'))) fail(`${key}: wildcards are not supported in lists`);
    return {
      kind: 'match',
      field: key,
      negated,
      values: rule.ip ? values.map((v) => ipValue(v, key)) : values,
      wildcard: false,
    };
  }
  const v = value(rest, key);
  const wildcard = v.includes('*');
  if (rule.contains) {
    if (wildcard) fail(`${key}: wildcards are not supported; ${key} already matches text inside`);
    if (!/^[\x20-\x7e]+$/.test(v)) fail(`${key}: only ASCII text is supported`);
    return { kind: 'contains', field: key, negated, text: v };
  }
  if (wildcard) {
    if (!rule.wildcard) fail(`${key}: wildcards are not supported`);
    if (/^\*+$/.test(v)) fail(`${key}: a wildcard must hold some text; use has: instead`);
    if (!/^[\x20-\x7e]+$/.test(v)) fail(`${key}: a wildcard value must be ASCII`);
  }
  return {
    kind: 'match',
    field: key,
    negated,
    values: [rule.ip ? ipValue(v, key) : v],
    wildcard,
  };
}

// Terms and at most one count() condition, side by side.
function search(text: string, allowCount: boolean) {
  const tokens = splitOutsideQuotes(text, (c, depth) => depth === 0 && /\s/.test(c)).filter(
    (t) => t !== '',
  );
  if (tokens.length > MAX_TERMS) fail(`a search may have at most ${MAX_TERMS} terms`);
  const terms: Term[] = [];
  let count: SentryQuery['count'];
  for (const token of tokens) {
    if (/^!?[a-z_]+\(/.test(token)) {
      const c = /^count\(\):(>=|>)(\d{1,9})$/.exec(token);
      if (!allowCount || !c) {
        fail(
          allowCount
            ? `${token} is not supported; the one aggregate is count(), compared with > or >=`
            : 'an evidence search cannot have count()',
        );
      }
      if (count) fail('a query may have only one count() condition');
      count = { op: c[1] as '>' | '>=', value: Number(c[2]) };
      continue;
    }
    terms.push(term(token));
  }
  return { terms, count };
}

function grouping(text: string): Grouping {
  const m = /^(\S+)(?:\s+as\s+(\S+))?$/.exec(text.trim());
  if (!m) fail(`by: ${text.trim()} must be a field, optionally with as and a name`);
  const [, field = '', alias] = m;
  if (!fieldRule(field).groupable) fail(`by: grouping by ${field} is not supported`);
  const name = alias ?? field;
  if (!isGroupField(name)) {
    fail(`by: ${name} is not a snake_case name; name it with as, such as user.ip as ip`);
  }
  return { field, name };
}

// Reads a rule's query: a search, then `| by <fields> | over <window>`.
export function parseQuery(text: string): SentryQuery {
  const parts = splitOutsideQuotes(text, (c) => c === '|').map((s) => s.trim());
  if (parts.length !== 3) {
    fail(
      'a query is a search, then | by <fields> | over <window>, such as | by user.ip as ip | over 10m',
    );
  }
  const [searchText = '', byText = '', overText = ''] = parts;
  const { terms, count } = search(searchText, true);
  const byMatch = /^by\s+(.+)$/s.exec(byText);
  if (!byMatch) fail('the part after the first | must be by <fields>');
  const by = byMatch[1]?.split(',').map(grouping) ?? [];
  if (by.length > MAX_GROUP_BY) fail(`by: at most ${MAX_GROUP_BY} fields`);
  if (new Set(by.map((g) => g.name)).size !== by.length) fail('by: two fields share a name');
  if (new Set(by.map((g) => g.field)).size !== by.length) fail('by: a field is named twice');
  const over = /^over\s+(\d{1,5})([mhd])$/.exec(overText);
  if (!over) fail('the part after the second | must be over <window>, such as over 10m');
  const [, n = '', unit = 'm'] = over;
  const minutes = Number(n) * { m: 1, h: 60, d: 1440 }[unit as 'm' | 'h' | 'd'];
  if (minutes < 1 || minutes > MAX_WINDOW_MINUTES) fail('over: the window must be 1m to 7d');
  return { terms, ...(count ? { count } : {}), by, windowMs: minutes * 60_000 };
}

// Reads a rule's evidence: a search alone, with no envelope or count().
export function parseEvidence(text: string): Term[] {
  if (splitOutsideQuotes(text, (c) => c === '|').length > 1) {
    fail('an evidence search has no | by or | over');
  }
  return search(text, false).terms;
}

const quote = (v: string) => `"${v.replaceAll('"', '\\"')}"`;

// The search as Sentry search text, rebuilt from the parse so Sentry gets exactly what the
// evaluator tested. Every value is quoted, so no value can be read as syntax.
export function toSentrySearch(terms: readonly Term[], count?: SentryQuery['count']): string {
  const parts = terms.map((t) => {
    const not = t.negated ? '!' : '';
    if (t.kind === 'has') return `${not}has:${t.field}`;
    if (t.kind === 'contains') return `${not}${t.field}:${quote(t.text)}`;
    if (t.values.length === 1) return `${not}${t.field}:${quote(t.values[0] ?? '')}`;
    return `${not}${t.field}:[${t.values.map(quote).join(', ')}]`;
  });
  if (count) parts.push(`count():${count.op}${count.value}`);
  return parts.join(' ');
}
