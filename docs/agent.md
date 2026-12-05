# Running the Agent

The Agent runs in the Team's infrastructure. It reads the Team's Detection Rules from local files (ADR 0006), runs each rule's query against the Team's Sources every `every_minutes`, and raises an Alert for each firing outside its Dedupe Window. Each Alert is written as one JSON line on stdout and, with `control_plane` set, sent to the Control Plane.

```sh
GRAFANA_TOKEN=... node apps/agent/src/main.ts /etc/nightgoose/agent.yaml          # every minute
GRAFANA_TOKEN=... node apps/agent/src/main.ts /etc/nightgoose/agent.yaml --once   # one pass; exits 1 if a query failed
```

Or run the image (`apps/agent/Dockerfile`), with the config and rules mounted read-only at `/etc/nightgoose`. It runs as an unprivileged user and needs no port, as the Agent only dials out:

```sh
docker run --read-only --cap-drop ALL -v /srv/nightgoose:/etc/nightgoose:ro \
  -e GRAFANA_TOKEN -e ANTHROPIC_API_KEY -e NIGHTGOOSE_CREDENTIAL nightgoose-agent
# For one pass, give the config path too: nightgoose-agent /etc/nightgoose/agent.yaml --once
```

## Config file

```yaml
team: acme                 # the Team's ID
rules: ./rules             # a rule file or a folder of them, relative to this file
sources:
  app-logs:                # the name rule files give in `source:`
    adapter: source-loki
    grafana_url: https://grafana.example.com
    datasource_uid: P8E80F9AEF21F6940
    token_env: GRAFANA_TOKEN   # the variable that holds a Grafana service account token
  host-metrics:            # PromQL rules, such as the Starter Pack's R8
    adapter: source-prometheus
    grafana_url: https://grafana.example.com
    datasource_uid: prometheus-main
    token_env: GRAFANA_TOKEN
  errors:                  # Sentry rules
    adapter: source-sentry
    sentry_url: https://sentry.io
    organization: acme     # the organisation slug
    token_env: SENTRY_TOKEN    # the variable that holds a Sentry auth token
control_plane:             # optional; without it the Agent works alone
  url: wss://nightgoose.example.com
  token_env: NIGHTGOOSE_CREDENTIAL   # the variable that holds the Agent credential
analyst:                   # optional; without it Alerts are not explained
  adapter: llm-anthropic
  api_key_env: ANTHROPIC_API_KEY     # the variable that holds the Team's Anthropic API key
  model: claude-opus-5-5             # optional, the default; must take the effort setting
  daily_tokens: 2000000              # optional, the default: the most tokens a UTC day
```

1. **No secrets in the file.** `token_env` names the environment variable holding the token; the Agent never prints its value.
2. **Read-only.** Give the Grafana service account the Viewer role. The Agent only sends queries.
3. **HTTPS.** `grafana_url` must use HTTPS, except to `localhost`. Redirects are refused so the token cannot follow one.
4. **Loki without Grafana.** Instead of the Grafana fields, a Source may give `loki_url` and, for a Loki with auth on, `tenant`.
5. **Prometheus.** `adapter: source-prometheus` reads Prometheus through Grafana with the same fields, or directly with `prometheus_url` alone. The direct form sends no credential and, like `loki_url`, must use HTTPS except to `localhost`, so it suits a Prometheus on the Agent's own network; read one behind a token through Grafana. Prometheus holds numbers, not log lines, so the Agent refuses to start if a rule for it has an `evidence` query.
6. **Sentry.** `adapter: source-sentry` reads the organisation's error events, across every project the token can see, through Sentry's events API. Give it the token of an internal integration with Organization Read, or a personal token with only `org:read`; an organisation auth token cannot search. The Agent only searches. `sentry_url` must use HTTPS, except to `localhost`, and redirects are refused. The Agent refuses to start if a Sentry rule uses search outside the subset in `docs/rule-format.md`, giving the reason; unlike a bad rule file, this stops every rule, so run `test-rules` first. A search with more than 1,000 groups is cut to the largest 1,000, and the cut is reported.
7. **Rules are read at start-up.** After syncing new rules, restart the Agent. Symbolic links in the rules folder are skipped, so mount real files (a Kubernetes ConfigMap mounts symbolic links; copy them out first).
8. **Rules.** Each rule's `source` must name a Source here that reads its `language`, or the Agent refuses to start. A bad rule file is reported on stderr and skipped, so the other rules keep running; run `test-rules` in the rules repo's CI to catch it first.

## Control Plane connection

With `control_plane` set, the Agent dials out to the Control Plane (it never listens on a port) and stays connected while it runs. `--once` does not connect.

1. **Credential.** Each Agent needs its own Agent credential, held in the variable `token_env` names. The Agent sends it only in the connection's Authorization header and never prints it.
2. **TLS.** `url` must use `wss`, except to `localhost`. It is the Control Plane's address alone, with no path.
3. **Reconnects.** After any failure it reconnects, waiting up to 1 second at first and doubling to at most 60 seconds, with jitter. The wait only starts small again after a connection that lasted 30 seconds. Each retry is logged with the WebSocket close code. A credential refused at connect time looks the same as a network failure (close code 1006), so check the credential if 1006 repeats.
4. **Stops for good** and exits 1 when the Control Plane revokes its credential, speaks another protocol version (upgrade the Agent), or another Agent connects with the same credential.
5. A heartbeat every 30 seconds tells the Control Plane it is alive, and the Control Plane answers each one. If the Agent hears nothing for 90 seconds it takes the connection as dead and dials again. An Agent unheard for 5 minutes raises an "Agent silent" Alert in its Team's Alert Queue.
6. **Alerts.** Each Alert raised, with its redacted Evidence Excerpts (`docs/rule-format.md`), is written to stdout and sent to the Control Plane, which acknowledges it once stored. Alerts not yet acknowledged are sent again, in order, after a reconnect. The Agent sends at most 290 Alerts and explanations a minute together, with 20 awaiting acknowledgement.
7. **Unsent Alerts and explanations are kept in memory only**, up to 1,000 together; past that the oldest are dropped and the drop is logged. Restarting the Agent loses them, and it logs how many.
8. The credential variable must hold one Agent credential, `ngk_...`; anything else stops the Agent at start-up without showing the value.

