# Agent protocol

The Agent dials out to the Control Plane and the two exchange JSON messages, one per WebSocket frame. The Agent opens the WebSocket at `/agent` and sends its credential as `Authorization: Bearer <credential>` on the upgrade request, never in a message. `packages/protocol` holds the whole message set and the checks both sides run on every message, received or sent. Anything else is refused.

Every message carries `v`, the protocol version (now 1), and `type`. A message is at most 64k characters and has exactly the fields listed: a missing or extra field is refused.

## Agent to Control Plane

| Type | Fields | Purpose |
| --- | --- | --- |
| `hello` | `agentVersion` | First message on a connection |
| `heartbeat` | `sentAt` | Shows the Agent is alive, every 30 seconds |
| `alert` | `alert`: `id`, `ruleId`, `ruleName`, `severity`, `firedAt`, `keys`, `nextSteps`, `evidence` | One Alert |
| `explanation` | `alertId`, `text` | The Analyst's explanation of an Alert this Agent sent |
| `answer` | `questionId`, `text` | The Analyst's answer to a `question`, with the same limits as `explanation` |
| `draft` | `draftId`, `text` | The Analyst's draft of an Executive Summary asked for by `summarise`, with the same limits as `explanation` |
| `account` | `day` (`YYYY-MM-DD`), `text` | The Analyst's account of the Alerts this Agent raised in the 24 hours before that day's Daily Summary, with the same limits as `explanation` |

An Alert carries no Team ID: the Control Plane takes the Team from the Agent's credential. `evidence` lists up to 5 Evidence Excerpts of plain text, redacted in the Agent (`docs/rule-format.md`). An explanation's `text` is plain text with line breaks, at most 2,040 UTF-16 units (an emoji counts as two), redacted in the Agent (`docs/agent.md`); it is sent after its Alert, and the Control Plane stores only the first for an Alert of the same Agent. No message can carry raw Source data or credentials.

## Control Plane to Agent

| Type | Fields | Purpose |
| --- | --- | --- |
| `welcome` | | The `hello` was accepted |
| `refused` | `reason`: `protocol-version` or `credential` | The connection is refused |
| `ack` | `alertId` | The Alert was stored; until then the Agent keeps it and sends it again after a reconnect |
| `explained` | `alertId` | The Alert's explanation was received, likewise |
| `answered` | `questionId` | The answer was received, likewise |
| `accounted` | `day` | The day's account was received, likewise |
| `drafted` | `draftId` | The draft was received, likewise |
| `heartbeat` | `sentAt`, the Agent's own | The reply to a heartbeat. An Agent that hears nothing for 90 seconds dials again |
| `question` | `id`, `about`: `{ kind: alert or incident, id }`, `text` | A Responder's question for the Analyst |
| `summarise` | `id`, `alertIds` (1 to 50, no repeats) | An Incident Lead asks for a draft of the Incident's Executive Summary from these of its Alerts, which this Agent raised |

There is no message that carries a query, a Detection Rule, a Known Source or code, and none that can suppress an Alert: the Team's rules live in its own files (ADR 0006). A question only picks which Alert or Incident it is about; its text is plain, at most 2,000 characters. A `summarise` only picks Alerts, and carries no text. An Incident whose Alerts came from several Agents gets a `summarise` to each, for its own Alerts, and the Incident Lead sees every draft. Like an answer, a draft may be a fixed text saying why the Analyst could not write one; the Lead edits whatever they use before publishing.

## Versions

A message with another `v` is refused with the code `version`, so the Control Plane can answer an Agent's `hello` with `refused` (`protocol-version`) and the Agent can say it needs upgrading. Until the first Agent release, version 1 may still change. After it, a change to any message is a new version.

## Close codes

The Control Plane closes the WebSocket with one of these:

1. 1001 Control Plane shutting down.
2. 1003 binary frame.
3. 1006 dropped: no `hello` in time, or quiet too long.
4. 1007 text that is not UTF-8.
5. 1008 malformed or out-of-order message.
6. 1009 frame over the size limit.
7. 1011 Control Plane error.
8. 4400 another protocol version.
9. 4401 credential revoked.
10. 4409 replaced by a newer connection. Two Agents sharing a credential would replace each other, so the Agent stops rather than reconnecting.
11. 4429 too many messages.
