# Alstead Workshop

**The local-first autonomous Personal Agent Harness & AI workstation — open source (Apache-2.0), zero mandatory account, zero telemetry.**

Alstead Workshop runs local models and frontier agents directly on your machine and lets you drive them from the Electron desktop app (Apple Developer ID signed & notarized macOS `v1.6.7` release feed; `v1.6.8` verified across macOS Apple Silicon, Windows 11 Native & WSL2 Ubuntu-24.04, iPhone Duo 5-posture `iOS 27.3`, Android Foldables, and Wear OS), single-origin web app, foldable-ready mobile app (**Galaxy Z Fold**, **Pixel Fold**, & **Apple iPhone Duo**), and Wear OS companion. Start locally in 5 seconds with no account required — or opt into **Alstead Anywhere** (or self-host [`infra/relay`](./infra/relay/README.md) free forever) for phone/watch remote control, push notifications, and encrypted backup.

## What makes Workshop different

- **Persistent Mode (`ALPHA` — Local-First Autonomous Execution):** Durable, SQLite-backed multi-iteration research & development engine with atomic worker leases, crash/restart recovery, context compaction & rotation, hardware-aware resource guards, non-destructive `artifact_append`/`artifact_patch` deliverables (`REPORT.md`, `EXECUTION_SUMMARY.md`, `CHANGES.diff`), isolated Git worktrees, and separated Artifact / Evidence / Rubric / opt-in Shell verification — built directly into the streamlined chat composer.
- **HALO Hands-Free Desktop Control & Kokoro-82M Neural Voice (macOS):** Provider-agnostic desktop control via 21 `halo_*` MCP tools, Accessibility + Set-of-Mark AX/DOM fusion, Dual-Model local Ollama Visual Grounder, NOCA anti-drift & credential/incognito privacy shields, bundled offline **Kokoro-82M** studio voices (8 voices), **Skydive** non-focus-stealing Voice HUD, and global `Cmd+Shift+Esc` emergency stop.
- **Co-Work & Team Agents (`L0–L4` Opt-In):** Five-tier trust ladder (`L0 Off` default), isolated guest Git worktrees (`.alstead/guest-worktrees/`), session-bound principal lockouts, instant Freeze & Revoke, A2A `agent-card.json`, unconditional outbound secret/IP/watchlist scrubbing, and `Alstead-Agent:` Git trailers.
- **Security Scan, Pre-Commit Gate & Optional Patchline Advisories:** 100% local deterministic secret, workflow, and prompt-injection scanner with custom keyword watchlist, UI Pre-Commit Gate, and opt-in Patchline dependency advisories (default `OFF`).
- **JEV Task-Aware Local Model Auto-Switching & Lane Auto-Tuner:** Automatically routes each turn across **`Quick` / `Code` / `Deep` / `Vision`** tiers with a **6-domain Stakes Guard**, transparent per-turn **`RoutingReceipt`** audit trails, atomic restart-safe `task-routing-policy.json` persistence, and a **1-click `$0` Local Model Benchmark & JEV Lane Auto-Tuner** in **Settings → Local models** (sequential 1-at-a-time streaming TTFT + `tok/s` measurement with guaranteed RAM auto-unload).
- **Nightly Dreaming & Morning Desk Brief (`$0` Local):** Opt-in local-only overnight briefing that inspects git pulse and agent board activity, synthesizes prioritized morning actions exclusively on loopback local models (`$0` cloud spend, randomized prompt-injection boundaries, immediate `keep_alive: 0` unload), and prefills the composer in one click.
- **Apple Silicon Metal + NVIDIA CUDA VRAM Telemetry & 1-Click Unload:** Live unified memory / GPU VRAM telemetry right in the workspace with 1-click model unload so local inference never starves your builds or browser.
- **9 BYOS Frontier Coding CLIs:** Bring your own subscriptions — drive **Claude Code**, **Codex**, **Gemini**, **Grok**, **Cursor**, **OpenCode**, **Hermes**, **Pi**, and **Muse** side by side with local models (Ollama, llama.cpp, MLX).
- **Pro IDE Engine:** Built-in **Ghostty WASM** terminal, inline diff editor, **6 Git hosts** (GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo, GitCafe), isolated **Git worktrees**, and **per-turn hidden-ref checkpoints** for instant diff and restore.
- **Safe-by-Default (`approval-required`) & Zero Telemetry:** New threads default to `approval-required` so agents never mutate files or run commands behind your back. Workshop ships with zero analytics or telemetry enabled by default.
- **Foldable Mobile (`Z Fold` / `Pixel Fold` / `iPhone Duo`) & Wear OS Companion:** Multi-pane mobile UI tuned for foldables (Cover, Flat, Book, Tabletop flex split) and phones plus a Wear OS companion with a Jetpack Compose 2D sprite stage and Bluetooth Data Layer quick-reply approvals. Connect over LAN, SSH, Tailscale, self-hosted [`infra/relay`](./infra/relay/README.md), or optional **Alstead Anywhere** cloud relay, push notifications, and encrypted backup.
- **Native Windows 11 & WSL2 Dual-Mode:** Verified native Windows 11 execution (with NTFS Git worktrees even when Developer Mode is off, ConPTY terminal, and `@napi-rs/keyring` DPAPI credential storage) alongside seamless **WSL2 (`Ubuntu-24.04`)** Dual-Mode and explicit platform-honest UI (macOS-only HALO & Kokoro-82M controls remain disabled on non-macOS hosts).

