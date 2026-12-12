# Alstead Open Source

**The local-first autonomous AI coding workstation — open source (Apache 2.0), zero mandatory account, zero telemetry.**

Alstead Open Source (**Alstead Workshop**) runs local models and frontier coding agents directly on your hardware and lets you drive them from the macOS/Windows/Linux Electron desktop app, single-origin web app, foldable-ready mobile app, and Wear OS companion. Start locally in 5 seconds with no account required — or self-host [`infra/relay`](./infra/relay/README.md) free forever (or opt into **Alstead Anywhere** for managed cloud relay and push notifications).

<p align="center">
  <img src="./docs/images/07-morning-desk-brief.png" alt="Alstead Workshop — Frosted-glass workspace with Morning Desk Brief, Quick Runs, Effort Presets, and Local Compute Bar" width="100%" />
</p>

> **Video Walkthrough:** _Demo video coming soon — will be embedded here ahead of public launch._

---

## Documentation & Guides

Everything you need to install, customize, benchmark, and run Alstead locally or across devices is included directly in this repository:

| Guide                                                                                                                                             | What It Covers                                                                                                                                         |
| :------------------------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **[Complete User Manual](./docs/USER-MANUAL.md)**                                                                                                 | 11-chapter end-to-end guide from first launch to power-user multi-agent workflows, custom themes/colors/backgrounds, JEV routing, and remote access.   |
| **[Complete FAQ](./docs/FAQ.md)**                                                                                                                 | 41 direct answers covering local models, RAM/VRAM safety, privacy, BYOS coding CLIs, appearance customization, mobile/watch pairing, and self-hosting. |
| **[Local Models & VRAM Telemetry](./docs/user/local-models.md)**                                                                                  | Setting up Ollama, llama.cpp, or MLX, auto-discovery, JEV lane routing, and 1-click RAM unload.                                                        |
| **[Self-Hosted Relay (`infra/relay`)](./infra/relay/README.md)**                                                                                  | Free forever, self-hostable relay for encrypted phone/watch remote access across networks.                                                             |
| **[Install & First Run](./docs/user/install.md)** · **[Welcome Wizard](./docs/user/welcome-wizard.md)**                                           | Installing from source or desktop builds and starting locally without an account.                                                                      |
| **[Permission Modes](./docs/user/permission-modes.md)** · **[Telemetry Policy](./docs/user/telemetry.md)**                                        | Why new threads default to `approval-required` (`Supervised`) and how zero-telemetry is enforced.                                                      |
| **[Remote Access](./docs/user/remote-access.md)** · **[Source Control](./docs/user/source-control.md)** · **[Terminal](./docs/user/terminal.md)** | LAN/SSH/Tailscale pairing, 6 Git hosts, Ghostty WASM terminal, and MCP outside-agent connections.                                                      |

---

## Feature Tour

### 1. JEV Task-Aware Local Model Auto-Switching & `$0` Lane Auto-Tuner

Stop burning frontier tokens on quick edits or waiting on a 35B model for a 1-line question. Workshop automatically routes turns across **`Quick` / `Code` / `Deep` / `Vision`** lanes with a transparent per-turn **`RoutingReceipt`**, a **6-Domain Stakes Guard** (keyword tripwire that escalates sensitive prompts to the `Deep` lane), and a **1-click `$0` Local Model Benchmark & JEV Lane Auto-Tuner** in **Settings → Local models** that benchmarks each local model one at a time and immediately unloads RAM (`keep_alive: 0`).

<p align="center">
  <img src="./docs/images/08-settings-local-models-tuner.png" alt="Settings — Local Models Hardware Detection & $0 Benchmark" width="49%" />
  <img src="./docs/images/09-settings-local-models-benchmarked.png" alt="Settings — Live $0 Local Benchmark & Optimal JEV Lanes Applied" width="49%" />
</p>

### 2. Nightly Dreaming & Morning Desk Brief (`$0` Local-Only by Design)

