# Contributing to Alstead Workshop

Thank you for your interest in contributing to **Alstead Workshop** (`ASV-Labs/alstead-open-source`). Alstead Workshop is an open-source (Apache-2.0), local-first autonomous coding and AI workstation built for privacy, speed, and developer control.

## Prerequisites & Local Setup

Alstead Workshop standardizes on **Node.js `24.13.1`** (pinned in [`.node-version`](./.node-version) and managed via [`mise`](https://mise.jdx.dev/)) and **`pnpm` `11.10.0`**, with [Vite+ (`vp`)](https://viteplus.dev/guide/) wired through workspace scripts.

```bash
# Install dependencies using the pinned Node toolchain
mise exec node@24.13.1 -- pnpm install

# Start the local server + web app with isolated worktree state
mise exec node@24.13.1 -- pnpm dev
```

`pnpm dev` keeps development state separate from live `userdata/` (writing `dev/` under `~/.alstead/workshop` on a main checkout, isolating per worktree in linked worktrees, and accepting `--home-dir` / `--base-dir` and `--port` for custom isolation). Open the pairing URL printed by the dev runner to authenticate your browser session.

For deeper architecture and multi-surface runbooks, read:

- [AGENTS.md](./AGENTS.md) — engineering principles, workspace map, and testing rules
- [docs/internals/overview.md](./docs/internals/overview.md) — system architecture and orchestration overview
- [docs/operations/development.md](./docs/operations/development.md) — dev runner flags, desktop packaging, and checks

## Verification Commands

Run the smallest focused verification during iteration and the required gates before opening a pull request:

```bash
# Typecheck all workspaces
mise exec node@24.13.1 -- pnpm typecheck

# Build all apps
mise exec node@24.13.1 -- pnpm build

# Run targeted tests via Vite+ (vp)
mise exec node@24.13.1 -- pnpm exec vp test run <path-to-test>

# Run the full test suite
mise exec node@24.13.1 -- pnpm test

# Format code and verify lint / unused exports
mise exec node@24.13.1 -- pnpm exec vp fmt
mise exec node@24.13.1 -- pnpm lint
mise exec node@24.13.1 -- pnpm knip:check
```

If you have `vp` installed globally, `vp test run <path-to-test>` and `vp fmt` can also be invoked directly under Node `24.13.1`.

## Core Engineering Standards

### Zero-Telemetry & Privacy-First Commitment

- **Zero product telemetry:** Do not introduce product analytics, tracking IDs, fingerprinting, or unsolicited network calls. Source builds must operate fully offline without phoning home.
- **Zero mandatory account:** Every core local workflow must remain usable without sign-in. Optional remote relay capabilities (`infra/relay` or Alstead Anywhere) must remain strictly opt-in.
- **User-controlled diagnostics:** Diagnostic export (OTLP) is disabled by default and sends data only to endpoints explicitly configured by the user. See [docs/user/telemetry.md](./docs/user/telemetry.md).

### Security-First Local-Only Defaults

- **Safe-by-default execution:** New threads default to `approval-required` ([docs/user/permission-modes.md](./docs/user/permission-modes.md)). Never weaken command approval gates, workspace-root containment (`WorkspacePaths`), RPC permission scopes (`CLIENT_GUARDED_RPC_SCOPES`), or Electron `contextIsolation`.
- **No secrets or personal paths:** Never commit API keys, tokens, `.env` files, pairing URLs, private IP addresses, or local machine paths.
- **Private vulnerability disclosure:** Do not report security vulnerabilities in public issues or pull requests. Follow [.github/SECURITY.md](./.github/SECURITY.md).

### Code, Architecture & Testing Guidelines

- **One problem per PR:** Keep pull requests focused, small, and easy to review.
- **Thin transport boundaries:** Keep WebSocket RPC handlers, HTTP routes, and MCP tools thin—decode inputs, delegate to Effect services, and map typed errors.
- **Backward-compatible contracts:** Wire schemas in `packages/contracts` must remain strictly additive across mixed client/server versions.
- **Strict TypeScript & UI discipline:** Prefer inferred types and strict schemas; avoid `any`. For UI primitives in `apps/web/src/components/ui`, use existing `variant` / `size` props rather than restyling primitives via `className`.
- **Deterministic tests required:** Every bug fix, reliability guard, and security hardening change must include focused automated tests (including negative/regression tests). Use deterministic virtual clocks (`vi.useFakeTimers()` or Effect `TestClock`) and await explicit persisted events instead of polling or real sleeps.
- **Multi-surface awareness:** When changing shared behavior, consider web (`apps/web`), Electron desktop (`apps/desktop`), foldable mobile & Wear OS (`apps/mobile`), shared runtime (`packages/client-runtime`), and self-hosted relay (`infra/relay`).
- **Conventional commit titles:** Use plain-language conventional titles such as `fix(server): bound runaway inference runs` or `feat(web): add VRAM unload confirmation`.

## Pull Request Checklist

Before requesting review, confirm that:

- [ ] Your PR solves one clearly scoped problem and references any related issue.
- [ ] Focused automated tests (including regression/negative cases) pass with `vp test run`.
- [ ] `pnpm typecheck`, `pnpm build`, and `vp fmt` / `pnpm lint` succeed with exit code `0`.
- [ ] Local-only defaults, `approval-required` safety boundaries, and zero-telemetry guarantees are preserved.
- [ ] No secrets, tokens, `.env` files, private paths, or PR-only binary assets are included.
- [ ] Documentation is updated if user-facing behavior, configuration, or wire contracts changed.

## License & Upstream Attribution

Alstead Workshop is open source under the **Apache License 2.0** (see [LICENSE](./LICENSE) and [NOTICE](./NOTICE)).

Alstead Workshop is derived from **T3 Code**, which is MIT licensed (`Copyright (c) 2026 T3 Tools Inc.`), with full upstream copyright and license attribution preserved in [LICENSE](./LICENSE) and [NOTICE](./NOTICE). Contributions submitted to this repository are licensed under the Apache License 2.0.
