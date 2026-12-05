import type { Alert, AlertGroup } from './alert.ts';
import { type Brand, DomainError, text } from './values.ts';
import { type Cidr, cidrContains, formatCidr, parseCidr, parseIp } from './ip.ts';
import { type TeamId, teamId } from './team.ts';

export type KnownSourceId = Brand<string, 'KnownSourceId'>;

// A traffic origin a Team has registered as its own. It only marks Alerts in the Control Plane;
// nothing is suppressed because of it (ADR 0006). It matches the Alert field of the same name:
// an `ip` range against the `ip` field, an `account` against the `account` field, exactly. So a
// rule must name those fields `ip` and `account` for Known Sources to apply to its Alerts.
// On sign-in rules the account may be the name an attacker typed, so an account match is only a
// mark, never a reason to hide the Alert.
export type KnownSource =
  | { id: KnownSourceId; teamId: TeamId; label: string; kind: 'ip'; range: Cidr }
  | { id: KnownSourceId; teamId: TeamId; label: string; kind: 'account'; account: string };

// A wide range would mark an attacker's Alerts as the Team's own, so ranges are capped.
export const WIDEST_PREFIX = { 4: 16, 6: 48 } as const;

export function knownSource(input: {
  id: string;
  teamId: string;
  label: string;
  kind: string;
  value: string;
}): KnownSource {
  const base = {
    id: text(input.id, 'Known Source ID') as KnownSourceId,
    teamId: teamId(input.teamId),
    // Surrounding spaces are dropped, so `deploy-bot ` is the account `deploy-bot`.
    label: text(input.label.trim(), 'Known Source label'),
  };
  if (input.kind === 'ip') {
    const range = parseCidr(input.value.trim());
    const widest = WIDEST_PREFIX[range.version];
    if (range.prefix < widest) {
      throw new DomainError(`a Known Source range may be no wider than /${widest}`);
    }
    return { ...base, kind: 'ip', range };
  }
  if (input.kind === 'account') {
    return { ...base, kind: 'account', account: text(input.value.trim(), 'account', 500) };
  }
  throw new DomainError('Known Source kind must be ip or account');
}

// The Known Sources that match an Alert, from its own Team only.
export const matchingKnownSources = (a: Alert, knownSources: readonly KnownSource[]) =>
  knownSourcesFor(a.teamId, a.keys, knownSources);

// The Known Sources of `teamId` that match an Alert's keys.
export function knownSourcesFor(
  team: TeamId,
  keys: Readonly<Record<string, string>>,
  knownSources: readonly KnownSource[],
): KnownSource[] {
  const ipText = Object.hasOwn(keys, 'ip') ? keys.ip : undefined;
  const ip = ipText === undefined ? undefined : parseIp(ipText);
  const account = Object.hasOwn(keys, 'account') ? keys.account : undefined;
  return knownSources.filter((k) => {
    if (k.teamId !== team) return false;
    if (k.kind === 'ip') return ip !== undefined && cidrContains(k.range, ip);
    return account !== undefined && account === k.account;
  });
}

// A group is the Team's own only when every Alert in it matches a Known Source.
export function isOwnTraffic(g: AlertGroup, knownSources: readonly KnownSource[]): boolean {
  return (
    g.alerts.length > 0 && g.alerts.every((a) => matchingKnownSources(a, knownSources).length > 0)
  );
}

// The value a Known Source is stored and shown by: a range in its shortest form, such as
// 192.0.2.7/32 for 192.0.2.7, or the account without surrounding spaces. Two Known Sources with the same value are
// the same.
export const knownSourceValue = (k: KnownSource) =>
  k.kind === 'ip' ? formatCidr(k.range) : k.account;
