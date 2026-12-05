# Rule files

A Detection Rule is one `*.rule.yaml` (or `*.rule.yml`) file the Team controls (ADR 0006), ideally in a private git repo for review and history. The Agent is given either one rule file or a folder, and reads every such file under the folder; hidden files and folders, `node_modules` and symbolic links are skipped.

```yaml
id: failed-sign-in-spike          # lower-case words joined by hyphens, unique in the repo
name: Failed sign-in spike per IP
severity: high                    # low, medium, high or critical
source: app-logs                  # the Team's name for the Source the query runs on
language: logql                   # picks the engine for the query and its tests
every_minutes: 1                  # how often the query runs (1 to 1440, default 1)
query: |
  sum by (ip) (count_over_time({app="api"} |= "sign-in failed" | json [5m])) >= 5
evidence: '{app="api"} |= "sign-in failed"'  # optional log query for Evidence Excerpts
group_by: [ip]                    # fields that form the grouping key: snake_case, up to 64 characters each
dedupe_window_minutes: 60         # Dedupe Window (0 to 10080, default 60)
next_steps:
  - Check whether the IP is a Known Source.
tests:
  - name: five failures from one IP fire
    at: 2026-11-14T10:05:00Z      # when the query is evaluated (UTC)
    input:                        # Source records, in the language's shape
      - { at: 2026-11-14T10:01:00Z, labels: { app: api }, line: '{"msg":"sign-in failed","ip":"192.0.2.1"}' }
    fires:                        # one entry per expected Alert; [] when it must not fire
      - ip: 192.0.2.1
```

Rules:

1. Every rule needs a test case that fires and one that does not.
2. Unknown fields are refused, so a misspelt field is an error, not ignored.
3. Each `fires` entry gives exactly the `group_by` fields, as text: quote anything YAML would read as a number, such as `'007'`. IPs compare by address, so `2001:DB8::1` matches `2001:db8::1`.
4. Known Sources match the fields named `ip` and `account`.
5. YAML aliases, merge keys and unknown tags are refused.

## LogQL

The query must be a metric query. Each series it returns at the case's time is one firing, and the series labels are its fields, so group with `sum by (ip)` or similar.

Each `input` record is `{ at, labels, line }`. Each test case writes to its own empty store in Loki, so cases never see each other's lines. Record times must be from 2020-10-24 onwards. As in Loki, identical lines with the same labels and time count once.

Anchor a regex label filter that is a plain list of words with `^` and `$`. Loki matches such a list, such as `change =~ "new_user|new_key"`, anywhere in the value, so `new_user_check` would match.

## PromQL

The query must return an instant vector. Each series it returns at the case's time is one firing, and the series labels are its fields, so group with `max by (instance)` or similar. Prometheus holds numbers, not log lines, so a PromQL rule has no `evidence` query: `test-rules` fails one that has, and the Agent refuses to start with it.

Each `input` record is `{ metric, labels, at, value }`, where `labels` is optional and `value` is a number. Add `every_minutes` (1 to 1440) and `times` to repeat the value: `times` samples from `at`, `every_minutes` apart (up to 10,000 per record and 100,000 per case). Two values for one series at one time are refused. Each test case runs on its own empty Prometheus, so cases never see each other's samples. As Prometheus does, the test Prometheus refuses a sample more than 10 minutes ahead of the clock, or more than 10 years older than the case's newest. A label with an empty value is no label at all, as in Prometheus, so a `fires` entry cannot match one. As in Prometheus, an instant selector looks back only 5 minutes, so a series must have a sample within 5 minutes of the case's time to be seen without a range.

```yaml
input:
  - { metric: apt_upgrades_pending, labels: { instance: web-1 }, at: 2026-11-14T10:00:00Z, value: 4, every_minutes: 60, times: 97 }
```

## Sentry

Sentry has no engine light enough to start for tests, so a Sentry rule's query is a strict subset of Sentry search, and its tests run on nightgoose's own evaluator for that subset, with no Docker (ADR 0010). Anything outside the subset fails the rule's tests, and the Agent will not start with it; nothing is ignored or read another way. Before trusting a new Sentry rule, Replay it over a window your Sentry still holds (`docs/agent.md`).

The query is a search over Sentry's errors dataset, then the fields to group by and a window:

```yaml
query: 'level:error tags[route]:/sign-in count():>=5 | by user.ip as ip | over 10m'
group_by: [ip]
```

Each group of events in the window that meets the `count()` condition is one firing. Without a `count()` condition, every group with an event fires.

1. **`by`** lists up to 8 fields, separated by commas. `as` names a field in the firing, and the names must be exactly the rule's `group_by`. A field already in snake_case, such as `level`, needs no `as`. An event without the field groups under an empty value.
2. **`over`** is the window: whole minutes (`m`), hours (`h`) or days (`d`), from 1 minute to 7 days. It runs from the window's start, included, to the evaluation time, not included.
3. **Fields:** `environment`, `level`, `transaction`, `project` (by slug), `user.id`, `user.email`, `user.username`, `user.ip`, `http.method`, `http.url`, `message`, and any tag as `tags[name]`, except a tag Sentry reads as one of these fields (`tags[level]`, `tags[environment]`, `tags[url]`, `tags[transaction]`, `tags[user]`, `tags[release]`). Every field but `message` can be grouped by.
4. **Terms** are separated by spaces, and every term must hold. `OR`, `AND`, brackets and free text are not supported.

