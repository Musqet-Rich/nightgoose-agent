# nightgoose

Security monitoring and coordination for engineering teams without a SOC. nightgoose sits on top of a Team's existing telemetry: Detection Rules detect, the Analyst explains, and people coordinate the response in a shared Incident.

## Language

### Telemetry

**Source**:
An external system a Team already runs that holds its logs, metrics or errors (for example Loki, Sentry, CloudWatch). nightgoose reads from Sources and never becomes one.
_Avoid_: datasource, feed, integration

**Connector**:
A Team's configured, read-only link from its Agent to one Source.
_Avoid_: integration, plugin

### Deployment

**Agent**:
The part of nightgoose a Team runs in its own infrastructure. It holds Source credentials, runs Detection Rules and hosts the Analyst.
_Avoid_: collector, daemon, runner

**Control Plane**:
The part of nightgoose we host, where Incidents, Alerts and people live. It never holds raw logs or Source credentials.
_Avoid_: backend, server, cloud

### Detection

**Detection Rule**:
A testable condition over Source data, kept in the Team's own rules, that raises an Alert when it is met. Its outcome is fixed by its inputs: any Classifier in it is compared with a fixed threshold.
_Avoid_: check, monitor, detector

**Classifier**:
A model that answers a typed question about Source data with a probability, which a Detection Rule may use as one of its conditions. Used only when the Team opts in.
_Avoid_: AI detector, scorer

**Alert**:
One firing of a Detection Rule, naming what fired and what to check next. The Control Plane also raises one when an Agent goes silent.
_Avoid_: event, notification, signal

**Known Source**:
A traffic origin a Team has registered as its own (servers, service accounts). Alerts from it are still raised, but marked as the Team's own so people do not mistake it for an attacker.
_Avoid_: allow-list, whitelist, trusted IP

**Alert Group**:
Alerts that share a grouping key (the same rule and the same IP, account or other key), shown together and suggested as one Incident. A quiet spell of more than a day starts a new group.
_Avoid_: cluster, bundle

**Dedupe Window**:
The time either side of an Alert during which the same rule firing again with the same grouping key is a repeat of that Alert, not a new one. Set per Detection Rule.
_Avoid_: cooldown, throttle, snooze

**Starter Pack**:
The Detection Rules nightgoose ships for attack patterns common to web applications and the hosts and cloud accounts they run on.
_Avoid_: default rules, rule library

**Replay**:
Running Detection Rules over a past time window of Source data, to test rules or re-run a known attack.
_Avoid_: backtest, simulation

**Analyst**:
The read-only AI that explains Alerts, answers questions and writes summaries. It never raises Alerts by its own judgement.
_Avoid_: bot, agent, assistant

### Response

**Evidence Excerpt**:
A short, redacted fragment of Source data attached to an Alert so people can see why it fired. Kept until the Incident closes, or the Alert is dismissed, plus the Team's retention period.
_Avoid_: log, sample, snippet

**Incident**:
The shared record of one attack or suspected attack: its Alerts, context, strategy, timeline and Remediation Tasks.
_Avoid_: case, ticket, investigation

**Alert Queue**:
Where Alerts wait until a Responder opens an Incident for them, attaches them to one, or dismisses them.
_Avoid_: inbox, triage list

**Incident Lead**:
The one Responder who owns an open Incident, publishes its summaries and closes it. The Lead, or an Owner or Admin, can hand the role to another Responder. (Owner is a Team role, not an Incident one.)
_Avoid_: owner, commander, assignee

**Executive Summary**:
The plain-language state of an Incident for Observers, drafted by the Analyst and published by the Incident Lead.
_Avoid_: report, status update

**Daily Summary**:
The Analyst's once-a-day account of a Team's Alerts and Incidents, including when nothing happened.
_Avoid_: digest, daily report

**Remediation Task**:
A piece of work a person must do to contain or fix something found in an Incident. nightgoose tracks it but does not carry it out.
_Avoid_: action, fix, patch

**Note**:
A Responder's entry in an Incident's timeline: what they found or did. It cannot be changed or removed.
_Avoid_: comment

### Customers

**Team**:
The customer organisation using nightgoose.
_Avoid_: tenant, org, account, workspace

**Role**:
What a Team member may do in nightgoose: Owner, Admin, Responder or Observer. Each includes everything the roles after it can do.
_Avoid_: permission level, access level

**Owner**:
A Team member who holds the Team itself: they manage its Admins and can close the Team. Usually whoever set the Team up, such as its CTO, CISO or VP of Engineering. A Team always has at least one. A Team role, not an Incident role.
_Avoid_: account owner, super admin

**Admin**:
A Team member who manages the Team's people and Agents: Invites, Roles below Admin, Agent credentials and Known Sources.
_Avoid_: manager, superuser

**Responder**:
A Team member who works Incidents.
_Avoid_: engineer, operator, analyst

**Observer**:
A Team member with read-only access who follows Incidents through Executive Summaries, such as a CEO.
_Avoid_: viewer, stakeholder, exec

**Invite**:
A link that lets one named person join a Team with a given Role. It works once, for 7 days. The only way to join a Team.
_Avoid_: invitation code, signup link

**Chat Channel**:
A Team's conversation on any chat platform (Slack, Microsoft Teams, Discord and so on) where nightgoose posts updates and the people in it can talk to the Analyst.
_Avoid_: Slack channel, integration