## Quick start (build & develop from source)

### Prerequisites

- **Node.js `24.13.1`** (pinned in [`.node-version`](./.node-version) for `mise`, `nvm`, or `fnm`)
- **pnpm `11.x`** (`corepack enable` or `pnpm` on `PATH`)
- Optional: [Vite+ (`vp`)](https://viteplus.dev/guide/) for direct `vp` invocations (also wired through `pnpm` scripts)

### Install, verify, and run

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm dev
```

`pnpm dev` starts the Workshop server and web UI without touching your live `userdata/`: a main checkout writes under `~/.alstead/workshop/dev/`, linked Git worktrees isolate state per worktree, and you can pass `--home-dir` / `--base-dir` and `--port` for custom isolation. Open the pairing URL printed in the terminal to launch the workspace.

### Build production server & desktop

```bash
pnpm build
node apps/server/dist/bin.mjs serve          # start the local server
node apps/server/dist/bin.mjs pair           # mint a pairing link for another device
```

Data lives in `~/.alstead/workshop`; set `ALSTEAD_WORKSHOP_HOME` to override. Migrating from T3 Code? Run `alstead import-t3-state` to copy your conversations and settings once.

## Connect your providers (BYOS + Local)

Install and authenticate any combination of local runtimes and coding CLIs on your machine:

| Provider                                    | Setup                                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Local Models** (Ollama / llama.cpp / MLX) | Auto-discovered with JEV routing & VRAM telemetry ([guide](./docs/user/local-models.md))                                                                |
| **Claude Code**                             | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`                                                               |
| **Codex**                                   | Install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login` (or managed setup in Settings)                                       |
| **Gemini**                                  | Install Gemini CLI or configure ACP / Antigravity ([guide](./docs/user/providers-acp.md))                                                               |
| **Grok**                                    | Install [Grok CLI](https://x.ai/cli) and run `grok login`                                                                                               |
| **Cursor**                                  | Install [Cursor CLI](https://cursor.com/cli) and run `agent login`                                                                                      |
| **OpenCode**                                | Install [OpenCode](https://opencode.ai) and run `opencode auth login`                                                                                   |
| **Hermes**                                  | Local ACP (`hermes-acp`): **Settings → Providers → Add provider → ACP Registry → Local command → `hermes-acp`** ([guide](./docs/user/providers-acp.md)) |
| **Pi**                                      | Configure Pi CLI ([guide](./docs/user/providers-pi.md))                                                                                                 |
| **Muse**                                    | Configure Muse CLI ([guide](./docs/user/providers-muse.md))                                                                                             |

### Verified Local Apple Silicon Benchmarks (`$0.00`, Auto-Unloaded)

Measured live inside **Settings → Local models → Run `$0` Local Benchmark** (and `node scripts/benchmark-local-models.ts`) on Apple M5 Max (128 GB unified memory, Ollama 0.40.21, sequential 1-at-a-time, `{"models":[]}` post-unload; decode throughput varies with system load and thermal state — e.g. `125–153 tok/s` observed on `qwen3-coder:30b`, `72–87 tok/s` on `qwen3.5-9b-quick`, `79–104 tok/s` on `Qwen4-35B-A3B`):

| Model                                         | Size    | TTFT    | Decode Speed    | Auto-Tuned JEV Lane |
| --------------------------------------------- | ------- | ------- | --------------- | ------------------- |
| `qwen3.5-9b-quick:q4km`                       | 5.29 GB | 1907 ms | **85.4 tok/s**  | `Quick`             |
| `qwen3-coder:30b`                             | 17.3 GB | 3209 ms | **149.1 tok/s** | `Code`              |
| `orcarouter/Qwen4-35B-A3B-abliterated:latest` | 30.8 GB | 3750 ms | **101.1 tok/s** | `Deep`              |
| `qwen3-coder-30b-a3b-abliterated:q5km`        | 20.2 GB | 3735 ms | 130.9 tok/s     | —                   |
| `qwen3.8-27b-uncensored:q4km`                 | 15.7 GB | 3947 ms | 29.6 tok/s      | —                   |

## Remote access: Direct, Self-Hosted Relay, or Alstead Anywhere

Workshop supports every connectivity model without locking you in:

1. **Direct (LAN, SSH, or Tailscale):**
   ```bash
   alstead serve --tailscale-serve   # expose on your tailnet over HTTPS
   alstead pair --tailscale          # print a pairing QR/link for phone or tablet
   ```
2. **Self-Hosted Relay (free forever):** Deploy [`infra/relay`](./infra/relay/README.md) on your own infrastructure for encrypted remote relay, push notifications, and cross-device discovery.
3. **Alstead Anywhere (optional):** Managed cloud relay, phone/watch push notifications, and planned encrypted off-device backup — strictly optional, never required for local open-source use.

## Documentation

User guides live in [docs/user/](./docs/user):

- [Install & first run](./docs/user/install.md) · [Welcome wizard](./docs/user/welcome-wizard.md) · [`v1.6.8` Screenshot Matrix](./docs/images/v1.6.8/MANIFEST.md)
- [Messages, Persistent Mode & Voice](./docs/user/composer.md) · [ACP providers (incl. `hermes-acp`)](./docs/user/providers-acp.md)
- [Local models & VRAM telemetry](./docs/user/local-models.md)
- [Permission modes (`approval-required` default)](./docs/user/permission-modes.md)
- [Remote access (LAN, SSH, Tailscale, Relay)](./docs/user/remote-access.md) · [Self-hosting `infra/relay`](./infra/relay/README.md)
- [Source control integrations (6 Git hosts)](./docs/user/source-control.md)
- [Terminal (Ghostty WASM)](./docs/user/terminal.md) · [Keyboard shortcuts](./docs/user/keybindings.md)
- [Project settings](./docs/user/project-settings.md) · [Background service](./docs/user/background-service.md)
- [Connect external agents over MCP](./docs/user/outside-agents.md) · [Telemetry policy (zero by default)](./docs/user/telemetry.md)

Contributing or working with coding agents on this repo? Read [CONTRIBUTING.md](./CONTRIBUTING.md), [CHANGELOG.md](./CHANGELOG.md), [SECURITY.md](./.github/SECURITY.md), [AGENTS.md](./AGENTS.md), [docs/internals/overview.md](./docs/internals/overview.md), and [docs/operations/development.md](./docs/operations/development.md).

## License & Attribution

Alstead Workshop is open source under the **Apache License, Version 2.0**. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

Alstead Workshop incorporates and builds upon foundational code from **T3 Code**, which is MIT licensed (`Copyright (c) 2026 T3 Tools Inc.`), with full attribution preserved in [NOTICE](./NOTICE) and [`./third-party-licenses/`](./third-party-licenses/).
