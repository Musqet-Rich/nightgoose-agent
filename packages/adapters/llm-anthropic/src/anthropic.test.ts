import { describe, expect, it } from 'vite-plus/test';
import { anthropicProvider, LlmError } from './index.ts';

const KEY = 'sk-ant-not-a-real-key';
const request = { system: 'Explain.', user: '<alert>{}</alert>', maxOutputTokens: 100 };

// Recorded shapes of Anthropic's replies, with synthetic text.
const ok = {
  id: 'msg_01',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [
    { type: 'thinking', thinking: '' },
    { type: 'text', text: 'Many failed sign-ins from one IP.' },
  ],
  stop_reason: 'end_turn',
  usage: { input_tokens: 412, output_tokens: 57 },
};

function stub(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

describe('anthropicProvider', () => {
  it('sends one message with the key in its header, and returns the text and tokens', async () => {
    const s = stub(200, ok);
    const reply = await anthropicProvider({
      apiKey: KEY,
      model: 'claude-opus-5-5',
      fetch: s.fetch,
    }).complete(request);
    expect(reply).toEqual({
      text: 'Many failed sign-ins from one IP.',
      inputTokens: 412,
      outputTokens: 57,
    });
    const [call] = s.calls;
    expect(call?.url).toBe('https://api.anthropic.com/v1/messages');
    const headers = call?.init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe(KEY);
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(call?.init.redirect).toBe('error');
    expect(JSON.parse(call?.init.body as string)).toEqual({
      model: 'claude-opus-5-5',
      max_tokens: 100,
      system: 'Explain.',
      messages: [{ role: 'user', content: '<alert>{}</alert>' }],
      output_config: { effort: 'low' },
    });
    expect(call?.init.body).not.toContain('tools');
  });

  it('names what failed, never the key', async () => {
    const cases: [number, unknown, RegExp][] = [
      [
        401,
        { type: 'error', error: { type: 'authentication_error', message: `bad key ${KEY}` } },
        /HTTP 401 authentication_error$/,
      ],
      [429, { type: 'error', error: { type: 'rate_limit_error' } }, /HTTP 429 rate_limit_error$/],
      [500, 'not json', /HTTP 500$/],
      [400, { error: { type: `x ${KEY}` } }, /HTTP 400$/],
    ];
    for (const [status, body, message] of cases) {
      const s = stub(status, body);
      const failed = anthropicProvider({ apiKey: KEY, model: 'm', fetch: s.fetch }).complete(
        request,
      );
      await expect(failed).rejects.toThrow(message);
      await expect(failed).rejects.toThrow(
        expect.objectContaining({ message: expect.not.stringContaining(KEY) }),
      );
    }
  });

  it('counts the tokens of a refusal, an empty answer or one cut short', async () => {
    for (const body of [
      { ...ok, stop_reason: 'refusal', content: [] },
      { ...ok, stop_reason: 'max_tokens' },
      { ...ok, content: [{ type: 'text', text: '  ' }] },
    ]) {
      const s = stub(200, body);
      const e = await anthropicProvider({ apiKey: KEY, model: 'm', fetch: s.fetch })
        .complete(request)
        .catch((x: unknown) => x);
      expect(e).toBeInstanceOf(LlmError);
      expect(e).toMatchObject({ inputTokens: 412, outputTokens: 57 });
    }
  });

  it('drops the cause when Anthropic cannot be reached', async () => {
    const fetch = (async () => {
      throw new Error(`connect failed with ${KEY}`);
    }) as unknown as typeof globalThis.fetch;
    const e = (await anthropicProvider({ apiKey: KEY, model: 'm', fetch })
      .complete(request)
      .catch((x: unknown) => x)) as Error;
    expect(e.message).toBe('Anthropic did not answer');
    expect(e.cause).toBeUndefined();
  });
});
