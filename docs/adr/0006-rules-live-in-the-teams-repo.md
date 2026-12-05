# Detection Rules live in files the Team controls, in the Source's query language

Each Detection Rule is the Source's native query (LogQL, PromQL, a Sentry query) inside a vendor-neutral wrapper (name, severity, grouping key, Dedupe Window, next steps, test cases), kept in files the Team controls on the Agent's host and read by the Agent directly. A private git repo is recommended, not required: it gives rule changes review and history and makes Starter Pack updates easy. The Team gets the files onto the host its own way (a pull with its own deploy key, the image, a mounted folder); nightgoose never has access to them. The Control Plane never sends rules or queries to the Agent, so a compromised Control Plane cannot widen what an Agent reads or quietly disable detection (Known Sources only mark Alerts in the Control Plane; the Agent never suppresses anything because of them), and in a repo, rule changes get the Team's own code review.

## Considered Options

- **A home-made cross-vendor query language**: portable, but a large project and always behind each vendor. Sigma import (an open detection-rule standard) gives portability later instead.
- **Rules edited in our web app and pushed to Agents**: friendlier, but turns the Control Plane into a way to steer every Agent.
