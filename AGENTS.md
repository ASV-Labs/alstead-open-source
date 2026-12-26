# Alstead Workshop (`alstead-workshop`)

Alstead Workshop is a local-first autonomous coding and AI workstation (Apache-2.0 open source, derived from T3 Code (MIT)). A Node/Effect WebSocket server orchestrates local inference (JEV task-aware model auto-switching + Metal/CUDA VRAM telemetry) and 9 BYOS frontier coding CLIs (Claude Code, Codex, Gemini, Grok, Cursor, OpenCode, Hermes, Pi, Muse) across web, Electron desktop, foldable mobile (React Native), and Wear OS / Galaxy Watch surfaces.

Active release branches are maintained in the repository.

## Core engineering principles

### 1. Local-first, zero-account, zero-telemetry by default

- Every core feature works offline/locally with **no mandatory account** and **zero telemetry** enabled by default.
- Optional **Alstead Anywhere** (managed cloud relay, push notifications, encrypted backup) and self-hostable **`infra/relay`** exist as strictly opt-in capabilities — never gate local open-source workflows behind sign-in.
- Release builds may include Alstead's signed update/runtime manifest verified via baked digests / Ed25519 `SHA256SUMS`; source builds must not phone home unless explicitly configured.

### 2. Safe-by-default security boundaries

- Default thread permission mode is **`approval-required`**. Never weaken command approval, workspace-root containment (`WorkspacePaths`), auth scopes (`CLIENT_GUARDED_RPC_SCOPES`), or secret handling.
- **Never commit or print secrets**, tokens, `.env` files, or pairing URLs.
- **Never touch live user state.** `~/.alstead/workshop` and `~/.haven/userdata` hold live user databases. Read-only snapshot copies into worktree-local test sandboxes are fine; never start a dev server against live user state or mutate/delete user repositories.
- **Never kill processes by pattern.** Never run `pkill -f` or `pgrep | kill`. Terminate only PIDs you spawned or verified port owners whose working directory matches your worktree.
- **Never bake localhost origins in dev.** Do not set `VITE_HTTP_URL` or `VITE_WS_URL` in dev; Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known` on a single origin.

### 3. Performance & reliability without compromise

- Guard against silent hangs and zombie runs (`InferenceWatchdog.ts` / `createStalledRunWatchdog`) and avoid repeated refresh spam for deleted/missing workspace directories (`ProjectEnrichmentService.ts`).
- Watch for WebSocket payload bloat, GPU-spiking continuous animations, and slow virtualized lists.
- Keep server handlers thin and orchestration pure: complexity belongs in Effect services and provider adapters, not transport glue or React views.

### 4. Multi-surface discipline

Alstead Workshop spans **web** (`apps/web`), **desktop** (`apps/desktop`), **mobile** (`apps/mobile`, including foldable layouts), **watch**, and optional **relay** (`infra/relay`). When changing shared behavior, check:

- **Entry points:** Chat view, Settings, command palette, and keybindings.
- **Clients & shared runtime:** Shared client logic belongs in `packages/client-runtime`.
- **Contracts:** Wire schemas live in `packages/contracts` and are strictly additive (backward-compatible across mixed client/server versions).
- **Providers & source control:** Account for all 9 coding CLI adapters (`packages/provider-*`) and 6 Git host adapters (`packages/source-control-*`).
- **Connection modes:** Local, LAN, SSH, Tailscale, self-hosted `infra/relay`, and Alstead Anywhere.

## Toolchain & verification gates

Always run Node/pnpm commands with **Node `24.13.1`** (`packageManager: pnpm@11.10.0`):

```bash
mise exec node@24.13.1 -- pnpm install
mise exec node@24.13.1 -- pnpm typecheck
mise exec node@24.13.1 -- pnpm test
```

For fast inner-loop verification during scoped edits, run targeted package tests and typechecks before finishing with full gates when requested:

```bash
# Server targeted tests & typecheck
mise exec node@24.13.1 -- pnpm --filter @alstead/server test <path-to-test>
mise exec node@24.13.1 -- pnpm --filter @alstead/server typecheck

# Web targeted tests & typecheck
mise exec node@24.13.1 -- pnpm --filter ./apps/web test <path-to-test>
mise exec node@24.13.1 -- pnpm --filter ./apps/web typecheck
```

### Testing rules

- Every bug fix, reliability guard, or security hardening change ships with focused automated tests (including negative/regression tests).
- Use deterministic virtual/fake clocks (`vi.useFakeTimers()` or Effect `TestClock`) rather than real sleeps or flaky timeouts.
- The server is event-sourced: in integration tests, drain `OrchestrationEffectWorkerV2.drain` or await explicit persisted events / `Deferred` handles rather than polling.
- Do not write brittle tests that only assert static markup props or mirror implementation details.

## Repository layout

- `apps/server`: Effect-based WebSocket/HTTP server, orchestration v2, local inference gateway & watchdog, JEV task router, VRAM telemetry, project/workspace services, checkpoints, MCP. Read [docs/internals/effect-services.md](./docs/internals/effect-services.md) before adding server services.
- `apps/web`: React + Vite UI (Ghostty WASM terminal, inline diff editor, onboarding wizard, settings).
- `apps/desktop`: Electron desktop shell bundling the server and native integrations.
- `apps/mobile`: React Native app for iOS, Android, foldables (`Z Fold` / `iPhone Duo`), and watch companion integrations.
- `packages/contracts`: Effect/Schema wire contracts and shared permission scope definitions.
- `packages/shared`: Subpath-exported runtime utilities (no barrel export).
- `packages/client-runtime`: Client state and RPC orchestration shared across web and mobile.
- `packages/provider-*` & `packages/source-control-*`: Adapters for the 9 coding CLIs and 6 Git hosts.
- `infra/relay`: Self-hostable relay for remote access, push notifications, and discovery.

## Code & UI conventions

- **Effect services:** Keep `ws.ts` RPC handlers, HTTP routes, and MCP tools thin — decode input, call one service method, map typed errors.
- **Client mutations:** Use `createEnvironmentRpcCommand`, register protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI availability with `permissionAtom` while keeping server checks authoritative.
- **UI primitives (`apps/web/src/components/ui`):** Pick an existing `variant` or `size`; never restyle primitives via `className` (`shadcn/no-restyle` enforces this). Layout classes (`flex`, `w-*`, `m-*`, `gap-*`) belong on parent containers.
- **Type safety:** Prefer inferred types and strict schemas; avoid `any`.
- **Attribution & legacy keys:** Keep MIT attribution to T3 Code in [LICENSE](./LICENSE). Maintain backward compatibility for legacy internal package names (`@alstead/*`), `T3CODE_*` env vars, and `~/.haven` / `t3.json` storage keys when reading existing user installations.

## Git & workflow hygiene

- Never commit implementation scratchpads or `.plans/` artifacts.
- Never run `git push`, `git reset --hard`, or `git checkout .` on shared worktrees unless explicitly instructed by the maintainer.
- Use clear conventional commit titles (`fix(server): ...`, `feat(web): ...`, `docs: ...`).
- Do not open pull requests or modify production infrastructure without explicit maintainer approval.
