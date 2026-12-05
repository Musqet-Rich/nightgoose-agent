import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { LANGUAGE, MAX_SAMPLES, prometheusTestEngine, series } from './test-engine.ts';
import { dockerError, testPrometheus, type TestPrometheusHandle } from './testing.ts';

const ok = { metric: 'up', labels: { instance: 'web-1' }, at: '2026-11-14T10:00:00Z', value: 1 };

describe('prometheusTestEngine input', () => {
  // Bad input is refused before a Prometheus is asked for.
  const engine = prometheusTestEngine({ withEmpty: () => Promise.reject(new Error('not needed')) });

  it('handles PromQL', () => {
    expect(engine.language).toBe(LANGUAGE);
    expect(LANGUAGE).toBe('promql');
  });

  it.each([
    ['not a mapping', 'up 1', /must be a mapping/],
    ['an unknown field', { ...ok, help: 'x' }, /unknown field help/],
    ['a bad metric name', { ...ok, metric: 'up-time' }, /metric name/],
    ['a local time', { ...ok, at: '2026-11-14T10:00:00' }, /UTC time/],
    ['a value that is text', { ...ok, value: '1' }, /value must be a number/],
    ['a label with a bad name', { ...ok, labels: { 'a-b': 'x' } }, /label names/],
    ['a label setting the metric name', { ...ok, labels: { __name__: 'x' } }, /start with __/],
    ['a label that is a number', { ...ok, labels: { a: 1 } }, /label names/],
    ['times without every_minutes', { ...ok, times: 3 }, /go together/],
    ['too many times', { ...ok, times: 10_001, every_minutes: 1 }, /times must be/],
    ['every_minutes of zero', { ...ok, times: 2, every_minutes: 0 }, /every_minutes must be/],
  ])('refuses a record that is %s', async (_, record, message) => {
    await expect(engine.run('up', 0, [ok, record])).rejects.toThrow(
      new RegExp(`input\\[1\\]: .*${message.source}`),
    );
  });

  it('refuses two values for one series at one time', async () => {
    await expect(engine.run('up', 0, [ok, { ...ok, value: 0 }])).rejects.toThrow(
      /input\[1\]: a second value for the same series at 2026-11-14T10:00:00.000Z/,
    );
  });

  it('refuses more samples than one case may write', async () => {
    const many = Array.from({ length: 11 }, (_, i) => ({
      ...ok,
      labels: { instance: `web-${i}` },
      every_minutes: 1,
      times: MAX_SAMPLES / 10,
    }));
    await expect(engine.run('up', 0, many)).rejects.toThrow(/more than 100000 samples/);
  });

  it('repeats a value every_minutes apart', () => {
    expect(series([{ ...ok, every_minutes: 60, times: 3 }])).toEqual([
      {
        labels: { instance: 'web-1', __name__: 'up' },
        samples: [
          [Date.UTC(2026, 10, 14, 10), 1],
          [Date.UTC(2026, 10, 14, 11), 1],
          [Date.UTC(2026, 10, 14, 12), 1],
        ],
      },
    ]);
  });
});

describe('dockerError', () => {
  it('names the reason Docker gave', () => {
    const e = Object.assign(new Error('failed'), {
      stderr: "docker: Cannot connect to the Docker daemon.\nSee 'docker run --help'.\n",
    });
    expect(dockerError(e).message).toBe(
      'Docker could not start the test Prometheus: docker: Cannot connect to the Docker daemon.',
    );
  });

  it('says Docker is needed when it is missing', () => {
    const e = Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
    expect(dockerError(e).message).toMatch(/Docker is needed/);
  });
});

describe('prometheusTestEngine on Prometheus', () => {
  let prometheus: TestPrometheusHandle;
  beforeAll(() => {
    prometheus = testPrometheus();
  });
  afterAll(async () => {
    await prometheus?.stop();
  });
  const AT = Date.UTC(2026, 10, 18, 10);
  // Hourly to AT.
  const hourly = (instance: string, value: number, times = 97) => ({
    metric: 'apt_upgrades_pending',
    labels: { instance },
    at: '2026-11-14T10:00:00Z',
    value,
    every_minutes: 60,
    times,
  });

  it('fires once per series the query returns, with its labels', async () => {
    const engine = prometheusTestEngine(prometheus);
    const firings = await engine.run('min_over_time(apt_upgrades_pending[3d]) > 0', AT, [
      hourly('web-1', 4),
      hourly('web-2', 0),
      // Gone quiet more than three days ago.
      hourly('web-3', 2, 10),
    ]);
    expect(firings).toEqual([{ instance: 'web-1' }]);
  }, 180_000);

  it('gives each case an empty Prometheus, even cases of two engines run at once', async () => {
    const engine = prometheusTestEngine(prometheus);
    const other = prometheusTestEngine(prometheus);
    const [a, b] = await Promise.all([
      engine.run('count by (instance) (apt_upgrades_pending)', AT, [hourly('web-1', 1)]),
      other.run('count by (instance) (apt_upgrades_pending)', AT, [hourly('web-2', 1)]),
    ]);
    expect(a).toEqual([{ instance: 'web-1' }]);
    expect(b).toEqual([{ instance: 'web-2' }]);
    expect(await engine.run('count(apt_upgrades_pending) or vector(0)', AT, [])).toEqual([{}]);
  }, 60_000);

  it('takes samples years apart, in any order', async () => {
    const engine = prometheusTestEngine(prometheus);
    const old = { ...ok, at: '2020-01-01T00:00:00Z' };
    const late = { ...ok, at: '2026-11-14T10:00:00Z', labels: { instance: 'web-2' } };
    expect(await engine.run('up', Date.UTC(2020, 0, 1, 0, 1), [late, old])).toEqual([
      { __name__: 'up', instance: 'web-1' },
    ]);
  }, 60_000);

  it('refuses samples in the future, as Prometheus does', async () => {
    const engine = prometheusTestEngine(prometheus);
    const future = {
      ...ok,
      at: new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z'),
    };
    await expect(engine.run('up', 0, [future])).rejects.toThrow(/too far in the future/);
  }, 60_000);

  it('reports a query Prometheus refuses', async () => {
    const engine = prometheusTestEngine(prometheus);
    await expect(engine.run('sum(', AT, [])).rejects.toThrow(
      /Prometheus refused the query \(HTTP 400\)/,
    );
    await expect(engine.run('1 + 1', AT, [])).rejects.toThrow(/instant vector/);
  }, 60_000);
});
