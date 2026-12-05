// Runs in the Team's infrastructure.
import { PROTOCOL_VERSION } from '@nightgoose/protocol';

export const agentProtocolVersion = PROTOCOL_VERSION;
export { evaluator, MAX_FIRINGS } from './evaluate.ts';
export { MAX_REPLAY_DAYS, replay, replayWindow } from './replay.ts';
export { parseAgentConfig, readAgentConfig, sourceReaders } from './config.ts';
export {
  AGENT_VERSION,
  AgentLog,
  CredentialRefused,
  controlPlaneLink,
  type Link,
  type LinkStopped,
  Replaced,
  VersionRefused,
} from './link.ts';
