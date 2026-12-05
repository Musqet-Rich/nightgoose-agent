import { type Brand, DomainError, text } from './values.ts';

export type TeamId = Brand<string, 'TeamId'>;
export const teamId = (value: string) => text(value, 'Team ID') as TeamId;

export const DEFAULT_RETENTION_DAYS = 90;
export const MAX_RETENTION_DAYS = 3650;

export interface Team {
  id: TeamId;
  name: string;
  // Days Evidence Excerpts are kept after their Incident closes or their Alert is dismissed.
  retentionDays: number;
}

export function team(input: { id: string; name: string; retentionDays?: number }): Team {
  const retentionDays = input.retentionDays ?? DEFAULT_RETENTION_DAYS;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > MAX_RETENTION_DAYS) {
    throw new DomainError(
      `retention must be a whole number of days from 1 to ${MAX_RETENTION_DAYS}`,
    );
  }
  return { id: teamId(input.id), name: text(input.name, 'Team name'), retentionDays };
}
