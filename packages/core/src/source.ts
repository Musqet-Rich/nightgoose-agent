import { type Brand, DomainError, text } from './values.ts';
import { type TeamId, teamId } from './team.ts';

export type SourceId = Brand<string, 'SourceId'>;
export type ConnectorId = Brand<string, 'ConnectorId'>;

export const SOURCE_KINDS = ['logs', 'metrics', 'errors'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

// An external system a Team already runs. `adapter` names the adapter package that reads it,
// so core stays free of vendor names.
export interface Source {
  id: SourceId;
  teamId: TeamId;
  name: string;
  kind: SourceKind;
  adapter: string;
}

const ADAPTER = /^source-[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function source(input: {
  id: string;
  teamId: string;
  name: string;
  kind: string;
  adapter: string;
}): Source {
  if (!SOURCE_KINDS.includes(input.kind as SourceKind)) {
    throw new DomainError(`Source kind must be one of ${SOURCE_KINDS.join(', ')}`);
  }
  if (!ADAPTER.test(input.adapter)) throw new DomainError('adapter must be a source- adapter name');
  return {
    id: text(input.id, 'Source ID') as SourceId,
    teamId: teamId(input.teamId),
    name: text(input.name, 'Source name'),
    kind: input.kind as SourceKind,
    adapter: input.adapter,
  };
}

// A Team's configured, read-only link from its Agent to one Source.
export interface Connector {
  id: ConnectorId;
  teamId: TeamId;
  sourceId: SourceId;
  name: string;
}

export function connector(input: { id: string; name: string }, of: Source): Connector {
  return {
    id: text(input.id, 'Connector ID') as ConnectorId,
    teamId: of.teamId,
    sourceId: of.id,
    name: text(input.name, 'Connector name'),
  };
}
