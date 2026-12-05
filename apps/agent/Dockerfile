# The Agent image. Build from the repository root, or from the root of the published source:
#   docker build -f apps/agent/Dockerfile -t nightgoose-agent .
# Node runs the Agent's TypeScript sources as they are. Only the Agent and the packages it
# imports reach the build (Dockerfile.dockerignore beside this file).
FROM node:26.13.0-trixie-slim@sha256:5adad64f9a1fca2d51972caa65983634c8a774eb300d72b20f7f2a0f60368072 AS deps
WORKDIR /app
RUN npm install --global pnpm@12.16.1
# LICENS[E] copies the published source's LICENSE (FSL, ADR 0003), so the terms travel with the
# image; the private repository has none at its root, and a glob may match nothing.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml LICENS[E] ./
COPY apps/agent/package.json apps/agent/
COPY packages/core/package.json packages/core/
COPY packages/protocol/package.json packages/protocol/
COPY packages/rule-format/package.json packages/rule-format/
COPY packages/adapters/source-loki/package.json packages/adapters/source-loki/
COPY packages/adapters/source-prometheus/package.json packages/adapters/source-prometheus/
COPY packages/adapters/source-sentry/package.json packages/adapters/source-sentry/
COPY packages/adapters/llm-anthropic/package.json packages/adapters/llm-anthropic/
RUN pnpm install --frozen-lockfile --prod --filter @nightgoose/agent...

FROM node:26.13.0-trixie-slim@sha256:5adad64f9a1fca2d51972caa65983634c8a774eb300d72b20f7f2a0f60368072
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app ./
COPY apps/agent/src apps/agent/src
COPY packages/core/src packages/core/src
COPY packages/protocol/src packages/protocol/src
COPY packages/rule-format/src packages/rule-format/src
COPY packages/adapters/source-loki/src packages/adapters/source-loki/src
COPY packages/adapters/source-prometheus/src packages/adapters/source-prometheus/src
COPY packages/adapters/source-sentry/src packages/adapters/source-sentry/src
COPY packages/adapters/llm-anthropic/src packages/adapters/llm-anthropic/src
# The Agent only dials out, so it exposes no port. Mount the config and rules read-only, for
# example at /etc/nightgoose, and pass the Source and LLM credentials as environment variables.
USER node
ENTRYPOINT ["node", "apps/agent/src/main.ts"]
CMD ["/etc/nightgoose/agent.yaml"]
