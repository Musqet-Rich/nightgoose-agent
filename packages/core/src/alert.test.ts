import { describe, expect, it } from 'vite-plus/test';
import {
  alert,
  alertKey,
  dismissalReason,
  DEFAULT_GROUP_GAP_MS,
  groupAlerts,
  isDuplicate,
  keyValue,
  MAX_KEY_VALUE,
  type Alert,
} from './alert.ts';
import { DomainError } from './values.ts';
import { detectionRule, type RuleId } from './rule.ts';
import type { TeamId } from './team.ts';

const MIN = 60_000;
const rule = detectionRule({
  id: 'login-spray',
  name: 'Login spray',
  severity: 'medium',
  groupBy: ['ip', 'account'],
  dedupeWindowMinutes: 10,
  nextSteps: ['Check the account'],
});
const fire = (
  id: string,
  firedAt: number,
  fields: Record<string, unknown> = { ip: '192.0.2.1', account: 'alice' },
  teamId = 't1',
  r = rule,
) => alert({ id, teamId, firedAt, fields }, r);

describe('alert', () => {
  it('keeps only the groupBy fields and copies rule details', () => {
    const a = fire('a1', 1000, { ip: '192.0.2.1', account: 'alice', path: '/login' });
    expect(a).toEqual({
      id: 'a1',
      teamId: 't1',
      ruleId: 'login-spray',
      ruleName: 'Login spray',
      severity: 'medium',
      firedAt: 1000,
      keys: { ip: '192.0.2.1', account: 'alice' },
      key: alertKey('t1' as TeamId, 'login-spray' as RuleId, { ip: '192.0.2.1', account: 'alice' }),
      nextSteps: ['Check the account'],
      evidence: [],
    });
  });

  it('raises an Alert whatever the attacker puts in a grouping field', () => {
    for (const account of [
      '',
      ' ',
      'admin\t',
      'a\nb',
      '\u0000',
      'x'.repeat(10_000),
      42,
      null,
      {},
    ]) {
      expect(fire('a1', 0, { ip: '192.0.2.1', account }).ruleId).toBe('login-spray');
    }
    expect(fire('a1', 0, { ip: '192.0.2.1' }).keys.account).toBe('');
  });

  it('does not read a groupBy field from the prototype', () => {
    const r = detectionRule({ ...ruleInput(), groupBy: ['constructor'] });
    expect(alert({ id: 'a1', teamId: 't1', firedAt: 0, fields: {} }, r).keys).toEqual({
      constructor: '',
    });
  });

  it('groups the spellings of one IP together', () => {
    const spellings = ['2001:DB8::1', '2001:db8:0:0:0:0:0:1', '2001:0db8::0001'];
    const keys = new Set(spellings.map((ip) => fire('a', 0, { ip, account: 'x' }).key));
    expect(keys.size).toBe(1);
    expect(fire('a', 0, { ip: '::ffff:192.0.2.1', account: 'x' }).key).toBe(
      fire('a', 0, { ip: '192.0.2.1', account: 'x' }).key,
    );
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2])('refuses firedAt %s', (t) => {
    expect(() => fire('a1', t)).toThrow(DomainError);
  });

  it('refuses a blank Alert or Team ID', () => {
    expect(() => fire('', 0)).toThrow(DomainError);
    expect(() => fire('a1', 0, undefined, '')).toThrow(DomainError);
  });
});

function ruleInput() {
  return { id: 'r', name: 'R', severity: 'low', groupBy: ['ip'], nextSteps: ['Look'] };
}