## Analyst

With `analyst` set, the Agent asks the Team's own LLM account to explain each Alert it raises (ADR 0002), and writes the explanation as a JSON line of its own, `{"explanation":{"alertId":...,"text":...}}`, after the Alert's.

1. **The Team's key, the Team's contract.** Log text reaches the model only through the Team's own API key. The key is named by `api_key_env` and never printed. A missing key stops the Agent at start-up.
2. **Budget.** At most `daily_tokens` tokens a UTC day for each run of the Agent, counting what each call used, failed calls included. One call can go over by what it used. The count is kept in memory, so a restart starts it again, and a call cut off by a timeout or network failure counts nothing though the provider may bill it. For a hard cap, also set a spend limit on the key in the provider's console. Once the day is spent, Alerts go unexplained until midnight UTC and the Agent says so once. At most 50 Alerts wait to be explained; past that, new ones go unexplained. Detection is never held up.
3. **Data, not instructions.** An Alert's key values and Evidence Excerpts reach the model only inside one delimited data block, encoded so they cannot end it, with instructions to treat them as data. The Analyst has no tools: it cannot write, send or fetch anything.
4. **Redacted.** What the model writes is redacted like Evidence Excerpts before it is printed, and cut to 2,000 characters. An answer that runs out of room is dropped. Links are not removed, so whatever shows the text must escape it.
5. **One at a time,** and only while running: `--once` and Replay explain nothing. With `control_plane` set, each explanation is also sent to the Control Plane after its Alert, kept and sent again like Alerts until acknowledged, and shown on the Alert to the Team's Responders.
6. **Questions.** With `control_plane` set, Responders can ask the Analyst about an Alert in the web app. The Control Plane sends the question to the Agent that raised the Alert, which answers from that Alert alone: its keys, next steps and Evidence Excerpts. A question cannot make the Agent run a query or read anything else. The question goes in a data block of its own, the answer is redacted and limited like an explanation, and it counts against the same budget and the same queue of 50. The Agent keeps the last 1,000 Alerts it raised to answer about, until it restarts; for any other Alert, for questions about an Incident, or when the budget is spent, it answers saying so. Each answer is written as a JSON line, `{"answer":{"questionId":...,"text":...}}`.
7. **The Daily Summary.** At 08:00 UTC each day the Analyst writes an account of the Alerts the Agent raised in the 24 hours before, for the Team's Daily Summary. It sees each Alert's rule, severity, time and key values, for the latest 200, and how many it raised in all, never Evidence Excerpts. The account is redacted and limited like an explanation, and goes through the same budget and queue. A day without Alerts gets no account, nor does any day whose 24 hours began more than a minute before the Agent started, as it only knows the Alerts it raised since then. Each account is written as a JSON line, `{"account":{"day":...,"text":...}}`, and sent to the Control Plane until it is acknowledged.
8. **Drafts of Executive Summaries.** An Incident Lead can ask the Analyst for a first draft of the Incident's Executive Summary. The Control Plane sends each Agent the IDs of the Incident's Alerts it raised, at most 50; the request carries no text. The Agent drafts from those of them it still holds, the latest 50 with their Evidence Excerpts, for readers who are not engineers. The draft is redacted and limited like an explanation, and goes through the same budget and queue. When it holds none of them, or the budget is spent, it says so instead. Each draft is written as a JSON line, `{"draft":{"draftId":...,"text":...}}`, and sent until acknowledged. The Lead edits it before publishing: the Analyst never publishes.

## Replay

Replay runs the rules over a past window, as if the Agent had been running then, to test rules or re-run a known attack.

```sh
GRAFANA_TOKEN=... node apps/agent/src/replay.ts /etc/nightgoose/agent.yaml --from 2026-11-16T00:00Z --to 2026-11-18T00:00Z
```

1. **Same rules, same config.** Each rule runs on its `every_minutes` schedule at every whole minute in the window, the Dedupe Window applies, and each Alert's `firedAt` is the minute it would have fired. Alerts go to stdout as JSON lines.
2. **Bounded.** Times are UTC. The window must be in the past and at most 31 days, so a mistyped date cannot send years of queries to the Source. A one-minute rule over 2 days is 2,880 queries.
3. **Look-back.** Each query reads its own range back from the minute it runs, so the first minutes of the window also read logs from just before `--from`.
4. **Stops at the first failed query** and exits 1, so a missing hour does not read as a quiet one.
5. **Retention.** A Source answers only for data it still holds. A window older than Loki's retention returns nothing and looks quiet, so check the retention before trusting an empty Replay.
6. **Sentry rules.** Replay a new Sentry rule over a window your Sentry still holds before trusting it: its tests run on nightgoose's own evaluator (ADR 0010), and Replay shows what the real Sentry returns.
7. **Stdout only.** Replay Alerts have the same shape as live ones but are never sent anywhere.
