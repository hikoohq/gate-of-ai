[简体中文](./README.md) | English

[![Hikoo](https://img.shields.io/badge/Project-Hikoo-blue)](https://github.com/hikoohq/hikoo)
[![Releases](https://img.shields.io/badge/Desktop-Releases-blue)](https://github.com/hikoohq/gate-of-ai/releases/latest)
[![Website](https://img.shields.io/badge/Hikoo-Website-555)](https://hikoohq.com)
[![License](https://img.shields.io/badge/License-Apache--2.0-green)](./LICENSE)

# Gate of AI — Local Model Gateway

Gate of AI connects model providers to a local gateway and routes requests from Hikoo and other local tools. It runs inside Hikoo or in a standalone desktop window.

## Key Capabilities

- Configure upstreams with provider presets and discover available models.
- Organize routes into layered virtual model groups with session affinity, health probes, and policy-based failover.
- Bridge requests between Anthropic Messages, OpenAI Chat Completions, and OpenAI Responses, and supply headers required by the upstream.
- Isolate upstream credentials in the local Vault, and issue and revoke proxy endpoint credentials for other local tools.
- Configure network proxies globally or per upstream, and track per-request usage, costs, and budgets.

## Download & Install

This repository publishes the standalone Gate of AI installers. Choose the `Gate-of-AI-` installer for your operating system and architecture from [Gate of AI Releases](https://github.com/hikoohq/gate-of-ai/releases/latest).

To use it inside Hikoo, choose the corresponding `Hikoo-` installer from [Hikoo Releases](https://github.com/hikoohq/hikoo/releases/latest).

## Build from Source

Use Git, Node.js 22.12 or later, and pnpm 10.31.0. Start from this repository's root.

1. Check out the foundation next to this repository at the commit specified by `vortex.ref`. Skip cloning if the sibling checkout already exists.

   ```sh
   git clone https://github.com/hikoohq/vortex-of-ai.git ../vortex-of-ai
   git -C ../vortex-of-ai checkout --detach "$(cat vortex.ref)"
   ```

2. Install dependencies and build the foundation in the sibling `vortex-of-ai` directory.

   ```sh
   (cd ../vortex-of-ai && pnpm install --frozen-lockfile && pnpm run build)
   ```

3. Install dependencies and build the plugin and its UI assets in this repository.

   ```sh
   pnpm install --frozen-lockfile && pnpm run build
   ```

Run `pnpm run verify` for repository health, type and dependency boundary checks, and tests.

To run a step separately, use `pnpm run build` to build the plugin, `pnpm run typecheck` for type checking, `pnpm run test` for tests, or `pnpm run check:boundaries` for dependency boundary checks. Running `pnpm run test` separately requires a built `dist` directory.

## Related Repositories & License

- [Hikoo](https://github.com/hikoohq/hikoo) hosts the product overview and main app installers.
- [Vortex of AI](https://github.com/hikoohq/vortex-of-ai) supplies the desktop foundation and plugin runtime.
- This repository is licensed under [Apache-2.0](./LICENSE). See [NOTICE](./NOTICE) for attribution.
