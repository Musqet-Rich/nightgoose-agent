// Versioned Control Plane <-> Agent messages: the fixed set, and the checks both sides run on
// every message they receive and send.
export * from './messages.ts';
export {
  encodeAgentMessage,
  encodeControlMessage,
  MAX_MESSAGE_CHARS,
  MAX_QUESTION_CHARS,
  parseAgentMessage,
  parseControlMessage,
  ProtocolError,
} from './parse.ts';
