import { describe, expect, it } from 'vite-plus/test';
import { DomainError } from './values.ts';
import { cidrContains, formatIp, parseCidr, parseIp } from './ip.ts';

const ip = (s: string) => {
  const parsed = parseIp(s);
  if (!parsed) throw new Error(`test setup: ${s} did not parse`);
  return parsed;
};

describe('parseIp', () => {
  it.each([
    ['0.0.0.0', 0n],
    ['192.0.2.1', 0xc0000201n],
    ['255.255.255.255', 0xffffffffn],
  ])('reads IPv4 %s', (s, value) => {
    expect(parseIp(s)).toEqual({ version: 4, value });
  });

  it.each([
    ['::', 0n],
    ['::1', 1n],
    ['2001:db8::', 0x20010db8n << 96n],
    ['2001:DB8::1', (0x20010db8n << 96n) | 1n],
    ['1:2:3:4:5:6:7:8', 0x00010002000300040005000600070008n],
    ['1::8', (1n << 112n) | 8n],
    ['64:ff9b::192.0.2.1', (0x0064ff9bn << 96n) | 0xc0000201n],
    ['1:2:3:4:5:6:192.0.2.1', 0x000100020003000400050006c0000201n],
  ])('reads IPv6 %s', (s, value) => {
    expect(parseIp(s)).toEqual({ version: 6, value });
  });

  it.each(['::ffff:192.0.2.1', '::FFFF:c000:201', '0:0:0:0:0:ffff:192.0.2.1'])(
    'reads IPv4-mapped %s as IPv4',
    (s) => {
      expect(parseIp(s)).toEqual({ version: 4, value: 0xc0000201n });
    },
  );

  it.each([
    '',
    '1.2.3',
    '1.2.3.4.5',
    '256.0.0.1',
    '01.2.3.4',
    '1.2.3.-4',
    '1.2.3.4 ',
    ' 1.2.3.4',
    '1.2.3.0x4',
    '1::2::3',
    ':1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8:9',
    '1:2:3:4:5:6:7:8::',
    '::1:2:3:4:5:6:7:8',
    '12345::',
    'g::1',
    '1.2.3.4::',
    '::1.2.3.4:1',
    'fe80::1%eth0',
    'localhost',
    `${'0:'.repeat(20)}1`,
  ])('refuses %j', (s) => {
    expect(parseIp(s)).toBeUndefined();
  });
});

describe('parseCidr', () => {
  it('reads ranges and bare addresses', () => {
    expect(parseCidr('10.0.0.0/8')).toEqual({ version: 4, network: 0x0a000000n, prefix: 8 });
    expect(parseCidr('192.0.2.1')).toEqual({ version: 4, network: 0xc0000201n, prefix: 32 });
    expect(parseCidr('2001:db8::/32')).toEqual({
      version: 6,
      network: 0x20010db8n << 96n,
      prefix: 32,
    });
    expect(parseCidr('::1')).toMatchObject({ version: 6, prefix: 128 });
    expect(parseCidr('0.0.0.0/0')).toMatchObject({ prefix: 0 });
  });

  it.each([
    '10.0.0.1/8',
    '10.0.0.0/33',
    '2001:db8::/129',
    '10.0.0.0/',
    '10.0.0.0/08',
    '10.0.0.0/-1',
    '10.0.0.0/8/8',
    '10.0.0.0/8.0',
    '10.0.0.0/1e1',
    '10.0.0/8',
    '/8',
    '',
    '::ffff:192.0.2.0/120',
  ])('refuses %j', (s) => {
    expect(() => parseCidr(s)).toThrow(DomainError);
  });

  it('reads a mapped range as IPv4, counting IPv4 bits', () => {
    expect(parseCidr('::ffff:192.0.2.0/24')).toEqual(parseCidr('192.0.2.0/24'));
  });
});

describe('cidrContains', () => {
  it('contains addresses inside the range only', () => {
    const r = parseCidr('192.0.2.0/24');
    expect(cidrContains(r, ip('192.0.2.0'))).toBe(true);
    expect(cidrContains(r, ip('192.0.2.255'))).toBe(true);
    expect(cidrContains(r, ip('192.0.3.0'))).toBe(false);
    expect(cidrContains(r, ip('192.0.1.255'))).toBe(false);
  });

  it('matches a bare address exactly', () => {
    const r = parseCidr('2001:db8::1');
    expect(cidrContains(r, ip('2001:db8::1'))).toBe(true);
    expect(cidrContains(r, ip('2001:db8::2'))).toBe(false);
  });

  it('never matches across IP versions', () => {
    expect(cidrContains(parseCidr('0.0.0.0/0'), ip('::'))).toBe(false);
    expect(cidrContains(parseCidr('::/0'), ip('0.0.0.0'))).toBe(false);
  });

  it('matches an IPv4-mapped address against an IPv4 range', () => {
    expect(cidrContains(parseCidr('192.0.2.0/24'), ip('::ffff:192.0.2.9'))).toBe(true);
  });

  it('a /0 range contains every address of its version', () => {
    expect(cidrContains(parseCidr('::/0'), ip('ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'))).toBe(
      true,
    );
  });
});

describe('formatIp', () => {
  it.each([
    ['192.0.2.1', '192.0.2.1'],
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['::', '::'],
    ['::1', '::1'],
    ['1::', '1::'],
    ['2001:DB8:0000:0000:0000:0000:0000:0001', '2001:db8::1'],
    ['1:2:3:4:5:6:7:8', '1:2:3:4:5:6:7:8'],
    ['1:0:3:4:5:6:7:8', '1:0:3:4:5:6:7:8'],
    ['1:0:0:4:0:0:0:8', '1:0:0:4::8'],
    ['1:0:0:4:5:0:0:8', '1::4:5:0:0:8'],
    ['64:ff9b::192.0.2.1', '64:ff9b::c000:201'],
  ])('writes %s as %s', (s, out) => {
    expect(formatIp(ip(s))).toBe(out);
  });

  it('round-trips through parseIp', () => {
    for (const s of ['2001:db8::1', '1:0:0:4::8', '::', '10.0.0.1']) {
      expect(formatIp(ip(formatIp(ip(s))))).toBe(s);
    }
  });
});
