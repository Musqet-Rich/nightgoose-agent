// The part of Prometheus's HTTP API that nightgoose reads. Shared by the live reader and the
// test engine, so rules are tested the way they run.

const MAX_ERROR = 300;
const TIMEOUT_MS = 30_000;
// A query result larger than this is refused rather than held in memory.
export const MAX_RESULT_BYTES = 16 * 1024 * 1024;

export type Call = (path: string, init?: RequestInit) => Promise<Response>;

// A fetch for one Prometheus base URL. Redirects are refused so headers such as a token never
// follow one elsewhere.
export function prometheusCall(
  baseUrl: string,
  headers: Readonly<Record<string, string>> = {},
): Call {
  const url = baseUrl.replace(/\/+$/, '');
  return async (path, init = {}) => {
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
      throw new Error(`Prometheus did not answer at ${url}: ${reason.slice(0, 200)}`, {
        cause: e,
      });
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

// Prometheus takes times in seconds; a rule's times are whole milliseconds.
export const seconds = (ms: number) => (ms / 1000).toFixed(3);

// Runs an instant query at one time. Each series it returns is one firing, and the series
// labels are its fields.
export async function instantQuery(
  call: Call,
  query: string,
  at: number,
  init: { signal?: AbortSignal } = {},
): Promise<Record<string, unknown>[]> {
  const params = new URLSearchParams({ query, time: seconds(at) });
  const res = await call(
    `/api/v1/query?${params.toString()}`,
    init.signal ? { signal: init.signal } : {},
  );
  if (!res.ok) throw await failure(res, 'Prometheus refused the query');
  const { text, cut } = await readCapped(res, MAX_RESULT_BYTES);
  if (cut) throw new Error(`the query result is larger than ${MAX_RESULT_BYTES / 1024 / 1024} MiB`);
  let body: { data?: { resultType?: string; result?: unknown } };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error('Prometheus answered with something other than JSON');
  }
  if (body.data?.resultType !== 'vector' || !Array.isArray(body.data.result)) {
    throw new Error('the query must be an instant vector query that returns one value per series');
  }
  return body.data.result.map((s: unknown) => {
    const metric: unknown = typeof s === 'object' && s !== null && 'metric' in s ? s.metric : {};
    return typeof metric === 'object' && metric !== null ? (metric as Record<string, unknown>) : {};
  });
}
