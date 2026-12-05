import { describe, expect, it } from 'vite-plus/test';
import { parseEvidence, parseQuery, toSentrySearch } from './search.ts';

const ENV = ' | by user.ip as ip | over 10m';
const terms = (search: string) => parseQuery(search + ENV).terms;
const refused = (search: string) => () => parseQuery(search + ENV);

describe('parseQuery', () => {
  it('reads terms, count(), the grouping fields and the window', () => {
    const q = parseQuery(
      'level:error !environment:dev tags[route]:"/sign in" user.email:*@example.com count():>=5 | by user.ip as ip, level | over 2h',
    );
    expect(q).toEqual({
      terms: [
        { kind: 'match', field: 'level', negated: false, values: ['error'], wildcard: false },
        { kind: 'match', field: 'environment', negated: true, values: ['dev'], wildcard: false },
        {
          kind: 'match',
          field: 'tags[route]',
          negated: false,
          values: ['/sign in'],
          wildcard: false,
        },
        {
          kind: 'match',
          field: 'user.email',
          negated: false,
          values: ['*@example.com'],
          wildcard: true,
        },
      ],
      count: { op: '>=', value: 5 },
      by: [
        { field: 'user.ip', name: 'ip' },
        { field: 'level', name: 'level' },
      ],
      windowMs: 2 * 3_600_000,
    });
  });

  it('reads lists, has:, message contains, escaped quotes and IPs', () => {
    expect(
      terms(
        'level:[error, "fatal x"] !has:user.id message:"sign-in \\"failed\\"" user.ip:2001:DB8::1',
      ),
    ).toEqual([
      {
        kind: 'match',
        field: 'level',
        negated: false,
        values: ['error', 'fatal x'],
        wildcard: false,
      },
      { kind: 'has', field: 'user.id', negated: true },
      { kind: 'contains', field: 'message', negated: false, text: 'sign-in "failed"' },
      { kind: 'match', field: 'user.ip', negated: false, values: ['2001:db8::1'], wildcard: false },
    ]);
  });

  it('allows an empty search and a | inside quotes', () => {
    expect(parseQuery('count():>3 | by level | over 1d').terms).toEqual([]);
    expect(terms('message:"a | b"')).toMatchObject([{ text: 'a | b' }]);
  });

  it.each([
    ['level:error OR level:fatal', /OR and AND are not supported/],
    ['(level:error)', /brackets/],
    ['timeout', /free text/],
    ['release:latest', /release is not a supported field/],
    ['tags[bad key]:x', /not a supported field/],
    ['level:>error', /comparisons are supported only on count/],
    ['level:""', /empty value/],
    ['has:transaction', /has: is not supported for transaction/],
    ['message:*fail*', /wildcards are not supported/],
    ['message:"café"', /only ASCII/],
    ['user.ip:192.0.2.*', /wildcards are not supported/],
    ['user.ip:not-an-ip', /not an IP address/],
    ['level:[error, *x]', /wildcards are not supported in lists/],
    ['level:[error, ]', /empty value/],
    ['message:[a, b]', /lists are not supported/],
    ['level:*', /must hold some text/],
    ['level:"a\\b"', /backslashes/],
    ['level:"open', /not closed/],
    ['level:a"b"', /quote a value/],
    ['level:[a b, c]', /quote a value holding a space/],
    ['http.url://admin.*//', /regex/],
    ['tags[url]:x', /reads it as a field/],
    ['tags[environment]:x', /reads it as a field/],
    ['Level:error', /Level is not a supported field/],
    ['count():<5', /the one aggregate is count\(\)/],
    ['count_unique(user.id):>5', /the one aggregate is count\(\)/],
    ['!count():>5', /the one aggregate is count\(\)/],
    ['count():>1 count():>2', /only one count\(\)/],
  ])('refuses %s', (search, reason) => {
    expect(refused(search)).toThrow(reason);
  });

  it.each([
    ['level:error', /a search, then \| by/],
    ['level:error | over 10m | by level', /must be by/],
    ['level:error | by level | over 10s', /must be over/],
    ['level:error | by level | over 8d', /1m to 7d/],
    ['level:error | by user.ip | over 1m', /user.ip is not a snake_case name/],
    ['level:error | by message as m | over 1m', /grouping by message/],
    ['level:error | by level, level as x | over 1m', /named twice/],
    ['level:error | by level, user.id as level | over 1m', /share a name/],
    [
      'level:error | by tags[a] as a, tags[b] as b, tags[c] as c, tags[d] as d, tags[e] as e, tags[f] as f, tags[g] as g, tags[h] as h, tags[i] as i | over 1m',
      /at most 8/,
    ],
  ])('refuses the envelope in %s', (query, reason) => {
    expect(() => parseQuery(query)).toThrow(reason);
  });
});

describe('parseEvidence', () => {
  it('reads a search alone', () => {
    expect(parseEvidence('message:failed')).toHaveLength(1);
  });

  it('refuses an envelope or count()', () => {
    expect(() => parseEvidence('message:failed | by level | over 1m')).toThrow(/no \| by/);
    expect(() => parseEvidence('count():>1')).toThrow(/cannot have count/);
  });
});

describe('toSentrySearch', () => {
  it('rebuilds the search with every value quoted', () => {
    const q = parseQuery(
      'level:[error,fatal] !tags[route]:"a\\"b" message:x !has:user.id user.email:*@x.io count():>2' +
        ENV,
    );
    expect(toSentrySearch(q.terms, q.count)).toBe(
      'level:["error", "fatal"] !tags[route]:"a\\"b" message:"x" !has:user.id user.email:"*@x.io" count():>2',
    );
  });

  it('round-trips through the parser to the same terms', () => {
    const q = parseQuery(
      'level:[a, "b c"] !message:"q\\"" has:level user.ip:::ffff:192.0.2.1' + ENV,
    );
    expect(parseQuery(`${toSentrySearch(q.terms, q.count)}${ENV}`)).toEqual(q);
  });
});
