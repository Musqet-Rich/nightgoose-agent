// A valid rule file for tests, using the `test-lines` engine defined in runner.test.ts.
export const GOOD = `
id: failed-sign-in-spike
name: Failed sign-in spike per IP
severity: high
source: app-logs
language: test-lines
every_minutes: 5
query: count failed > 2
group_by: [ip]
dedupe_window_minutes: 30
next_steps:
  - Check whether the IP belongs to a Known Source
tests:
  - name: three failures from one IP fire
    at: 2026-11-14T10:05:00Z
    input: [failed 192.0.2.1, failed 192.0.2.1, failed 192.0.2.1]
    fires:
      - ip: 192.0.2.1
  - name: two failures do not fire
    at: 2026-11-14T10:05:00.250Z
    input: [failed 192.0.2.1, failed 192.0.2.1]
    fires: []
`;