Opt in to wake up to a prioritized summary of your local git activity, uncommitted changes, and open Agent Board cards — with 1-click action buttons that prefill your composer. **Morning Desk Brief is hard-locked to `localOnly: true`**: it runs exclusively on your local loopback LLM (e.g., `127.0.0.1:11434` at `$0`) or deterministic offline fallback, with prompt-injection boundary markers and immediate `keep_alive: 0` unload. Your private code and git diffs never leave your machine.

### 3. Quick Runs, Effort Presets & Local-Only Chat Guard

Kick off common workflows in one click (**Review open PRs / diff**, **Triage & fix a bug**, **Design & build a feature**, or **Private local chat**), paired with instant `QUICK | THINK | DEEP` effort presets and `Supervised` (`approval-required`) safety defaults. **Private local chat** refuses to silently fall back to any cloud provider if no local inference server is linked.

<p align="center">
  <img src="./docs/images/06-composer-quickrun-deep.png" alt="Workspace Composer — Quick Runs & Effort Presets" width="100%" />
</p>

### 4. Custom Themes, Pure Custom Colors & Frosted-Glass Scenes

Make Workshop yours: choose from built-in Light/Dark/System palettes (**Alstead**, **Workshop Classic**, **Orchid**, **Grove**, **Ocean**, **Ember**, **Iris**), build custom color palettes with **Create theme**, or layer any of **14 built-in photography scenes** (plus **Upload a photo** for your own custom wallpaper) with live **Background dim** and **Panel opacity** frosted-glass controls — or choose **None** for clean solid custom colors.

<p align="center">
  <img src="./docs/images/17-settings-appearance-themes.png" alt="Appearance Settings — Custom Themes & Color Palettes" width="49%" />
  <img src="./docs/images/18-settings-appearance-scenes.png" alt="Appearance Settings — 14 Scenes, Custom Photo Upload & Glass Controls" width="49%" />
</p>

### 5. 9 BYOS Frontier Coding CLIs + Local Models Side-by-Side

Bring your own subscriptions — drive **Claude Code**, **Codex** (including local Ollama `/v1/responses` support with automatic developer-message coalescing), **Gemini**, **Grok**, **Cursor**, **OpenCode**, **Hermes**, **Pi**, and **Muse** alongside Ollama, llama.cpp, and MLX.

<p align="center">
  <img src="./docs/images/10-settings-providers.png" alt="Settings — BYOS Frontier & Local Providers" width="49%" />
  <img src="./docs/images/11-settings-scheduled-tasks.png" alt="Settings — Scheduled Tasks" width="49%" />
</p>

### 6. Pro IDE Engine, Foldable Mobile & Wear OS Companion

- **Built-in Ghostty WASM Terminal**, inline diff viewer, isolated **Git worktrees**, per-turn hidden-ref checkpoints, and **6 Git hosts** (GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo, GitCafe).
- **Apple Silicon Unified Memory & NVIDIA CUDA VRAM Telemetry** right in the top bar with **1-click model unload**.
- **Foldable Mobile (`apps/mobile`) & Wear OS (`apps/wear`)** companions with live Local Compute telemetry, Morning Desk Brief, and Agent Board management over LAN, SSH, Tailscale, self-hosted [`infra/relay`](./infra/relay/README.md), or optional **Alstead Anywhere**.

---

## Quick Start (Build & Run from Source)

### Prerequisites

