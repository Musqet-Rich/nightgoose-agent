import type { LlmProvider, LlmReply, LlmRequest } from '@nightgoose/core';

// LLM adapter for Anthropic's Messages API, on the Team's own API key (ADR 0002). One request,
// no tools and no streaming: the Analyst only reads and writes text. The key goes only in the
// x-api-key header and never into an error, so it cannot reach a log.

const MESSAGES = 'https://api.anthropic.com/v1/messages';
const VERSION = '2023-06-01';
const TIMEOUT_MS = 60_000;

export interface AnthropicOptions {
  apiKey: string;
  model: string;
  // Cuts a call short, as when the Agent stops.
  signal?: AbortSignal | undefined;
  // For tests; the platform's fetch otherwise.
  fetch?: typeof fetch;
}

// A failed call. `inputTokens` and `outputTokens` are what it still cost, for the budget.
export class LlmError extends Error {
  override name = 'LlmError';
  readonly inputTokens: number;
  readonly outputTokens: number;
  constructor(message: string, inputTokens = 0, outputTokens = 0) {
    super(message);
    this.inputTokens = inputTokens;
    this.outputTokens = outputTokens;
  }
}

interface Reply {
  content?: { type?: unknown; text?: unknown }[];
  stop_reason?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
}

const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

export function anthropicProvider(options: AnthropicOptions): LlmProvider {
  const call = options.fetch ?? fetch;
  return {
    async complete(request: LlmRequest): Promise<LlmReply> {
      const { signal } = options;
      let res: Response;
      try {
        res = await call(MESSAGES, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': options.apiKey,
            'anthropic-version': VERSION,
          },
          body: JSON.stringify({
            model: options.model,
            max_tokens: request.maxOutputTokens,
            system: request.system,
            messages: [{ role: 'user', content: request.user }],
            // Explaining one Alert needs little thought; less thinking costs less.
            output_config: { effort: 'low' },
          }),
          redirect: 'error',
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
            : AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        // The cause is dropped: it is no use without the request, and must not carry the key.
        throw new LlmError('Anthropic did not answer');
      }
      const body = (await res.json().catch(() => undefined)) as Reply | undefined;
      if (!res.ok) {
        const type = (body as { error?: { type?: unknown } } | undefined)?.error?.type;
        const code = typeof type === 'string' && /^[a-z_]{1,50}$/.test(type) ? type : '';
        throw new LlmError(
          `Anthropic refused the request: HTTP ${res.status}${code && ` ${code}`}`,
        );
      }
      const inputTokens = count(body?.usage?.input_tokens);
      const outputTokens = count(body?.usage?.output_tokens);
      if (body?.stop_reason === 'refusal') {
        throw new LlmError('Anthropic declined to answer', inputTokens, outputTokens);
      }
      if (body?.stop_reason === 'max_tokens') {
        throw new LlmError('Anthropic ran out of room before finishing', inputTokens, outputTokens);
      }
      const text = (body?.content ?? [])
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text as string)
        .join('');
      if (text.trim() === '') {
        throw new LlmError('Anthropic gave no text', inputTokens, outputTokens);
      }
      return { text, inputTokens, outputTokens };
    },
  };
}
