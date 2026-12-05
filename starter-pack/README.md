# Starter Pack

Detection Rules for attack patterns common to web applications and the hosts they run on. Each is a generic form: copy the ones you want into your rules repo, change the selector, messages and field names to match your own logs, and run `test-rules` (`docs/rule-format.md`) until its cases pass again.

The Starter Pack is under the FSL, as the Agent is (ADR 0003).

Rules are in a folder per Source. The folder name is the `source` the rules name, so your Agent config needs a Source of that name (`docs/agent.md`), or change `source` in the rule.

## app-logs (LogQL)

Your application's logs in Loki, as JSON lines. The rules read `{app="api"}` and the fields below.

| Rule | Fires when | Fields |
| --- | --- | --- |
| R1 `failed-sign-in-spike` | 5 or more failed sign-ins from one IP in 5 minutes | `ip` |
| R2 `failed-sign-in-rate-limit` | Your app's own sign-in limiter blocks an IP | `ip` |
| R3 `guessed-record-ids` | 10 or more 404s on URLs carrying a record ID from one IP in 10 minutes | `ip`, `url`, `statusCode` |
| R4 `account-lockout-wave` | 5 or more accounts locked within 15 minutes | `user` |
| R5 `password-reset-flood` | 5 or more password resets for one address in 15 minutes, or any for a staff account | `email` |
| R6 `staff-sign-in-new-ip` | A staff account signs in from an IP it has not used in 7 days | `user`, `ip` |
| R7 `invoice-creation-spike` | One account creates 10 or more invoices in 10 minutes | `account` |

The rules match the `msg` field, not text anywhere in the line, as an attacker can put text in other fields, such as the user agent.

R5 and R6 treat addresses `@example.com` as staff accounts. Change the domain to your own. They name the account `account` in their Alerts, lower-cased, so your account Known Sources match them if you enter them in lower case.

R6 reads 7 days of logs every 5 minutes, so Loki must keep at least 7 days, or every staff IP last used before Loki's limit reads as new. On a busy Loki, check how long its query takes.

Sentry rules come in a later release, once Replayed on a real Sentry (`app-errors/README.md` where present).

## host-metrics (PromQL)

Your hosts' metrics in Prometheus, from node_exporter with the apt textfile collector.

| Rule | Fires when | Metrics |
| --- | --- | --- |
| R8 `host-security-updates` | Security updates pending, or a reboot needed, for over 3 days | `apt_upgrades_pending`, `node_reboot_required` |

## findings (LogQL)

Findings and scan results your Team forwards into Loki as JSON lines. nightgoose does not fetch them: a short script or your log shipper sends each new one. Stamp each line with the time you forward it, and forward within 10 minutes, as the rules look back 15 minutes.

| Rule | Fires when | Fields |
| --- | --- | --- |
| R9 `cloud-high-severity-finding` | Your cloud provider reports a high or critical finding, under `{job="cloud-findings"}` | `severity`, `finding_id`, `resource` |
| R10 `server-breach-scan-difference` | A server's breach scan finds a new user, SSH key or cron job, under `{job="breach-scan"}` | `host`, `change`, `item` |
| R10 `server-code-changed` | A server's breach scan finds changed code, under `{job="breach-scan"}` | `host`, `change` |

R10 is two rules. `server-breach-scan-difference` raises one Alert per new user, key or cron job. `server-code-changed` raises one per host for each scan's changed files, so it fires after each deploy that changes code, unless your scan skips the deploy's paths.