- **Node.js `24.13.1`** (via `mise`, `nvm`, or official installer)
- **pnpm `11.x`** (`corepack enable` or `pnpm` on `PATH`)
- Optional: [Ollama](https://ollama.com) running locally on `http://127.0.0.1:11434` for `$0` local models, JEV auto-routing, and Morning Desk Brief

### Install, Verify, and Launch

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm dev
```

`pnpm dev` starts the Workshop server and web UI with isolated worktree-local state so it never touches your live `~/.alstead/workshop` data. Open the pairing URL printed in your terminal to launch the workspace.

### Build Production Server & Desktop

```bash
pnpm build
node apps/server/dist/bin.mjs serve          # start the local server
node apps/server/dist/bin.mjs pair           # mint a pairing link for another device
```

Data lives in `~/.alstead/workshop` (`0700` userdata/backups, `0600` SQLite state & policy files); set `ALSTEAD_WORKSHOP_HOME` to override.

---

## Verified Local Apple Silicon Benchmarks (`$0.00`, Auto-Unloaded)

Measured live inside **Settings → Local models → Run `$0` Local Benchmark** (and `node scripts/benchmark-local-models.ts`) on Apple M5 Max (128 GB unified memory, Ollama `0.40.21`, sequential 1-at-a-time, `{"models":[]}` post-unload; decode throughput varies with system load and thermal state — e.g., `125–153 tok/s` on `qwen3-coder:30b`, `72–87 tok/s` on `qwen3.5-9b-quick`, `79.8–103.8 tok/s` on `Qwen4-35B-A3B`):

| Model                                         | Size    | TTFT    | Decode Speed    | Auto-Tuned JEV Lane |
| :-------------------------------------------- | :------ | :------ | :-------------- | :------------------ |
| `qwen3.5-9b-quick:q4km`                       | 5.29 GB | 1907 ms | **85.4 tok/s**  | `Quick`             |
| `qwen3-coder:30b`                             | 17.3 GB | 3209 ms | **149.1 tok/s** | `Code`              |
| `orcarouter/Qwen4-35B-A3B-abliterated:latest` | 30.8 GB | 3750 ms | **101.1 tok/s** | `Deep`              |
| `qwen3-coder-30b-a3b-abliterated:q5km`        | 20.2 GB | 3735 ms | 130.9 tok/s     | —                   |
| `qwen3.8-27b-uncensored:q4km`                 | 15.7 GB | 3947 ms | 29.6 tok/s      | —                   |

> **Honest Note on Stakes Guard:** Workshop's 6-domain Stakes Guard is a fast lexical **keyword tripwire** designed to bump obvious high-stakes prompts (medical, safety, legal, financial, security, destructive) to your `Deep` lane. It is a helpful routing heuristic, not a safety guarantee.

---

## Remote Access: Direct, Self-Hosted Relay, or Alstead Anywhere

1. **Direct (LAN, SSH, or Tailscale):**
   ```bash
   alstead serve --tailscale-serve   # expose on your tailnet over HTTPS
   alstead pair --tailscale          # print a pairing QR/link for phone or tablet
   ```
2. **Self-Hosted Relay (free forever):** Deploy [`infra/relay`](./infra/relay/README.md) on your own server for encrypted remote relay, push notifications, and cross-device discovery.
3. **Alstead Anywhere (optional):** Managed cloud relay, phone/watch push notifications, and planned encrypted off-device backup — strictly optional, never required for local open-source use.

---

## Contributing, Security & Internals

- [CONTRIBUTING.md](./CONTRIBUTING.md) · [CHANGELOG.md](./CHANGELOG.md) · [SECURITY.md](./.github/SECURITY.md)
- [AGENTS.md](./AGENTS.md) · [Architecture Overview](./docs/internals/overview.md) · [Development Guide](./docs/operations/development.md)

---

## License, Attribution & Trademarks

- **License:** Open source under the **Apache License, Version 2.0** — see [LICENSE](./LICENSE).
- **Attribution (`NOTICE`):** Original design, JEV local model router, Morning Desk Brief, Agent Board, and visual studio by **ASV Labs LLC**. Redistributions and derivative works must preserve [NOTICE](./NOTICE) per Apache 2.0 Section 4(d).
- **Trademarks:** `"Alstead"`, `"Alstead Open Source"`, `"Alstead Workshop"`, `"Alstead Anywhere"`, and `"ASV Labs"` are trademarks of **ASV Labs LLC** — see [TRADEMARKS.md](./TRADEMARKS.md).
- **Upstream Credit:** Derived in part from **T3 Code** (`Copyright (c) 2026 T3 Tools Inc.`, MIT License), with full upstream notices preserved in [LICENSE](./LICENSE) and [third-party-licenses/](./third-party-licenses).
