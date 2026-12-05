# Sentry rules use a strict subset of Sentry search, tested by our own evaluator

Amends ADR 0007 for Sentry only, taking the option 0007 rejected ("our own evaluator for part of each query language") for this one Source. LogQL and PromQL rule tests still run on the real engine.

ADR 0007 tests each Detection Rule on the Source's own engine in a throwaway container. For Sentry that engine is self-hosted Sentry, whose own docs ask for at least 4 cores, 16 GB of memory and 16 GB of swap, and which takes minutes to start. That is too heavy for `pnpm check`, our CI and every Team's own CI, which is where rule tests must run.

So a Sentry rule's query is written in a strict, documented subset of Sentry search, and its test cases run on our own evaluator for that subset, in the Sentry adapter. The Agent sends the same search to the Team's Sentry, so the evaluator's job is only to agree with Sentry on the subset, and the subset is chosen so that agreement is easy to check.

1. **What a query is.** Sentry search terms, all of which must hold (Sentry's implicit AND between terms), then an envelope naming the grouping fields and the window:

   ```
   level:error tags[route]:/sign-in count():>=5 | by user.ip as ip | over 10m
   ```

   The search reads Sentry's errors dataset only. Each group of events in the window that meets the condition is one firing, and the envelope's `as` names become its fields, so they must be the rule's `group_by`. Without a `count()` condition, every group with an event fires.
2. **Only what we have confirmed.** The subset allows a field from a fixed list or `tags[name]`; `key:value`, quoted values, `!` to negate, lists such as `key:[a, b]`, `*` wildcards, `has:key`; and one `count()` condition compared with `>` or `>=`. Sentry returns only groups with an event, so a rule cannot fire on too few events, and `<` and `<=` are out. Each allowed construct behaves as Sentry's own search code on its main branch did when we read it on 5 December 2026 (an older self-hosted Sentry may differ): case-sensitive exact match, case-insensitive wildcards and `message` contains, an absent tag reading as empty, the window's start inclusive and its end exclusive. `docs/rule-format.md` lists the fields and states each behaviour. Everything else is out: `OR`, explicit `AND`, brackets, free text, comparisons on fields, other aggregates, array fields, special values such as `release:latest`, and the corner cases where Sentry treats a tag and a column differently (such as an empty value).
3. **Refused, never approximated.** A query with anything outside the subset fails its rule's tests in `test-rules`, and the Agent refuses to start with it, giving the reason. Nothing is ignored or quietly read another way.
4. **A thin envelope.** Sentry search has no text form for grouping or a time window; its events API takes them as parameters. The envelope only names them: `by` becomes the request's `field` list beside `count()`, and `over` its `start` and `end`. The `as` names map Sentry's dotted fields onto the rule's snake_case `group_by`, so `user.ip` can be the `ip` that Known Sources match. The search itself is sent as Sentry search, rebuilt from what the evaluator parsed, so Sentry gets the same search the evaluator tested.
5. **Evidence.** A Sentry rule's `evidence` is a search in the same subset, without the envelope or `count()`. Each event's line is its time and message, then its `user.ip` and `user.id`, so an Alert keyed on either can find its events. Emails and usernames are left out of lines. Unless it is the Alert's key value, redaction hides a `user.id` holding anything but letters, digits and `_.:|-` (an email, a phone number, a name with a space), or 7 to 15 digits alone; a username-like ID is kept (`docs/rule-format.md`).
6. **Checked against the real thing.** We Replay the Starter Pack's Sentry rules on a real Sentry before shipping them, and a Team should Replay a new Sentry rule over a window its Sentry still holds (`docs/agent.md`). Either catches a gap between the evaluator and Sentry.

The subset grows only by a PR that confirms the new construct's behaviour in Sentry's source or docs and tests it in the evaluator. Revisit if Sentry changes how a construct in the subset behaves, or if a light Sentry-compatible engine appears that a container can run in seconds.

## Considered Options

- **Real self-hosted Sentry in CI only**: true to ADR 0007 in CI, but `pnpm check` and Teams' CI could not run Sentry rule tests, the stack is slow and costly to start, and its upgrades are a project in themselves.
- **Drop Sentry for now**: no drift risk, but loses the Source holding most Teams' application errors.
- **Our evaluator for all of Sentry search**: ADR 0007's reason against it holds. Much of Sentry's behaviour is undocumented and varies by field and dataset, so a full evaluator would drift silently.
- **Grouping fields and window as wrapper keys**: no envelope to parse, but the wrapper is vendor-neutral (ADR 0006), and LogQL and PromQL already carry their window in the query. A Sentry-only key would be the first per-language field in the wrapper.