| Term | Matches |
| --- | --- |
| `level:error` | the value exactly, with case. `user.ip` compares addresses, so `2001:DB8::1` matches `2001:db8::1` |
| `level:"two words"` | the same, quoted. Quote a value holding a space, `"`, `(`, `)`, `[`, `]` or `,`. Inside quotes, write `"` as `\"` |
| `level:[error, fatal]` | any of up to 100 values |
| `user.email:*@example.com` | `*` as any text, over the whole value, ignoring case. ASCII only; not for `user.ip`, `project`, `message` or in lists |
| `message:"sign-in failed"` | text anywhere in the message, ignoring the case of A to Z. ASCII only |
| `has:user.id` | events that have the field. Not for `transaction` or `project` |
| `!` before any of these | the opposite. An event without the field counts as empty, so `!level:error` matches it. The exception is `environment`: an event with no environment never matches `!environment:dev`, a negated list or a negated wildcard |
| `count():>=5` | at most one, with `>` or `>=`. Other aggregates and comparisons on fields are not supported |

An empty value (`level:""`), backslashes other than `\"`, control characters, `//regex//` values and a wildcard with no text (`level:*`, use `has:`) are refused. A wildcard's `*` matches line breaks too.

`evidence` is a search in the same subset, without `| by`, `| over` or `count()`. Each event's line is its time and message, then its `user.ip` and `user.id` where it has them, as `user.ip=192.0.2.1`. Unless it is the Alert's key value, redaction shows `user.id` as `[hidden]` when it holds anything but letters, digits and `_.:|-`, such as an email, a phone number or a name with a space, or when it is 7 to 15 digits, perhaps split by `.` or `-`, as that may be a phone number. At 13 to 19 digits it may also be hidden as a card number. A username-like ID, such as `eve.doe`, is kept. An Alert keyed on any other field, such as a tag, gets no Evidence Excerpts.

Each `input` record is an error event, `{ at, fields }`, with its fields by the names the search uses. Leave out a field the event lacks; an empty value is refused. Quote a tag's name in a `{ }` mapping, as YAML reads `[` there as a list.

```yaml
input:
  - { at: 2026-11-14T10:01:00Z, fields: { level: error, user.ip: 192.0.2.1, 'tags[route]': /sign-in } }
```

## Evidence Excerpts

`evidence` is an optional log query, in the rule's language. When the rule raises Alerts, the Agent runs it once over the last 15 minutes (or the rule's `every_minutes`, if longer), reading up to 1,000 lines, newest first. Each Alert gets the newest lines that contain every one of its key values as a whole word, ignoring case: at most 5, each cut to 500 characters. So `192.0.2.1` does not match `192.0.2.10`, a blank key value matches every line, and an IP must be spelt in the line as the key spells it (`2001:db8::1`, not `2001:DB8:0:0::1`). In a flood the 1,000 newest lines may leave some Alerts with none. If the query fails the Alerts are still raised, without excerpts; the failure is reported but not counted as a failed query. `test-rules` does not run the evidence query yet, so check it once by hand.

Every excerpt is redacted in the Agent before it leaves (ADR 0001):

1. Control and invisible characters are shown as escapes such as `\u{1b}`.
2. Values of fields named like secrets (`password`, `token`, `api_key`, `secret`, `cookie`, `session`, `authorization` and similar) become `[redacted]`, in JSON, escaped JSON, `key=value` and URL-encoded forms.
3. Bearer and Basic credentials, passwords in URLs, JSON Web Tokens, private keys, well-known API key shapes and long random-looking tokens become `[redacted]`.
4. A card number becomes `[redacted number]`: 13 to 19 digits, whole groups split by spaces or hyphens, that pass the Luhn check, with a 3 or 4 digit group just after them. A plain run of digits, such as a nanosecond timestamp, is checked only as a whole.
5. The part of an email address before the `@` (or `%40`) becomes `[hidden]`, unless that address is one of the Alert's key values.

Redaction errs towards hiding too much: an ID that looks random, or a long number, may be hidden. It cannot know where a secret with spaces ends, so `pass=correct horse` hides only `correct`, lower-case hex keys pass as hashes do, and a secret inside JSON escaped twice over may pass. Write the query so it reads only the lines people need. A key value over 500 characters is cut short, so it matches no line.

## Running the tests

```sh
node apps/agent/src/test-rules.ts <rules folder>                 # starts a throwaway Loki and Prometheus in Docker
node apps/agent/src/test-rules.ts <rules folder> --loki-url <url>  # uses a Loki you started with -auth.enabled=true
```

Loki starts only if a LogQL rule is tested, and Prometheus only if a PromQL rule is. Both are removed afterwards, also on Ctrl-C. Sentry rules need neither.

It exits 0 when every case passes, 1 when a rule file is bad, a case fails or the folder has no rules, and 2 for bad arguments.
