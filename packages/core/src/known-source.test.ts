import { describe, expect, it } from 'vite-plus/test';
import { alert, groupAlerts } from './alert.ts';
import { DomainError } from './values.ts';
import {
  isOwnTraffic,
  knownSource,
  knownSourcesFor,
  knownSourceValue,
  matchingKnownSources,
  WIDEST_PREFIX,
} from './known-source.ts';
import { detectionRule } from './rule.ts';
import { teamId } from './team.ts';

const byIp = detectionRule({
  id: 'ssh-brute-force',
  name: 'SSH brute force',
  severity: 'high',
  groupBy: ['ip'],
  nextSteps: ['Block the IP'],
});
const byAccount = detectionRule({ ...byIp, id: 'mass-download', groupBy: ['account'] });
const byNeither = detectionRule({ ...byIp, id: 'odd-path', groupBy: ['path'] });

const ipAlert = (value: string, teamId = 't1', firedAt = 0) =>
  alert({ id: `a-${value}-${firedAt}`, teamId, firedAt, fields: { ip: value } }, byIp);
const accountAlert = (value: string, teamId = 't1') =>
  alert({ id: `a-${value}`, teamId, firedAt: 0, fields: { account: value } }, byAccount);

const ks = (kind: string, value: string, teamId = 't1') =>
  knownSource({ id: `k-${value}`, teamId, label: 'Office', kind, value });

describe('knownSource', () => {
  it('builds IP and account Known Sources', () => {
    expect(ks('ip', '192.0.2.0/24')).toMatchObject({
      kind: 'ip',
      teamId: 't1',
      range: { version: 4, prefix: 24 },
    });
    expect(ks('account', 'deploy-bot')).toMatchObject({ kind: 'account', account: 'deploy-bot' });
  });

  it('accepts ranges up to the widest prefix and refuses wider', () => {
    expect(ks('ip', `10.1.0.0/${WIDEST_PREFIX[4]}`).kind).toBe('ip');
    expect(ks('ip', `2001:db8::/${WIDEST_PREFIX[6]}`).kind).toBe('ip');
    expect(() => ks('ip', '10.0.0.0/15')).toThrow(DomainError);
    expect(() => ks('ip', '0.0.0.0/0')).toThrow(DomainError);
    expect(() => ks('ip', '2001:db8::/47')).toThrow(DomainError);
    expect(() => ks('ip', '::/0')).toThrow(DomainError);
  });

  it('refuses an unknown kind, a bad range or a bad account', () => {
    expect(() => ks('email', 'a@b')).toThrow(DomainError);
    expect(() => ks('ip', 'office')).toThrow(DomainError);
    expect(() => ks('account', '')).toThrow(DomainError);
    expect(() => ks('account', 'a\nb')).toThrow(DomainError);
  });

  it('refuses a blank label or Team ID', () => {
    expect(() =>
      knownSource({ id: 'k', teamId: 't1', label: '', kind: 'account', value: 'x' }),
    ).toThrow(DomainError);
    expect(() =>
      knownSource({ id: 'k', teamId: '', label: 'L', kind: 'account', value: 'x' }),
    ).toThrow(DomainError);
  });
});

