import { describe, expect, it } from 'vite-plus/test';
import { DomainError, text } from './values.ts';
import { connector, source } from './source.ts';
import { DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS, team } from './team.ts';
import { detectionRule, MAX_GROUP_BY, MAX_NEXT_STEPS, ruleId, severityRank } from './rule.ts';

describe('text', () => {
  it('accepts a short single-line string', () => {
    expect(text('Acme', 'name')).toBe('Acme');
    expect(text('x'.repeat(200), 'name')).toHaveLength(200);
  });

  it.each([
    ['blank', ''],
    ['whitespace only', '   '],
    ['too long', 'x'.repeat(201)],
    ['newline', 'a\nb'],
    ['carriage return', 'a\rb'],
    ['tab', 'a\tb'],
    ['NUL', 'a\u0000b'],
    ['DEL', 'a\u007fb'],
    ['C1 control', 'a\u0085b'],
    ['half a surrogate pair', 'a\udc00b'],
    ['a high surrogate at the end', 'a\ud800'],
    ['line separator', 'a b'],
    ['paragraph separator', 'a b'],
  ])('refuses %s', (_, value) => {
    expect(() => text(value, 'name')).toThrow(DomainError);
  });

  it('honours a custom maximum', () => {
    expect(text('x'.repeat(500), 'v', 500)).toHaveLength(500);
    expect(() => text('x'.repeat(501), 'v', 500)).toThrow(DomainError);
  });

  it('never echoes the value in the error', () => {
    const secret = 'token=abc123\n';
    expect(() => text(secret, 'name')).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('abc123') }),
    );
  });

  it('names the error', () => {
    expect(new DomainError('x').name).toBe('DomainError');
  });
});

describe('team', () => {
  it('defaults retention', () => {
    expect(team({ id: 't1', name: 'Acme' })).toEqual({
      id: 't1',
      name: 'Acme',
      retentionDays: DEFAULT_RETENTION_DAYS,
    });
  });

  it('accepts retention from 1 to the maximum', () => {
    expect(team({ id: 't1', name: 'A', retentionDays: 1 }).retentionDays).toBe(1);
    expect(team({ id: 't1', name: 'A', retentionDays: MAX_RETENTION_DAYS }).retentionDays).toBe(
      MAX_RETENTION_DAYS,
    );
  });

  it.each([0, -1, 1.5, MAX_RETENTION_DAYS + 1, Number.NaN, Infinity])(
    'refuses retention %s',
    (retentionDays) => {
      expect(() => team({ id: 't1', name: 'A', retentionDays })).toThrow(DomainError);
    },
  );

  it('refuses a blank ID or name', () => {
    expect(() => team({ id: '', name: 'A' })).toThrow(DomainError);
    expect(() => team({ id: 't1', name: ' ' })).toThrow(DomainError);
  });
});

describe('source and connector', () => {
  const base = { id: 's1', teamId: 't1', name: 'Logs', kind: 'logs', adapter: 'source-logstore' };

  it('builds a Source', () => {
    expect(source(base)).toEqual(base);
  });

  it.each(['logs', 'metrics', 'errors'])('accepts kind %s', (kind) => {
    expect(source({ ...base, kind }).kind).toBe(kind);
  });

  it('refuses an unknown kind', () => {
    expect(() => source({ ...base, kind: 'traces' })).toThrow(DomainError);
  });

  it.each(['source-a', 'source-cloud-watch', 'source-x2'])('accepts adapter %s', (adapter) => {
    expect(source({ ...base, adapter }).adapter).toBe(adapter);
  });

  it.each([
    'logstore',
    'chat-room',
    'source-',
    'source-Logs',
    'source--a',
    'source-a-',
    '../source-a',
  ])('refuses adapter %s', (adapter) => {
    expect(() => source({ ...base, adapter })).toThrow(DomainError);
  });

  it('refuses a blank Team ID', () => {
    expect(() => source({ ...base, teamId: '' })).toThrow(DomainError);
  });

  it('gives a Connector the Team and ID of its Source', () => {
    const s = source({ ...base, teamId: 'team-b', id: 'src-9' });
    expect(connector({ id: 'c1', name: 'Prod logs' }, s)).toEqual({
      id: 'c1',
      teamId: 'team-b',
      sourceId: 'src-9',
      name: 'Prod logs',
    });
  });

  it('refuses a blank Connector name', () => {
    expect(() => connector({ id: 'c1', name: '' }, source(base))).toThrow(DomainError);
  });
});

