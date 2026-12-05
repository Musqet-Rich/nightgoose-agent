import {
  type Brand,
  DomainError,
  isControl,
  isInvisible,
  isLoneSurrogate,
  text,
} from './values.ts';
import { type DetectionRule, type RuleId, type Severity, severityRank } from './rule.ts';
import { formatIp, parseIp } from './ip.ts';
import { type TeamId, teamId } from './team.ts';

export type AlertId = Brand<string, 'AlertId'>;
export type AlertKey = Brand<string, 'AlertKey'>;

// One firing of a Detection Rule. `keys` holds only the rule's groupBy fields, such as the IP
// or account; they come from Source data, so treat them as attacker-controlled text. An Alert
// raised by the Control Plane for a silent Agent has no Source data.
// `evidence` holds the Alert's Evidence Excerpts, redacted in the Agent before they leave it.
export interface Alert {
  id: AlertId;
  teamId: TeamId;
  ruleId: RuleId;
  ruleName: string;
  severity: Severity;
  firedAt: number;
  keys: Readonly<Record<string, string>>;
  key: AlertKey;
  nextSteps: readonly string[];
  evidence: readonly string[];
}

// At most this many Evidence Excerpts per Alert, each at most MAX_EXCERPT_CHARS characters plus
// a note when it was cut short.
export const MAX_EVIDENCE = 5;
export const MAX_EXCERPT_CHARS = 500;

// The dedupe and grouping key: the same Team, rule and key values. Encoded as JSON so no value
// can forge another by containing a separator.
export function alertKey(team: TeamId, rule: RuleId, keys: Readonly<Record<string, string>>) {
  const fields = Object.keys(keys).sort();
  return JSON.stringify([team, rule, ...fields.map((f) => [f, keys[f]])]) as AlertKey;
}

export const MAX_KEY_VALUE = 500;

function asText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value) ?? '';
    } catch {
      return '[unreadable value]';
    }
  }
  return String(value as number | boolean | bigint | symbol);
}

// Text safe to show: control and invisible characters become visible escapes (as does half a
// surrogate pair), and text longer than `max` is cut short at a character boundary with the
// length cut noted.
export function visibleText(raw: string, max: number): string {
  const pieces = Array.from(raw, (ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return isControl(c) || isInvisible(c) || isLoneSurrogate(c) ? `\\u{${c.toString(16)}}` : ch;
  });
  let out = '';
  let i = 0;
  for (; i < pieces.length; i++) {
    const piece = pieces[i] ?? '';
    if (out.length + piece.length > max) break;
    out += piece;
  }
  if (i === pieces.length) return out;
  return `${out}[+${pieces.slice(i).join('').length} more]`;
}

// The key text for a grouping value. A firing is never refused over its values, since an
// attacker picks them: a missing value is blank, an IP takes its canonical spelling, and the
// rest is made visible and cut short as visibleText does.
export function keyValue(field: string, value: unknown): string {
  const raw = asText(value);
  const ip = field === 'ip' ? parseIp(raw) : undefined;
  return ip ? formatIp(ip) : visibleText(raw, MAX_KEY_VALUE);
}

export function alert(
  input: { id: string; teamId: string; firedAt: number; fields: Readonly<Record<string, unknown>> },
  rule: DetectionRule,
): Alert {
  if (!Number.isSafeInteger(input.firedAt) || input.firedAt < 0) {
    throw new DomainError('firedAt must be a time in milliseconds');
  }
  const keys: Record<string, string> = {};
  for (const field of rule.groupBy) {
    keys[field] = keyValue(field, Object.hasOwn(input.fields, field) ? input.fields[field] : '');
  }
  const team = teamId(input.teamId);
  return {
    id: text(input.id, 'Alert ID') as AlertId,
    teamId: team,
    ruleId: rule.id,
    ruleName: rule.name,
    severity: rule.severity,
    firedAt: input.firedAt,
    keys,
    key: alertKey(team, rule.id, keys),
    nextSteps: rule.nextSteps,
    evidence: [],
  };
}

// Whether a firing repeats the last Alert raised for its key. The window runs from that last
// raised Alert, so an attack that keeps going raises one Alert per window, not one per firing.
// A late firing timed shortly before that Alert is a duplicate too, so firings that arrive out of
// order inside one window do not raise it twice.
export function isDuplicate(
  lastRaisedAt: number | undefined,
  firedAt: number,
  rule: DetectionRule,
): boolean {
  return lastRaisedAt !== undefined && Math.abs(firedAt - lastRaisedAt) < rule.dedupeWindowMs;
}

export interface AlertGroup {
  key: AlertKey;
  teamId: TeamId;
  ruleId: RuleId;
  keys: Readonly<Record<string, string>>;
  severity: Severity;
  firstAt: number;
  lastAt: number;
  alerts: readonly Alert[];
}

export const DEFAULT_GROUP_GAP_MS = 24 * 60 * 60_000;

// Alerts sharing a key form one group while each follows the last within `gapMs`; a longer
// quiet spell starts a new group. Groups are ordered by their first Alert.
export function groupAlerts(alerts: readonly Alert[], gapMs = DEFAULT_GROUP_GAP_MS): AlertGroup[] {
  if (!Number.isSafeInteger(gapMs) || gapMs < 0) {
    throw new DomainError('group gap must be a time in milliseconds');
  }
  const sorted = [...alerts].sort(
    (a, b) => a.firedAt - b.firedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const open = new Map<AlertKey, Alert[]>();
  const groups: Alert[][] = [];
  for (const a of sorted) {
    const current = open.get(a.key);
    const last = current?.at(-1);
    if (current && last && a.firedAt - last.firedAt <= gapMs) {
      current.push(a);
    } else {
      const fresh = [a];
      open.set(a.key, fresh);
      groups.push(fresh);
    }
  }
  return groups.map((members) => {
    const [first] = members as [Alert, ...Alert[]];
    const top = members.reduce(
      (s, a) => (severityRank(a.severity) > severityRank(s) ? a.severity : s),
      first.severity,
    );
    return {
      key: first.key,
      teamId: first.teamId,
      ruleId: first.ruleId,
      keys: first.keys,
      severity: top,
      firstAt: first.firedAt,
      lastAt: members.at(-1)?.firedAt ?? first.firedAt,
      alerts: members,
    };
  });
}

export const MAX_DISMISSAL_REASON = 500;

// Why a Responder dismissed Alerts from the Alert Queue: one line of their own words, kept in
// the audit trail.
export const dismissalReason = (value: string) =>
  text(value.trim(), 'The reason', MAX_DISMISSAL_REASON);
