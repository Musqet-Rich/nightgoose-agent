// The parts of Loki's HTTP API that nightgoose reads. Shared by the live reader and the test
// engine, so rules are tested the way they run.

const MAX_ERROR = 300;
const TIMEOUT_MS = 30_000;
// A query result larger than this is refused rather than held in memory.
export const MAX_RESULT_BYTES = 16 * 1024 * 1024;

export const nanos = (ms: number) => (BigInt(ms) * 1_000_000n).toString();

export type Call = (path: string, init?: RequestInit) => Promise<Response>;

// A fetch for one Loki base URL. Redirects are refused so headers such as a token never
// follow one elsewhere. With `failFast`, once Loki fails to answer every later call fails at
// once with the same error; the test engine uses it so a dead Loki does not cost a timeout per
// case. The live reader does not, so a network blip only costs one evaluation.
export function lokiCall(
  baseUrl: string,
  headers: Readonly<Record<string, string>> = {},
  failFast = false,
): Call {
  const url = baseUrl.replace(/\/+$/, '');
  let down: Error | undefined;
  return async (path, init = {}) => {
    if (down) throw down;
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    try {
      return await fetch(`${url}${path}`, {
        ...init,
        headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
        redirect: 'error',
        signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      });
    } catch (e) {
      // Node's fetch puts the reason (refused, timed out, a redirect) in the cause. Without one,
      // only the error's name is shown: a bad header's message would hold the token.
      const reason =
        e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.name) : 'unknown';
      const error = new Error(`Loki did not answer at ${url}: ${reason.slice(0, 200)}`, {
        cause: e,
      });
      if (failFast) down = error;
      throw error;
    }
  };
}

// Reads at most `max` bytes of a body, then stops.
async function readCapped(res: Response, max: number): Promise<{ text: string; cut: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: '', cut: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return { text: '', cut: true };
    }
  }
  return { text: Buffer.concat(chunks).toString('utf8'), cut: false };
}

export async function failure(res: Response, what: string): Promise<Error> {
  const reader = res.body?.getReader();
  const first = reader ? await reader.read() : undefined;
  await reader?.cancel();
  const body = first?.value ? Buffer.from(first.value).toString('utf8') : '';
  return new Error(`${what} (HTTP ${res.status}): ${body.trim().slice(0, MAX_ERROR)}`);
}

// Runs a metric query at one time. Each series it returns is one firing, and the series labels
// are its fields.
export async function instantQuery(
  call: Call,
  query: string,
  at: number,
  init: { headers?: Readonly<Record<string, string>>; signal?: AbortSignal } = {},
): Promise<Record<string, unknown>[]> {
  const params = new URLSearchParams({ query, time: nanos(at) });
  const res = await call(`/loki/api/v1/query?${params.toString()}`, {
    headers: { ...init.headers },
    ...(init.signal ? { signal: init.signal } : {}),
  });
  if (!res.ok) throw await failure(res, 'Loki refused the query');
  const { text, cut } = await readCapped(res, MAX_RESULT_BYTES);
  if (cut) throw new Error(`the query result is larger than ${MAX_RESULT_BYTES / 1024 / 1024} MiB`);
  let body: { data?: { resultType?: string; result?: unknown } };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error('Loki answered with something other than JSON');
  }
  if (body.data?.resultType !== 'vector' || !Array.isArray(body.data.result)) {
    throw new Error('the query must be a metric query that returns one value per series');
  }
  return body.data.result.map((s: unknown) => {
    const metric: unknown = typeof s === 'object' && s !== null && 'metric' in s ? s.metric : {};
    return typeof metric === 'object' && metric !== null ? (metric as Record<string, unknown>) : {};
  });
}

// Runs a log query over [from, to] and returns up to `limit` lines, newest first.
export async function rangeLines(
  call: Call,
  query: string,
  from: number,
  to: number,
  limit: number,
  init: { signal?: AbortSignal } = {},
): Promise<string[]> {
  const params = new URLSearchParams({
    query,
    start: nanos(from),
    end: nanos(to),
    limit: String(limit),
    direction: 'backward',
  });
  const res = await call(
    `/loki/api/v1/query_range?${params.toString()}`,
    init.signal ? { signal: init.signal } : {},
  );
  if (!res.ok) throw await failure(res, 'Loki refused the evidence query');
  const { text, cut } = await readCapped(res, MAX_RESULT_BYTES);
  if (cut)
    throw new Error(`the evidence result is larger than ${MAX_RESULT_BYTES / 1024 / 1024} MiB`);
  let body: { data?: { resultType?: string; result?: unknown } };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error('Loki answered with something other than JSON');
  }
  if (body.data?.resultType !== 'streams' || !Array.isArray(body.data.result)) {
    throw new Error('the evidence query must be a log query that returns lines');
  }
  // Each stream is sorted on its own, so lines from all streams are merged by time.
  const lines: { at: bigint; line: string }[] = [];
  for (const s of body.data.result as unknown[]) {
    const values: unknown = typeof s === 'object' && s !== null && 'values' in s ? s.values : [];
    if (!Array.isArray(values)) continue;
    for (const v of values as unknown[]) {
      if (!Array.isArray(v) || typeof v[0] !== 'string' || typeof v[1] !== 'string') continue;
      if (!/^\d{1,30}$/.test(v[0])) continue;
      lines.push({ at: BigInt(v[0]), line: v[1] });
    }
  }
  lines.sort((a, b) => (a.at > b.at ? -1 : a.at < b.at ? 1 : 0));
  return lines.slice(0, limit).map((l) => l.line);
}
