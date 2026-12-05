// Encodes samples as a Prometheus remote write request (protobuf, then snappy), the way the
// test engine writes a case's records to a throwaway Prometheus. Written here rather than
// taken from a library because it needs only four protobuf messages and snappy's
// uncompressed form, which every snappy reader accepts.

export interface Series {
  // Label names to values, the metric name as __name__.
  labels: Readonly<Record<string, string>>;
  // [time in milliseconds, value], oldest first.
  samples: readonly (readonly [number, number])[];
}

function varint(out: number[], n: bigint) {
  let v = BigInt.asUintN(64, n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
}

// A length-delimited field: a string, bytes or an embedded message.
function field(out: number[], number: number, bytes: ArrayLike<number>) {
  out.push((number << 3) | 2);
  varint(out, BigInt(bytes.length));
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i] ?? 0);
}

const utf8 = new TextEncoder();

function timeSeries(s: Series): number[] {
  const out: number[] = [];
  // Prometheus wants labels sorted by name.
  const names = Object.keys(s.labels).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const label: number[] = [];
    field(label, 1, utf8.encode(name));
    field(label, 2, utf8.encode(s.labels[name] ?? ''));
    field(out, 1, label);
  }
  const double = Buffer.alloc(8);
  for (const [at, value] of s.samples) {
    const sample: number[] = [(1 << 3) | 1];
    double.writeDoubleLE(value);
    sample.push(...double);
    sample.push(2 << 3);
    varint(sample, BigInt(at));
    field(out, 2, sample);
  }
  return out;
}

// Snappy's block format with one literal: the length, then the bytes as they are.
export function snappyLiteral(data: Uint8Array): Uint8Array {
  const head: number[] = [];
  varint(head, BigInt(data.length));
  if (data.length === 0) return new Uint8Array(head);
  const n = data.length - 1;
  head.push(63 << 2, n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
  return Buffer.concat([new Uint8Array(head), data]);
}

// A WriteRequest of the given series, before snappy.
export function writeRequest(series: readonly Series[]): Uint8Array {
  const out: number[] = [];
  for (const s of series) field(out, 1, timeSeries(s));
  return new Uint8Array(out);
}
