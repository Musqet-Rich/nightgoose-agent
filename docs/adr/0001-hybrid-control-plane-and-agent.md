# Hybrid: SaaS Control Plane, customer-run Agent

Team telemetry is sensitive and security buyers resist handing logs and credentials to a vendor. So nightgoose is split: a customer-run Agent holds Source credentials, runs Detection Rules and queries logs in place; our SaaS Control Plane holds only Incidents, Alerts, short redacted Evidence Excerpts and redacted Analyst output. Raw logs never leave the customer's infrastructure, and the Control Plane never holds Source credentials.

## Considered Options

- **Shared SaaS that ingests every Team's logs**: simplest to build, but it makes us a store of attacker-laden, sensitive data and a high-value target, and it is a hard sell.
- **Fully self-hosted**: maximum trust, but it charges awkwardly (licence keys) and leaves us no hosted coordination layer. Kept as a later enterprise tier.
