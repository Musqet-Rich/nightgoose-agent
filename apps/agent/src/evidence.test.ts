import { alert, detectionRule, MAX_EXCERPT_CHARS, MAX_KEY_VALUE } from '@nightgoose/core';
import { alertMessage, encodeAgentMessage } from '@nightgoose/protocol';
import { describe, expect, it } from 'vite-plus/test';
import { excerpts, redact } from './evidence.ts';

const ip = { ip: '192.0.2.1' };
// Test secrets are built at run time so no secret scanner mistakes this file for a leak.
const fake = (prefix: string, n: number) => prefix + 'Ab1'.repeat(n).slice(0, n);

describe('redact', () => {
  it.each([
    ['a password field in JSON', '{"password":"hunter2"}', '{"password":"[redacted]"}'],
    [
      'a key=value secret',
      'login user=sam passwd=hunter2 ok',
      'login user=sam passwd=[redacted] ok',
    ],
    ['an API key header', 'X-Api-Key: abc123def', 'X-Api-Key: [redacted]'],
    ['a session cookie', 'cookie=sid%3Dabc; path=/', 'cookie=[redacted]; path=/'],
    [
      'a token in a query string',
      '/cb?code=1&access_token=abc.def&x=2',
      '/cb?code=1&access_token=[redacted]&x=2',
    ],
    ['a bearer token', 'Authorization Bearer abcdefgh.ijk', 'Authorization Bearer [redacted]'],
    [
      'a password in a URL',
      'dial postgres://app:s3cret@db:5432/x',
      'dial postgres://app:[redacted]@db:5432/x',
    ],
    [
      'a JSON Web Token',
      `t ${'eyJhbGciOiJIUzI1NiJ9'}.${'eyJzdWIiOiIxIn0'}.c2ln end`,
      't [redacted] end',
    ],
    ['an Agent credential', `ngk_${'0'.repeat(8)}-0000_${'A'.repeat(43)}`, '[redacted]'],
    ['a cloud access key ID', fake('AKIA', 16).toUpperCase(), '[redacted]'],
    ['a code host token', fake('ghp_', 36), '[redacted]'],
    ['an LLM API key', fake('sk-ant-', 40), '[redacted]'],
    [
      'a private key',
      '-----BEGIN RSA PRIVATE KEY----- MIIEow -----END RSA PRIVATE KEY----- x',
      '[redacted] x',
    ],
    ['a long random-looking token', `id ${fake('', 40)} end`, 'id [redacted] end'],
    ['a card number', 'paid with 4111 1111 1111 1111 today', 'paid with [redacted number] today'],
    [
      'an email address',
      'reset for sam.lee@example.com sent',
      'reset for [hidden]@example.com sent',
    ],
    [
      'a Basic header',
      'Authorization: Basic YWRtaW46aHVudGVyMg==',
      'Authorization: Basic [redacted]',
    ],
    [
      'a logfmt bearer',
      'authorization=Bearer abcdefgh1 next',
      'authorization=Bearer [redacted] next',
    ],
    [
      'a secret in escaped JSON',
      String.raw`{"log":"{\"password\":\"hunter2\"}"}`,
      String.raw`{"log":"{\"password\":\"[redacted]\"}"}`,
    ],
    ['an unclosed quoted secret', '{"token":"abc def', '{"token":"[redacted]"'],
    ['a URL-encoded secret', 'q=1&password%3Dhunter2&x', 'q=1&password%3D[redacted]&x'],
    ['a card next to other digits', 'amount 100 4111111111111111', 'amount 100 [redacted number]'],
    ['a card after an IP', 'ip 10.0.0.2 4111111111111111', 'ip 10.0.0.2 [redacted number]'],
    [
      'two cards in one run',
      '4111111111111111 4111111111111111',
      '[redacted number] [redacted number]',
    ],
    ['a card with its CVV', 'card 4111 1111 1111 1111 123', 'card [redacted number]'],
    ['a URL password holding @', 'postgres://app:p@ss@db/x', 'postgres://app:[redacted]@db/x'],
    ['an email in another script', 'for josé@example.com', 'for [hidden]@example.com'],
    ['a URL-encoded email', 'to=sam%40example.com', 'to=[hidden]@example.com'],
    [
      'an upper-case scheme',
      'authorization: BEARER abcdefghijk',
      'authorization: BEARER [redacted]',
    ],
    ['a short header token', 'Authorization: Bearer abc123', 'Authorization: Bearer [redacted]'],
    ['a secret holding a quote', 'password=abc"def ghi', 'password=[redacted] ghi'],
    ['a registry token', `n ${'npm_'}${'a1'.repeat(18)}`, 'n [redacted]'],
  ])('removes %s', (_, line, want) => {
    expect(redact(line, ip)).toBe(want);
  });

  it.each([
    ['a UUID', 'request 3f1c9a52-7d7e-4c39-9d8e-0d5b8c6a1f00 done'],
    ['a hex hash', `sha ${'0123456789abcdef'.repeat(4)}`],
    ['a 13-digit number that fails the Luhn check', 'at 1733270400001 ms'],
    ['a 12-digit number', 'order 411111111111'],
    ['a nanosecond timestamp', 'ns=1764864000123456789'],
    ['a 19-digit ID in JSON', '{"id":"1234567890123456789"}'],
    ['a request path', 'GET /api/v2/accounts/123/Settings/ProfilePictureUploadPage42 200'],
    ['the message and IP', '{"msg":"sign-in failed","ip":"192.0.2.1"}'],
  ])('keeps %s', (_, line) => {
    expect(redact(line, ip)).toBe(line);
  });

  it('keeps an email address that is one of the Alert key values', () => {
    const keys = { account: 'Sam.Lee@example.com' };
    expect(redact('sign-in failed for sam.lee@example.com from x@example.com', keys)).toBe(
      'sign-in failed for sam.lee@example.com from [hidden]@example.com',
    );
  });

  it('hides a user.id on a Sentry evidence line unless it is an opaque ID or a key value', () => {
    const line = (id: string) =>
      `2026-11-14T10:04:00Z sign-in failed user.ip=192.0.2.1 user.id=${id}`;
    for (const id of [
      'Eve.Doe@example.com',
      'eve%40example.com',
      'eve%2540example.com',
      'eve@corp',
      'eve＠example.com',
      '"eve doe"@example.com',
      'Eve Doe',
      '+447700900123',
      '07700 900123',
      '07700900123',
      '1234567',
      '+1 (555) 010-0199',
      '4111 1111 1111 1111',
    ]) {
      expect(redact(line(id), ip)).toBe(line('[hidden]'));
    }
    for (const id of [
      '42',
      '123456',
      'u_8f3a2c',
      '3f2b8c1e-9d4a-4e2b-8c7d-1a2b3c4d5e6f',
      'auth0|abc123',
    ]) {
      expect(redact(line(id), ip)).toBe(line(id));
    }
    expect(redact(line('Eve.Doe@example.com'), { id: 'eve.doe@example.com' })).toBe(
      line('Eve.Doe@example.com'),
    );
    expect(redact(line('07700900123'), { id: '07700900123' })).toBe(line('07700900123'));
    // Only the last user.id is the event's own; one in the message hides nothing after it.
    expect(redact('t hi user.id=x y user.ip=192.0.2.1 user.id=42', ip)).toBe(
      't hi user.id=x y user.ip=192.0.2.1 user.id=42',
    );
  });

  it('makes control and invisible characters visible', () => {
    expect(redact('a\u001b[31mb​c\nd', ip)).toBe('a\\u{1b}[31mb\\u{200b}c\\u{a}d');
  });

  it('redacts before cutting, so a secret across the cut is not half shown', () => {
    const line = `${'x'.repeat(MAX_EXCERPT_CHARS - 10)} password=${'p'.repeat(30)} tail`;
    const out = redact(line, ip);
    expect(out).toBe(`${'x'.repeat(MAX_EXCERPT_CHARS - 10)} password=[+15 more]`);
  });

  it('cuts a long line short and notes how much was cut', () => {
    expect(redact('x '.repeat(MAX_EXCERPT_CHARS), ip)).toBe(
      `${'x '.repeat(MAX_EXCERPT_CHARS / 2)}[+${MAX_EXCERPT_CHARS} more]`,
    );
  });

  it.each([
    ['repeated secret names', `${'a'.repeat(100_000)}=${'password'.repeat(10_000)}`],
    ['repeated token starts', '-eyJ'.repeat(5_000)],
    ['an unclosed quote after a secret name', `token="${'\\a'.repeat(10_000)}`],
    ['a long digit run', '4'.repeat(20_000)],
    ['a line full of cards', '4111 1111 1111 1111 '.repeat(1_000)],
    ['unspaced cards', '4111111111111111 '.repeat(1_200)],
  ])('is quick on a long hostile line: %s', (_, line) => {
    const start = performance.now();
    redact(line, ip);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe('excerpts', () => {
  const lines = [
    'sign-in failed ip=192.0.2.1 account=sam token=t0k',
    'sign-in failed ip=198.51.100.7 account=sam',
    'sign-in failed ip=192.0.2.1 account=kim',
    ...Array.from({ length: 10 }, (_, i) => `sign-in failed ip=192.0.2.1 account=sam n=${i}`),
  ];

  it('keeps the newest lines naming every key value, at most five, redacted', () => {
    expect(excerpts(lines, { ip: '192.0.2.1', account: 'SAM' })).toEqual([
      'sign-in failed ip=192.0.2.1 account=sam token=[redacted]',
      'sign-in failed ip=192.0.2.1 account=sam n=0',
      'sign-in failed ip=192.0.2.1 account=sam n=1',
      'sign-in failed ip=192.0.2.1 account=sam n=2',
      'sign-in failed ip=192.0.2.1 account=sam n=3',
    ]);
  });

  it('matches every line on a blank key value', () => {
    expect(excerpts(lines.slice(0, 2), { ip: '' })).toHaveLength(2);
  });

  it('leaves out lines that are blank, which the protocol refuses', () => {
    expect(excerpts(['', '   ', '\u3000', 'x'], { ip: '' })).toEqual(['x']);
    expect(excerpts(['   ', 'x'], { account: ' ' })).toEqual(['x']);
  });

  it('matches a key value as a whole, not inside a longer one', () => {
    const l = ['from 192.0.2.10', 'from 192.0.2.1.', 'user sammy', 'user sam'];
    expect(excerpts(l, { ip: '192.0.2.1' })).toEqual(['from 192.0.2.1.']);
    expect(excerpts(l, { account: 'sam' })).toEqual(['user sam']);
  });

  it('gives none when no line names the key', () => {
    expect(excerpts(lines, { ip: '203.0.113.9' })).toEqual([]);
  });

  it('always fits in an Alert message, whatever the lines hold', () => {
    const rule = detectionRule({
      id: 'r',
      name: 'R'.repeat(200),
      severity: 'high',
      groupBy: Array.from({ length: 8 }, (_, i) => `k${i}`),
      nextSteps: Array.from({ length: 20 }, () => '"'.repeat(500)),
    });
    const fields = Object.fromEntries(rule.groupBy.map((k) => [k, '\\'.repeat(MAX_KEY_VALUE * 2)]));
    const a = alert({ id: 'a1', teamId: 't', firedAt: 0, fields }, rule);
    for (const hostile of ['"'.repeat(5_000), '\u0000‮'.repeat(1_000), '\udc00'.repeat(1_000)]) {
      const evidence = excerpts(
        Array.from({ length: 9 }, () => hostile),
        { k: '' },
      );
      expect(evidence).toHaveLength(5);
      expect(() => encodeAgentMessage(alertMessage({ ...a, evidence }))).not.toThrow();
    }
  });
});
