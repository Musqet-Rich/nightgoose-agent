import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vite-plus/test';
import { LANGUAGE, lokiTestEngine } from './test-engine.ts';
import { dockerError } from './testing.ts';

// Bad input is refused before any request, so no Loki is needed here; apps/agent tests the
// engine against a real one.
const engine = lokiTestEngine('http://127.0.0.1:9');
const ok = { at: '2026-11-14T10:01:00Z', labels: { app: 'api' }, line: 'x' };

describe('lokiTestEngine input', () => {
  it('handles LogQL', () => {
    expect(engine.language).toBe(LANGUAGE);
    expect(LANGUAGE).toBe('logql');
  });

  it.each([
    ['not a mapping', 'line', /must be a mapping/],
    ['a list', [ok], /must be a mapping/],
    ['an unknown field', { ...ok, level: 'info' }, /unknown field level/],
    ['a local time', { ...ok, at: '2026-11-14T10:01:00' }, /UTC time/],
    ['an impossible time', { ...ok, at: '2026-02-30T10:00:00Z' }, /UTC time/],
    ['a non-text line', { ...ok, line: 5 }, /line must be text/],
    ['no labels', { ...ok, labels: {} }, /at least one label/],
    ['a bad label name', { ...ok, labels: { 'app-name': 'api' } }, /label names/],
    ['a non-text label', { ...ok, labels: { app: 1 } }, /label names/],
    ['labels as a list', { ...ok, labels: ['app'] }, /label names/],
  ])('refuses a record that is %s', async (_, record, message) => {
    await expect(engine.run('sum(rate({app="api"}[5m]))', 0, [ok, record])).rejects.toThrow(
      new RegExp(`input\\[1\\]: .*${message.source}`),
    );
  });
});

describe('lokiTestEngine shared-store check', () => {
  it.each([200, 404, 503])(
    'refuses a Loki that answers %s without a tenant header',
    async (status) => {
      // Stands in for a Loki started without -auth.enabled=true: every request succeeds.
      let requests = 0;
      const server = createServer((_, res) => {
        requests++;
        res.statusCode = status;
        res.end('{"status":"success","data":[]}');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address() as AddressInfo;
      try {
        const shared = lokiTestEngine(`http://127.0.0.1:${port}/`);
        await expect(shared.run('sum(rate({app="api"}[5m]))', 0, [ok])).rejects.toThrow(
          /without a tenant header \(HTTP 401\), got HTTP \d+/,
        );
        await expect(shared.run('sum(rate({app="api"}[5m]))', 0, [])).rejects.toThrow(
          /without a tenant header \(HTTP 401\), got HTTP \d+/,
        );
        expect(requests).toBe(1);
      } finally {
        server.close();
      }
    },
  );
});

describe('lokiTestEngine when Loki does not answer', () => {
  it('fails later cases at once with the same error', async () => {
    // Port 9 (discard) has no listener, so the first request fails to connect.
    const down = lokiTestEngine('http://127.0.0.1:9');
    const first = await down.run('sum(rate({app="api"}[5m]))', 0, []).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toMatch(/Loki did not answer at http:\/\/127\.0\.0\.1:9/);
    await expect(down.run('sum(rate({app="api"}[5m]))', 0, [])).rejects.toBe(first);
  });
});

describe('dockerError', () => {
  const failed = (stderr: string) => Object.assign(new Error('Command failed'), { stderr });

  it('quotes the reason, not the help hint', () => {
    const e = failed(
      "docker: Cannot connect to the Docker daemon at unix:///nonexistent.sock. Is the docker daemon running?\n\nRun 'docker run --help' for more information\nSee 'docker run --help'.\n",
    );
    expect(dockerError(e).message).toBe(
      'Docker could not start the test Loki: docker: Cannot connect to the Docker daemon at unix:///nonexistent.sock. Is the docker daemon running?',
    );
  });

  it('falls back to the last line that is not the hint', () => {
    expect(dockerError(failed("something broke\nSee 'docker run --help'.")).message).toBe(
      'Docker could not start the test Loki: something broke',
    );
  });

  it('explains a missing Docker', () => {
    const e = Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
    expect(dockerError(e).message).toMatch(/Docker is needed/);
  });
});