describe('matchingKnownSources', () => {
  const office = ks('ip', '192.0.2.0/24');
  const bot = ks('account', 'deploy-bot');

  it('matches an IP inside a range', () => {
    expect(matchingKnownSources(ipAlert('192.0.2.7'), [office, bot])).toEqual([office]);
    expect(matchingKnownSources(ipAlert('::ffff:192.0.2.7'), [office])).toEqual([office]);
    expect(matchingKnownSources(ipAlert('192.0.3.7'), [office])).toEqual([]);
  });

  it('matches an account exactly', () => {
    expect(matchingKnownSources(accountAlert('deploy-bot'), [office, bot])).toEqual([bot]);
    expect(matchingKnownSources(accountAlert('Deploy-bot'), [bot])).toEqual([]);
    expect(matchingKnownSources(accountAlert('deploy-bot '), [bot])).toEqual([]);
  });

  it('never matches a Known Source from another Team', () => {
    const otherOffice = ks('ip', '192.0.2.0/24', 't2');
    const otherBot = ks('account', 'deploy-bot', 't2');
    expect(matchingKnownSources(ipAlert('192.0.2.7'), [otherOffice, otherBot])).toEqual([]);
    expect(matchingKnownSources(accountAlert('deploy-bot'), [otherOffice, otherBot])).toEqual([]);
  });

  it('matches another spelling of a registered IPv6 address', () => {
    const host = ks('ip', '2001:db8::1');
    expect(matchingKnownSources(ipAlert('2001:DB8:0::0001'), [host])).toEqual([host]);
  });

  it('does not match an IP value that does not parse', () => {
    expect(matchingKnownSources(ipAlert('192.0.2.7x'), [office])).toEqual([]);
  });

  it('does not match an account Known Source against an IP field, or the reverse', () => {
    expect(matchingKnownSources(ipAlert('deploy-bot'), [bot])).toEqual([]);
    const ipLike = ks('account', '192.0.2.7');
    expect(matchingKnownSources(ipAlert('192.0.2.7'), [ipLike])).toEqual([]);
    expect(matchingKnownSources(accountAlert('192.0.2.7'), [office])).toEqual([]);
  });

  it('matches nothing for an Alert with neither field', () => {
    const a = alert({ id: 'a', teamId: 't1', firedAt: 0, fields: { path: '/x' } }, byNeither);
    expect(matchingKnownSources(a, [office, bot])).toEqual([]);
  });
});

describe('isOwnTraffic', () => {
  const office = ks('ip', '192.0.2.0/24');

  it('is true only when every Alert in the group matches', () => {
    const [own] = groupAlerts([ipAlert('192.0.2.1', 't1', 0), ipAlert('192.0.2.1', 't1', 1)]);
    expect(own && isOwnTraffic(own, [office])).toBe(true);
    expect(own && isOwnTraffic(own, [])).toBe(false);
  });

  it('is false for a group with no Alerts', () => {
    const [g] = groupAlerts([ipAlert('192.0.2.1')]);
    expect(g && isOwnTraffic({ ...g, alerts: [] }, [office])).toBe(false);
  });

  it('is false when the Known Source belongs to another Team', () => {
    const [g] = groupAlerts([ipAlert('192.0.2.1')]);
    expect(g && isOwnTraffic(g, [ks('ip', '192.0.2.0/24', 't2')])).toBe(false);
  });
});

describe('knownSourceValue', () => {
  it('drops surrounding spaces from the label and value', () => {
    const k = knownSource({
      id: 'k',
      teamId: 't1',
      label: ' Bot ',
      kind: 'account',
      value: ' ci ',
    });
    expect([k.label, knownSourceValue(k)]).toEqual(['Bot', 'ci']);
    expect(knownSourceValue(ks('ip', ' 192.0.2.0/24 '))).toBe('192.0.2.0/24');
  });

  it('gives one spelling for each range or account', () => {
    expect(knownSourceValue(ks('ip', '192.0.2.7'))).toBe('192.0.2.7/32');
    expect(knownSourceValue(ks('ip', '2001:DB8:0:0::/64'))).toBe('2001:db8::/64');
    expect(knownSourceValue(ks('ip', '::ffff:192.0.2.0/24'))).toBe('192.0.2.0/24');
    expect(knownSourceValue(ks('account', 'Deploy-Bot'))).toBe('Deploy-Bot');
  });
});

describe('knownSourcesFor', () => {
  it("matches keys against the Team's own Known Sources only", () => {
    const office = ks('ip', '192.0.2.0/24');
    const bot = ks('account', 'deploy-bot');
    const theirs = ks('account', 'deploy-bot', 't2');
    const all = [office, bot, theirs];
    expect(knownSourcesFor(teamId('t1'), { ip: '192.0.2.9', account: 'deploy-bot' }, all)).toEqual([
      office,
      bot,
    ]);
    expect(knownSourcesFor(teamId('t1'), { ip: '198.51.100.1' }, all)).toEqual([]);
    expect(knownSourcesFor(teamId('t2'), { account: 'deploy-bot' }, all)).toEqual([theirs]);
  });
});
