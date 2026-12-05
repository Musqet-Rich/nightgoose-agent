import { DomainError } from './values.ts';

// An IP address as a number, so ranges compare exactly. IPv4-mapped IPv6 addresses
// (::ffff:192.0.2.1), which dual-stack proxies often log, are read as the IPv4 address.
export interface Ip {
  version: 4 | 6;
  value: bigint;
}

const V4_PART = /^(?:0|[1-9]\d{0,2})$/;
const V6_GROUP = /^[0-9a-f]{1,4}$/i;
const MAPPED_PREFIX = 0xffffn << 32n;

function parseV4(s: string): bigint | undefined {
  const parts = s.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0n;
  for (const p of parts) {
    if (!V4_PART.test(p) || Number(p) > 255) return undefined;
    value = (value << 8n) | BigInt(p);
  }
  return value;
}

// Groups to 16-bit words; only the final group of the address may be dotted IPv4.
function words(groups: string[], v4Last: boolean): bigint[] | undefined {
  const out: bigint[] = [];
  for (const [i, g] of groups.entries()) {
    const v4 = v4Last && i === groups.length - 1 ? parseV4(g) : undefined;
    if (v4 !== undefined) out.push(v4 >> 16n, v4 & 0xffffn);
    else if (V6_GROUP.test(g)) out.push(BigInt(`0x${g}`));
    else return undefined;
  }
  return out;
}

function parseV6(s: string): bigint | undefined {
  const halves = s.split('::');
  if (halves.length > 2) return undefined;
  const split = (h: string) => (h === '' ? [] : h.split(':'));
  const compressed = halves.length === 2;
  const head = words(split(halves[0] ?? ''), !compressed);
  const tail = compressed ? words(split(halves[1] ?? ''), true) : [];
  if (!head || !tail) return undefined;
  const zeros = 8 - head.length - tail.length;
  if (compressed ? zeros < 1 : zeros !== 0) return undefined;
  return [...head, ...Array<bigint>(zeros).fill(0n), ...tail].reduce((a, w) => (a << 16n) | w, 0n);
}

export function parseIp(s: string): Ip | undefined {
  if (s.length > 45) return undefined;
  const v4 = parseV4(s);
  if (v4 !== undefined) return { version: 4, value: v4 };
  const v6 = s.includes(':') ? parseV6(s) : undefined;
  if (v6 === undefined) return undefined;
  if (v6 >> 32n === 0xffffn) return { version: 4, value: v6 & ~MAPPED_PREFIX };
  return { version: 6, value: v6 };
}

// The canonical text of an address: dotted IPv4, or IPv6 in lower case with the longest run of
// two or more zero groups compressed (RFC 5952), so one address always has one spelling.
export function formatIp(ip: Ip): string {
  if (ip.version === 4) {
    return [24n, 16n, 8n, 0n].map((s) => String((ip.value >> s) & 0xffn)).join('.');
  }
  const groups = Array.from({ length: 8 }, (_, i) => (ip.value >> BigInt(112 - 16 * i)) & 0xffffn);
  let best = { at: -1, len: 1 };
  for (let i = 0; i < 8;) {
    let j = i;
    while (j < 8 && groups[j] === 0n) j++;
    if (j - i > best.len) best = { at: i, len: j - i };
    i = j === i ? i + 1 : j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best.at < 0) return hex.join(':');
  const head = hex.slice(0, best.at).join(':');
  const tail = hex.slice(best.at + best.len).join(':');
  return `${head}::${tail}`;
}

// A mapped IPv6 range such as ::ffff:192.0.2.0/24 is read as IPv4, so its prefix counts IPv4 bits.
export interface Cidr {
  version: 4 | 6;
  network: bigint;
  prefix: number;
}

// Parses `192.0.2.0/24`, `2001:db8::/32` or a bare address (a single-address range).
export function parseCidr(s: string): Cidr {
  const [addr = '', prefixText, extra] = s.split('/');
  const ip = parseIp(addr);
  if (!ip || extra !== undefined) throw new DomainError('not an IP address or CIDR range');
  const bits = ip.version === 4 ? 32 : 128;
  const prefix = prefixText === undefined ? bits : Number(prefixText);
  if (prefixText !== undefined && !/^(?:0|[1-9]\d?\d?)$/.test(prefixText)) {
    throw new DomainError('not an IP address or CIDR range');
  }
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) {
    throw new DomainError(`CIDR prefix must be 0 to ${bits}`);
  }
  const mask = ((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix);
  if ((ip.value & mask) !== ip.value) {
    throw new DomainError('CIDR range has host bits set; use the network address');
  }
  return { version: ip.version, network: ip.value, prefix };
}

// `192.0.2.0/24`, `2001:db8::/32`: a range as parseCidr reads it back.
export const formatCidr = (c: Cidr) =>
  `${formatIp({ version: c.version, value: c.network })}/${c.prefix}`;

export function cidrContains(range: Cidr, ip: Ip): boolean {
  if (range.version !== ip.version) return false;
  const bits = range.version === 4 ? 32 : 128;
  const shift = BigInt(bits - range.prefix);
  return ip.value >> shift === range.network >> shift;
}
