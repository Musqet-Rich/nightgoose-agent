# nightgoose Agent

The nightgoose Agent runs in your own infrastructure. It runs your Detection Rules against your Sources, raises Alerts, and has your own LLM account explain them. Only Alerts, redacted Evidence Excerpts and redacted Analyst output leave it, to the nightgoose Control Plane. This is its full source, with the Starter Pack of Detection Rules, so you can read the code that holds your credentials.

1. **Running the Agent:** `docs/agent.md`.
2. **Writing Detection Rules:** `docs/rule-format.md`, with the Starter Pack in `starter-pack/`.
3. **What the Agent sends:** `docs/protocol.md`.

## Verifying an image

Each image at `ghcr.io/musqet-rich/nightgoose-agent` is built by this repo's `release` workflow from a version tag. The build's provenance and its SBOM are signed with GitHub artifact attestations. Find the version's digest, check both against it, then run the image by that digest, never by its tag, which could be moved:

```sh
IMAGE=ghcr.io/musqet-rich/nightgoose-agent
VERSION=v0.1.1
DIGEST=$(docker buildx imagetools inspect "$IMAGE:$VERSION" --format '{{json .Manifest.Digest}}' | tr -d '"')
CHECK="--repo Musqet-Rich/nightgoose-agent --signer-workflow Musqet-Rich/nightgoose-agent/.github/workflows/release.yml --source-ref refs/tags/$VERSION --deny-self-hosted-runners"
gh attestation verify "oci://$IMAGE@$DIGEST" $CHECK
gh attestation verify "oci://$IMAGE@$DIGEST" $CHECK --predicate-type https://spdx.dev/Document/v2.3
docker run ... "$IMAGE@$DIGEST"
```

The first proves the image was built by this repo's `release` workflow, on GitHub's own runners, from the tag in `VERSION`. The second proves the SBOM (SPDX 2.3) is that build's.

## Building it yourself

```sh
pnpm install --frozen-lockfile
pnpm check                       # needs Docker: rule tests run on real Loki and Prometheus
docker build -f apps/agent/Dockerfile -t nightgoose-agent .
```

## Licence

The Functional Source License, Version 1.1, with Apache 2.0 as the future licence (FSL-1.1-ALv2): see `LICENSE`. You may use, change and share the Agent for any purpose except offering a competing product or service. Two years after each version is published, that version is also yours under the Apache License, Version 2.0.