describe('keyValue', () => {
  it('keeps ordinary text as it is', () => {
    expect(keyValue('account', 'alice@example.com')).toBe('alice@example.com');
    expect(keyValue('account', 'Zoë 🦢')).toBe('Zoë 🦢');
  });

  it('writes control characters as visible escapes', () => {
    expect(keyValue('account', 'a\tb\nc\u0085\u2028')).toBe('a\\u{9}b\\u{a}c\\u{85}\\u{2028}');
  });

  it('writes zero-width and direction characters as visible escapes', () => {
    expect(keyValue('account', 'evil\u202Ex\u200By\uFEFF')).toBe(
      'evil\\u{202e}x\\u{200b}y\\u{feff}',
    );
  });

  it('writes half a surrogate pair as a visible escape, keeping whole pairs', () => {
    expect(keyValue('account', '\udc00a\ud83d😀')).toBe('\\u{dc00}a\\u{d83d}😀');
  });

  it('never cuts an escape in half', () => {
    expect(keyValue('account', `${'x'.repeat(MAX_KEY_VALUE - 2)}\t`)).toBe(
      `${'x'.repeat(MAX_KEY_VALUE - 2)}[+5 more]`,
    );
  });

  it('keeps distinct control characters distinct', () => {
    expect(keyValue('account', 'a\tb')).not.toBe(keyValue('account', 'a\nb'));
  });

  it('turns other values into text', () => {
    expect(keyValue('n', 42)).toBe('42');
    expect(keyValue('n', true)).toBe('true');
    expect(keyValue('n', 10n)).toBe('10');
    expect(keyValue('n', null)).toBe('');
    expect(keyValue('n', undefined)).toBe('');
    expect(keyValue('n', { a: [1] })).toBe('{"a":[1]}');
    expect(keyValue('n', { big: 1n })).toBe('[unreadable value]');
  });

  it('cuts a long value short and notes how much was cut', () => {
    const long = keyValue('account', 'x'.repeat(MAX_KEY_VALUE + 7));
    expect(long).toBe(`${'x'.repeat(MAX_KEY_VALUE)}[+7 more]`);
    expect(keyValue('account', 'x'.repeat(MAX_KEY_VALUE))).toBe('x'.repeat(MAX_KEY_VALUE));
  });

  it('never splits a surrogate pair when cutting', () => {
    const v = keyValue('account', `${'x'.repeat(MAX_KEY_VALUE - 1)}🦢🦢`);
    expect(v).toBe(`${'x'.repeat(MAX_KEY_VALUE - 1)}[+4 more]`);
  });

  it('canonicalises only the ip field, and only when it parses', () => {
    expect(keyValue('ip', '2001:DB8::0:1')).toBe('2001:db8::1');
    expect(keyValue('account', '2001:DB8::0:1')).toBe('2001:DB8::0:1');
    expect(keyValue('ip', 'not-an-ip')).toBe('not-an-ip');
  });
});

describe('alertKey', () => {
  const t = 't1' as TeamId;
  const r = 'r' as RuleId;

  it('ignores field order', () => {
    expect(alertKey(t, r, { a: '1', b: '2' })).toBe(alertKey(t, r, { b: '2', a: '1' }));
  });

  it('differs by Team, rule and every value', () => {
    const k = alertKey(t, r, { ip: '1' });
    expect(alertKey('t2' as TeamId, r, { ip: '1' })).not.toBe(k);
    expect(alertKey(t, 'r2' as RuleId, { ip: '1' })).not.toBe(k);
    expect(alertKey(t, r, { ip: '2' })).not.toBe(k);
    expect(alertKey(t, r, { addr: '1' })).not.toBe(k);
  });

  it('cannot be forged by a value that contains separators', () => {
    // A naive join on "|" or ":" would make these pairs collide.
    expect(alertKey(t, r, { a: 'x|b|y' })).not.toBe(alertKey(t, r, { a: 'x', b: 'y' }));
    expect(alertKey(t, r, { a: 'x","b","y' })).not.toBe(alertKey(t, r, { a: 'x', b: 'y' }));
    expect(alertKey(t, r, { a: 'x"],["b","y' })).not.toBe(alertKey(t, r, { a: 'x', b: 'y' }));
    expect(alertKey('t1","r' as TeamId, 'x' as RuleId, {})).not.toBe(
      alertKey(t, 'r","x' as RuleId, {}),
    );
  });
});

describe('isDuplicate', () => {
  const w = 10 * MIN;

  it('is never a duplicate with no earlier Alert', () => {
    expect(isDuplicate(undefined, 0, rule)).toBe(false);
  });

  it('is a duplicate inside the window and not at its end', () => {
    expect(isDuplicate(0, 0, rule)).toBe(true);
    expect(isDuplicate(0, w - 1, rule)).toBe(true);
    expect(isDuplicate(0, w, rule)).toBe(false);
  });

  it('treats a late firing timed before the last Alert by its distance', () => {
    expect(isDuplicate(w, 1, rule)).toBe(true);
    expect(isDuplicate(w, 0, rule)).toBe(false);
  });

  it('never dedupes with a zero window', () => {
    const r = detectionRule({ ...ruleInput(), dedupeWindowMinutes: 0 });
    expect(isDuplicate(5, 5, r)).toBe(false);
  });
});