describe('detectionRule', () => {
  const base = {
    id: 'ssh-brute-force',
    name: 'SSH brute force',
    severity: 'high',
    groupBy: ['ip'],
    nextSteps: ['Block the IP'],
  };

  it('defaults the dedupe window to 60 minutes', () => {
    expect(detectionRule(base)).toEqual({ ...base, dedupeWindowMs: 3_600_000 });
  });

  it('copies groupBy so later changes to the input do not leak in', () => {
    const groupBy = ['ip'];
    const rule = detectionRule({ ...base, groupBy });
    groupBy.push('account');
    expect(rule.groupBy).toEqual(['ip']);
  });

  it.each([0, 1, 7 * 24 * 60])('accepts a window of %s minutes', (m) => {
    expect(detectionRule({ ...base, dedupeWindowMinutes: m }).dedupeWindowMs).toBe(m * 60_000);
  });

  it.each([-1, 0.5, 7 * 24 * 60 + 1, Number.NaN])('refuses a window of %s minutes', (m) => {
    expect(() => detectionRule({ ...base, dedupeWindowMinutes: m })).toThrow(DomainError);
  });

  it.each(['SSH', 'ssh_brute', '-ssh', 'ssh-', 'ssh--x', '', 'a'.repeat(101)])(
    'refuses rule ID %j',
    (id) => {
      expect(() => detectionRule({ ...base, id })).toThrow(DomainError);
    },
  );

  it('checks a bare rule ID the same way', () => {
    expect(ruleId('failed-sign-in-spike')).toBe('failed-sign-in-spike');
    expect(() => ruleId('Rule One')).toThrow(DomainError);
  });

  it('accepts a 64 character grouping field', () => {
    expect(detectionRule({ ...base, groupBy: ['a'.repeat(64)] }).groupBy).toEqual(['a'.repeat(64)]);
  });

  it('accepts a 100 character rule ID', () => {
    expect(detectionRule({ ...base, id: 'a'.repeat(100) }).id).toHaveLength(100);
  });

  it('refuses an unknown severity', () => {
    expect(() => detectionRule({ ...base, severity: 'urgent' })).toThrow(DomainError);
  });

  it.each([
    [[]],
    [['IP']],
    [['1ip']],
    [['user-name']],
    [['__proto__']],
    [['ip', 'ip']],
    [['a'.repeat(65)]],
  ])('refuses groupBy %j', (groupBy) => {
    expect(() => detectionRule({ ...base, groupBy })).toThrow(DomainError);
  });

  it('caps groupBy fields and next steps', () => {
    const fields = Array.from({ length: MAX_GROUP_BY + 1 }, (_, i) => `f${i}`);
    expect(detectionRule({ ...base, groupBy: fields.slice(1) }).groupBy).toHaveLength(MAX_GROUP_BY);
    expect(() => detectionRule({ ...base, groupBy: fields })).toThrow(DomainError);
    const steps = Array.from({ length: MAX_NEXT_STEPS + 1 }, () => 'Look');
    expect(detectionRule({ ...base, nextSteps: steps.slice(1) }).nextSteps).toHaveLength(
      MAX_NEXT_STEPS,
    );
    expect(() => detectionRule({ ...base, nextSteps: steps })).toThrow(DomainError);
  });

  it('refuses a rule with no next step, or a bad one', () => {
    expect(() => detectionRule({ ...base, nextSteps: [] })).toThrow(DomainError);
    expect(() => detectionRule({ ...base, nextSteps: ['x'.repeat(501)] })).toThrow(DomainError);
    expect(() => detectionRule({ ...base, nextSteps: ['a\nb'] })).toThrow(DomainError);
  });

  it('ranks severities in order', () => {
    expect(
      ['critical', 'low', 'high', 'medium'].sort(
        (a, b) => severityRank(a as never) - severityRank(b as never),
      ),
    ).toEqual(['low', 'medium', 'high', 'critical']);
  });
});
