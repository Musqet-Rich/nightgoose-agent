import { type Brand, DomainError, text } from './values.ts';

export type RuleId = Brand<string, 'RuleId'>;

export const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const severityRank = (s: Severity) => SEVERITIES.indexOf(s);

const RULE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FIELD = /^[a-z][a-z0-9_]*$/;
const MINUTE = 60_000;
export const MAX_GROUP_BY = 8;
export const MAX_NEXT_STEPS = 20;
export const MAX_NEXT_STEP_CHARS = 500;

// The domain view of a Detection Rule: what fired and how its Alerts are keyed. The query and
// test cases live in the Team's rule file (ADR 0006).
export interface DetectionRule {
  id: RuleId;
  name: string;
  severity: Severity;
  // Fields of a firing that form the grouping key. Known Sources match the fields named `ip`
  // and `account`.
  groupBy: readonly string[];
  // A repeat firing with the same key values inside this window is a duplicate.
  dedupeWindowMs: number;
  nextSteps: readonly string[];
}

export function ruleId(value: string): RuleId {
  if (!RULE_ID.test(value) || value.length > 100) {
    throw new DomainError('rule ID must be lower-case words joined by hyphens');
  }
  return value as RuleId;
}

// A grouping field name, such as `ip`.
export const isGroupField = (name: string) => FIELD.test(name) && name.length <= 64;

export function detectionRule(input: {
  id: string;
  name: string;
  severity: string;
  groupBy: readonly string[];
  dedupeWindowMinutes?: number;
  nextSteps: readonly string[];
}): DetectionRule {
  const id = ruleId(input.id);
  if (!SEVERITIES.includes(input.severity as Severity)) {
    throw new DomainError(`severity must be one of ${SEVERITIES.join(', ')}`);
  }
  if (input.groupBy.length === 0 || input.groupBy.some((f) => !isGroupField(f))) {
    throw new DomainError('the grouping fields must name at least one field in snake_case');
  }
  if (input.groupBy.length > MAX_GROUP_BY) {
    throw new DomainError(`the grouping fields may name at most ${MAX_GROUP_BY} fields`);
  }
  if (new Set(input.groupBy).size !== input.groupBy.length) {
    throw new DomainError('the grouping fields must not repeat a field');
  }
  const minutes = input.dedupeWindowMinutes ?? 60;
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 7 * 24 * 60) {
    throw new DomainError('dedupe window must be a whole number of minutes up to 7 days');
  }
  if (input.nextSteps.length === 0 || input.nextSteps.length > MAX_NEXT_STEPS) {
    throw new DomainError(`a rule must name 1 to ${MAX_NEXT_STEPS} next steps`);
  }
  return {
    id,
    name: text(input.name, 'rule name'),
    severity: input.severity as Severity,
    groupBy: [...input.groupBy],
    dedupeWindowMs: minutes * MINUTE,
    nextSteps: input.nextSteps.map((s) => text(s, 'next step', MAX_NEXT_STEP_CHARS)),
  };
}
