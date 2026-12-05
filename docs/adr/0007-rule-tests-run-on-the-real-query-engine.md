# Rule test cases run on the real query engine, in a throwaway container

A Detection Rule's test cases give Source records and the Alerts expected. To run them without the Team's Source, the test runner starts the Source's own engine in a throwaway Docker container (for LogQL, a pinned Loki image), writes each case's records to it and runs the rule's query. A rule therefore passes its tests only if the real engine fires as expected, so `pnpm check` and a Team's own CI need Docker. Rule files are YAML, the format of Sigma (ADR 0006), read strictly.

ADR 0010 amends this for Sentry: self-hosted Sentry is too heavy to start for rule tests, so Sentry rules use a strict subset of Sentry search, tested by our own evaluator, the first option below.

## Considered Options

- **Our own evaluator for part of each query language**: fast and needs no Docker, but it drifts from the vendor's behaviour, the same reason ADR 0006 rejected a home-made query language.
- **The vendor's offline tool (`logcli --stdin` for LogQL)**: lighter than a server, but every line shares one set of labels, so rules that split by label cannot be tested.
