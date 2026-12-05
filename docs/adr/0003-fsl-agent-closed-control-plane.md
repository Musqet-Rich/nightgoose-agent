# FSL for the Agent and rules, closed Control Plane

Customers must be able to read the code that runs in their infrastructure with their credentials, so the Agent, everything it imports (core, protocol, rule format, Source and LLM adapters) and the Starter Pack are source-available under the Functional Source License (becomes Apache 2.0 after two years, bars competing SaaS resale). The Control Plane and web app stay closed for now. AGPL was rejected because it deters some buyers; fully closed was rejected because an unreadable Agent holding credentials is a hard sell.

The monorepo stays private. The source-available subset is published to a separate public repo as part of each Agent release, so public code never runs on our private CI runner.