describe('groupAlerts', () => {
  const ids = (gs: { alerts: readonly Alert[] }[]) => gs.map((g) => g.alerts.map((a) => a.id));

  it('groups Alerts with the same key and orders groups by first Alert', () => {
    const groups = groupAlerts([
      fire('b2', 3000, { ip: '192.0.2.2', account: 'bob' }),
      fire('a2', 2000),
      fire('b1', 1500, { ip: '192.0.2.2', account: 'bob' }),
      fire('a1', 1000),
    ]);
    expect(ids(groups)).toEqual([
      ['a1', 'a2'],
      ['b1', 'b2'],
    ]);
    expect(groups[0]).toMatchObject({
      teamId: 't1',
      ruleId: 'login-spray',
      keys: { ip: '192.0.2.1', account: 'alice' },
      firstAt: 1000,
      lastAt: 2000,
    });
  });

  it('never groups across Teams', () => {
    const groups = groupAlerts([fire('a1', 0, undefined, 't1'), fire('a2', 1, undefined, 't2')]);
    expect(ids(groups)).toEqual([['a1'], ['a2']]);
    expect(groups.map((g) => g.teamId)).toEqual(['t1', 't2']);
  });

  it('never groups across rules with the same key values', () => {
    const other = detectionRule({ ...ruleInput(), id: 'other', groupBy: ['ip', 'account'] });
    expect(ids(groupAlerts([fire('a1', 0), fire('a2', 1, undefined, 't1', other)]))).toEqual([
      ['a1'],
      ['a2'],
    ]);
  });

  it('starts a new group after a quiet spell longer than the gap', () => {
    const g = DEFAULT_GROUP_GAP_MS;
    expect(ids(groupAlerts([fire('a1', 0), fire('a2', g), fire('a3', 2 * g + 1)]))).toEqual([
      ['a1', 'a2'],
      ['a3'],
    ]);
  });

  it('measures the gap from the latest Alert, not the first', () => {
    expect(ids(groupAlerts([fire('a1', 0), fire('a2', 50), fire('a3', 100)], 60))).toEqual([
      ['a1', 'a2', 'a3'],
    ]);
  });

  it('takes the highest severity in the group', () => {
    const crit = detectionRule({
      ...ruleInput(),
      id: 'login-spray',
      severity: 'critical',
      groupBy: ['ip', 'account'],
    });
    const groups = groupAlerts([
      fire('a1', 0),
      fire('a2', 1, undefined, 't1', crit),
      fire('a3', 2),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.severity).toBe('critical');
  });

  it('orders Alerts at the same time by ID, whatever the input order', () => {
    const a = fire('a', 5);
    const b = fire('b', 5);
    expect(ids(groupAlerts([b, a]))).toEqual([['a', 'b']]);
    expect(ids(groupAlerts([a, b]))).toEqual([['a', 'b']]);
  });

  it.each([-1, 1.5, Number.NaN, Infinity])('refuses a gap of %s', (gap) => {
    expect(() => groupAlerts([], gap)).toThrow(DomainError);
  });

  it('with a zero gap groups only Alerts at the same moment', () => {
    expect(ids(groupAlerts([fire('a1', 0), fire('a2', 0), fire('a3', 1)], 0))).toEqual([
      ['a1', 'a2'],
      ['a3'],
    ]);
  });

  it('returns nothing for no Alerts and does not change its input', () => {
    expect(groupAlerts([])).toEqual([]);
    const input = [fire('a2', 2), fire('a1', 1)];
    groupAlerts(input);
    expect(input.map((a) => a.id)).toEqual(['a2', 'a1']);
  });
});

describe('dismissalReason', () => {
  it('keeps one line of up to 500 characters, trimmed', () => {
    expect(dismissalReason('  Our own load test.  ')).toBe('Our own load test.');
    expect(dismissalReason('x'.repeat(500))).toHaveLength(500);
  });
  it('refuses a blank, long or multi-line reason', () => {
    for (const bad of ['', '   ', 'x'.repeat(501), 'one\ntwo', 'tab\u0007']) {
      expect(() => dismissalReason(bad)).toThrow(DomainError);
    }
  });
});
