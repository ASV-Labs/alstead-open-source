# Alstead Workshop

**The local-first autonomous Personal Agent Harness & AI workstation — open source (Apache-2.0), zero mandatory account, zero telemetry.**

Alstead Workshop runs local models and frontier agents directly on your machine and lets you drive them from the Electron desktop app (Apple Developer ID signed & notarized macOS `v1.6.7` release feed; `v1.6.8` source-verified across macOS Apple Silicon, Windows 11 Native & WSL2 Ubuntu-24.04, iPhone Duo 5-posture `iOS 27.3`, Android Foldables, and Wear OS), single-origin web app, foldable-ready mobile app (**Galaxy Z Fold**, **Pixel Fold**, & **Apple iPhone Duo**), and Wear OS companion. Start locally in 5 seconds with no account required — or opt into [**Alstead Online**](./docs/user/alstead-online.md) (`https://alstead.asv-labs.com`, also referred to as **Alstead Anywhere**), or self-host [`infra/relay`](./infra/relay/README.md) free forever, for multi-computer browser control, scoped `alst_` MCP memory keys, Team Agents Cloud Shadow directory, and managed phone/watch remote control.

> **New here?** Read the [**Complete User Manual**](./docs/USER-MANUAL.md), browse the [**Complete FAQ**](./docs/FAQ.md), or explore the [**`v1.6.8` Screenshot Matrix**](./docs/images/v1.6.8/MANIFEST.md).

## What makes Workshop different

- **External Agent Systems Hub (`/mcp` + Portable `SKILL.md`):** Connect **Grokbot**, **Claude & Claude Duet**, **ChatGPT (Web, Android/iOS, Desktop)**, **Dot**, **Claude Code**, **Codex**, or stdio/shell bots directly into your local Workshop from **Settings → Connections → External agent systems**. Includes dynamic **Public HTTPS origin** (zero env vars, zero restart), SSRF-hardened **Test reachability** diagnostics, 7-client **Connect agent…** presets with 1-click **Copy/Download `SKILL.md`**, hard permission ceilings (`Read only` default through `Full access`), scrollable OAuth 2.1 `/connect-agent` approval, `alstead mcp-bridge` / `alstead mcp-call`, and 1-click per-agent revocation.
- **Persistent Mode (`ALPHA`) & 1-Click Overnight Work:** Durable, SQLite-backed multi-iteration research & development engine with atomic worker leases, crash/restart recovery, context compaction & rotation, hardware-aware resource guards, non-destructive `artifact_append`/`artifact_patch` deliverables (`REPORT.md`, `EXECUTION_SUMMARY.md`, `CHANGES.diff`), isolated Git worktrees, and separated Artifact / Evidence / Rubric / opt-in Shell verification. Launch directly from the streamlined composer or via **Overnight Work** presets (**Code Cleanup**, **Bug Hunt**, **Feature Build**, **Research Report**) with token/runtime ceilings (`1–12` hours), safe approval ceilings, and optional nightly cron scheduling.
- **HALO Hands-Free Desktop Control & Kokoro-82M Neural Voice (macOS):** Provider-agnostic desktop control via 21 `halo_*` MCP tools, Accessibility + Set-of-Mark AX/DOM fusion, Dual-Model local Ollama Visual Grounder, NOCA anti-drift & credential/incognito privacy shields, bundled offline **Kokoro-82M** studio voices (8 voices), **Skydive** non-focus-stealing Voice HUD, Whisper + Silero VAD + Slop-to-Prompt cleanup, and global `Cmd+Shift+Esc` emergency stop.
- **Co-Work & Team Agents (`L0–L4` Opt-In):** Five-tier trust ladder (`L0 Off` default), isolated guest Git worktrees (`.alstead/guest-worktrees/`), session-bound principal lockouts, instant Freeze & Revoke, A2A `agent-card.json`, unconditional outbound secret/IP/watchlist scrubbing, and `Alstead-Agent:` Git trailers.
- **Security Scan, Pre-Commit Gate & Optional Patchline Advisories:** 100% local deterministic secret, workflow, and prompt-injection scanner with custom keyword watchlist, UI Pre-Commit Gate, and opt-in Patchline dependency advisories (default `OFF`).
- **JEV Task-Aware Local Model Auto-Switching & 6-Category Real-Work Benchmarks:** Automatically routes each turn across **`Quick` / `Code` / `Deep` / `Vision`** tiers with a **6-domain Stakes Guard**, transparent per-turn **`RoutingReceipt`** audit trails, and atomic `task-routing-policy.json` persistence. In **Settings → Local models**, run stoppable, resumable **`$0` Real-Work Benchmarks** across **6 categories** (**Speed**, **Coding** in an isolated child process, **Using tools**, **Long docs**, **Everyday**, and **Vision**), persisted in SQLite per computer and quantization with guaranteed RAM auto-unload.
- **Unified Local Model Recommender, Abliterated Catalog & Opt-Out Trending:** Single consolidated catalog featuring **3-tier hardware picks** (_Fast & smaller_, _Sweet spot — Recommended_, _Larger & smarter_) with **pre-download `tok/s` estimates**, a hardware-graded **Abliterated / Uncensored** section with maker provenance and upfront accuracy disclaimer, opt-out **`Popular right now`** zero-telemetry trending feed (`Turn off` toggle), installed-weight detection across **Ollama**, **LM Studio**, and **local MLX caches**, and registry/owner-qualified tag pulls (`hf.co/Org/Model:Quant`, `owner/model:tag`).
- **Nightly Dreaming & Morning Desk Brief (`$0` Local + Overnight Digest):** Opt-in local-only overnight briefing that inspects git pulse, agent board activity, and last-24h **Overnight Runs** (branch, commit count, test verdict, deliverables, and open questions), synthesizes prioritized morning actions exclusively on loopback local models (`$0` cloud spend, randomized prompt-injection boundaries, immediate `keep_alive: 0` unload), and supports 1-click **Open thread**, **Review diff**, or **Resume**.
- **Inline Compare Models & Lightweight Swarm Mode (`/swarm` + Saved Swarms):** Toggle **Compare models** in the composer to stream **2–4 local + frontier models** side-by-side in isolated worktrees with live `tok/s`, latency, and cost badges, broadcast follow-ups, and collapse to the winner via **Continue with this model**. Or launch **Swarm Mode** for single-prompt **`Review` (2–5 agents)** cross-review synthesis or **`Compare` (2–10 agents)** side-by-side replies with per-computer scheduling, **4 built-in presets** + custom **Saved Swarms**, and explicit **Isolated** (prompt-only) vs. **Tool-Enabled Research** policy.
- **Auto-Tested Interactive Artifacts & Versioned App Studio:** Generated HTML apps run an automatic **`autoVerify`** headless Chromium gate with a **2-retry self-heal loop** and **`Tested in browser`** badge. Refine artifacts in the versioned **App Studio** (`Preview | Code | Changes` diff tabs, revision history, `.html` export, inline **Theme colors**, and sandboxed **Edit text** via `postMessage` — always preserving `sandbox="allow-scripts allow-forms"`).
- **Personal Intelligence / Memory Hub (`/memory`):** Local-first SQLite memory hub organized into **`Identity`**, **`People`**, **`Work`**, and **`Preferences`** with an interactive **Memory Brain Map**, **`Bring in past conversations`** importer for **ChatGPT** and **Claude** exports (with mandatory candidate review before saving), opt-in **Edit-Driven Preference Learning** proposals, and an authoritative server-side **Outbound Consent Gate** (`ask_always` default, `allow_trusted_search`, `never_send_memories`) before memories ever touch web search or cloud frontier models.
- **Multi-Machine Cluster Telemetry, `"Is There Room?"` Routing & SHA-256 LAN Model Sync:** Pool live telemetry across all paired computers right from the top-bar cluster badge and switcher (**remote Load / Unload** without switching sessions). Inspect **Compute Cluster** (`Online | Offline | Usable Memory`, `Library | Activity`), route prompts automatically to the node with capacity headroom, and pull verified Ollama weights directly from peer nodes over private-network/Tailscale **SHA-256 LAN Model Sync**.
- **Custom Themes & Frosted-Glass Desktop Background Scenes:** 7 built-in color palettes (_Alstead_, _Workshop Classic_, _Orchid_, _Grove_, _Ocean_, _Ember_, _Iris_) plus live Theme Color Picker and VS Code theme import. On desktop and web, choose from **13 bundled offline scenic photographs** or **upload your own JPG/PNG/WebP photo** (kept strictly local) with frosted-glass panels and real-time **Contrast** and **Glass opacity** sliders; mobile carries the full color palette system plus Android **Material You**.
- **9 BYOS Frontier Coding CLIs + 4-Provider Welcome Wizard:** Bring your own subscriptions — drive **Claude Code**, **Codex (ChatGPT)**, **Gemini (Antigravity / ACP)**, **Grok**, **Cursor**, **OpenCode**, **Hermes (`hermes-acp`)**, **Pi**, and **Muse** side by side with local models (Ollama, llama.cpp, MLX). Initial setup populates **Codex**, **Claude Code**, **Grok**, and **Gemini (Antigravity)** out of the box.
- **Pro IDE Engine:** Built-in **Ghostty WASM** terminal, inline diff editor, **6 Git hosts** (GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo, GitCafe), isolated **Git worktrees**, and **per-turn hidden-ref checkpoints** for instant diff and restore.
- **Safe-by-Default (`approval-required`) & Zero Telemetry:** New threads default to `approval-required` so agents never mutate files or run commands behind your back. Workshop ships with zero analytics or telemetry enabled by default.
- **Foldable Mobile (`Z Fold` / `Pixel Fold` / `iPhone Duo`) & Wear OS Companion:** Multi-pane mobile UI tuned for foldables (Cover, Flat, Book, Tabletop flex split) and phones plus a Wear OS companion with a Jetpack Compose 2D sprite stage and Bluetooth Data Layer quick-reply approvals. Connect over LAN, SSH, Tailscale, self-hosted [`infra/relay`](./infra/relay/README.md), or optional **Alstead Anywhere** cloud relay, push notifications, and encrypted backup.
- **Native Windows 11 & WSL2 Dual-Mode:** Verified native Windows 11 execution (native top-right window controls matched to the active theme chrome, NTFS Git worktrees even when Developer Mode is off, ConPTY terminal, and `@napi-rs/keyring` DPAPI credential storage) alongside seamless **WSL2 (`Ubuntu-24.04`)** Dual-Mode and explicit platform-honest UI (macOS-only HALO & Kokoro-82M controls remain disabled on non-macOS hosts).

## Screenshots by device

Every screenshot below was captured live against verified builds (see [`docs/images/v1.6.8/MANIFEST.md`](./docs/images/v1.6.8/MANIFEST.md) for `v1.6.8` build provenance and all 28 multi-device captures).

### External Agent Systems (Grokbot, Claude Duet, ChatGPT, Dot & MCP)

|                                                          External Agent Systems Hub (`Settings → Connections`)                                                          |                                                      Guided Connect Dialog (7 Presets, Token Minting & `SKILL.md`)                                                      |                                                  Scrollable OAuth 2.1 Approval (`/connect-agent`)                                                   |
| :---------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------------------: |
| ![Settings External Agent Systems hub with MCP URL, Public HTTPS origin, Test reachability, and connected agents](./docs/images/19-settings-external-agent-systems.png) | ![Connect External Agent dialog with Grokbot, Duet, Dot, Claude Code, Codex, ChatGPT presets and SKILL.md download](./docs/images/20-connect-external-agent-dialog.png) | ![Scrollable /connect-agent OAuth 2.1 approval page with 5 permission ceilings and pairing code](./docs/images/21-connect-agent-oauth-approval.png) |

### macOS Desktop (Apple Silicon)

|                                            Streamlined Composer, Persistent Mode (`ALPHA`) & Morning Brief                                            |                                                    Custom Frosted-Glass Backgrounds & Theme Library                                                     |
| :---------------------------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------------: |
| ![macOS Welcome Composer, Persistent Mode ALPHA, and Morning Desk Brief](./docs/images/v1.6.8/v1.6.8-a062a3a06-macos-welcome-composer-persistent.png) | ![Desktop Settings Appearance with 13 Bundled Scenic Photos, Custom Upload, and Frosted-Glass Sliders](./docs/images/18-settings-appearance-scenes.png) |

|                                   HALO Desktop Control (`alstead-halo-hands` + `qwen2.5vl:7b`)                                   |                                     Offline Kokoro-82M Neural Voice (8 Bundled Voices)                                     |
| :------------------------------------------------------------------------------------------------------------------------------: | :------------------------------------------------------------------------------------------------------------------------: |
| ![macOS HALO Control Panel with Native Helper and Visual Grounder](./docs/images/v1.6.8/v1.6.8-a062a3a06-macos-halo-control.png) | ![macOS Kokoro-82M Neural Voice Output with 8 Studio Voices](./docs/images/v1.6.8/v1.6.8-a062a3a06-macos-kokoro-voice.png) |

|                                  Co-Work & Team Agents (`L0–L4` Trust Ladder & Secret Scrubber)                                   |                                         Local Models & `$0` Sequential Benchmark (Ollama)                                          |
| :-------------------------------------------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------------------------------------------------------------------: |
| ![macOS Co-Work L0-L4 Trust Ladder and Outbound Secret Scrubber](./docs/images/v1.6.8/v1.6.8-a062a3a06-macos-cowork-settings.png) | ![macOS Local Models Benchmark and Hardware Fit Telemetry](./docs/images/v1.6.8/v1.6.8-a062a3a06-macos-local-models-benchmark.png) |

|                                              Voice Slop-to-Prompt & Filler Filtering                                               |                                                Multi-Provider Setup (`Hermes ACP`, Codex, Claude)                                                 |
| :--------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------: |
| ![macOS Settings Voice Slop-to-Prompt and Shared Dictionary](./docs/images/v1.6.8/v1.6.8-a062a3a06-macos-voice-slop-to-prompt.png) | ![macOS Settings Providers showing Hermes ACP alongside Codex and Claude](./docs/images/v1.6.8/v1.6.8-a062a3a06-macos-local-models-providers.png) |

### Windows 11 Native & WSL2 Dual-Mode (`Surface Pro 9`, `X64`)

|                                                  Initial Setup — 4 Providers (Codex, Claude, Grok, Gemini)                                                   |                                               WSL2 Dual-Mode (`Ubuntu-24.04` + Native Windows)                                                |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------------: |
| ![Windows 11 Initial Setup Step 2 showing Codex, Claude, Grok, and Gemini Antigravity](./docs/images/v1.6.8/v1.6.8-00bb8e596-win11-onboarding-providers.png) | ![Windows 11 WSL2 Dual-Mode Connections with Ubuntu-24.04 Backend](./docs/images/v1.6.8/v1.6.8-a062a3a06-win11-wsl-dual-mode-connections.png) |

|                              Native Windows 11 Connections (`POGLOL-PRO`, `1.6.8`)                              |                                           Platform-Honest Non-macOS HALO UI (`win32`)                                           |
| :-------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------: |
| ![Windows 11 Native Connections Settings](./docs/images/v1.6.8/v1.6.8-a062a3a06-win11-settings-connections.png) | ![Windows 11 HALO Panel with Arm HALO Disabled and Win32 Notice](./docs/images/v1.6.8/v1.6.8-a062a3a06-win11-halo-nonmacos.png) |

### iPhone Duo (`iOS 27.3` — 5-Posture Foldable)

|                                                1. Folded Cover Portrait (Threads)                                                 |                                                2. Unfolded Flat Portrait (Two-Pane Thread)                                                 |                                                3. Unfolded Landscape (Agent Board)                                                 |
| :-------------------------------------------------------------------------------------------------------------------------------: | :----------------------------------------------------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------------------------------------------------------------------: |
| ![iPhone Duo Folded Cover Portrait Threads](./docs/images/v1.6.8/v1.6.8-a062a3a06-iphone-duo-1-folded-cover-portrait-threads.png) | ![iPhone Duo Unfolded Flat Portrait Two-Pane Thread](./docs/images/v1.6.8/v1.6.8-a062a3a06-iphone-duo-2-unfolded-flat-portrait-thread.png) | ![iPhone Duo Unfolded Landscape Agent Board](./docs/images/v1.6.8/v1.6.8-a062a3a06-iphone-duo-3-unfolded-flat-landscape-board.png) |

|                                            4. Half-Open Book (Diff Review)                                             |                                                     5. Half-Open Tabletop (Flex Compute Deck)                                                     |                                               5. Half-Open Tabletop (Flex Terminal Deck)                                                |
| :--------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------: |
| ![iPhone Duo Half-Open Book Diff Review](./docs/images/v1.6.8/v1.6.8-a062a3a06-iphone-duo-4-half-open-book-review.png) | ![iPhone Duo Half-Open Tabletop Local Compute Flex Deck](./docs/images/v1.6.8/v1.6.8-a062a3a06-iphone-duo-5-half-open-tabletop-local-compute.png) | ![iPhone Duo Half-Open Tabletop Flex Terminal Deck](./docs/images/v1.6.8/v1.6.8-a062a3a06-iphone-duo-5-half-open-tabletop-terminal.png) |

### Android Foldables & Baseline Phone (`Pixel 9 Pro Fold`, `Galaxy Z Fold 7.6`, `Pixel 10 Pro`)

|                                             Pixel 9 Pro Fold — Folded Cover                                             |                                            Pixel 9 Pro Fold — Unfolded Flat Thread                                            |                                       Pixel 9 Pro Fold — Book Agent Board                                       |
| :---------------------------------------------------------------------------------------------------------------------: | :---------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------: |
| ![Pixel 9 Pro Fold Folded Cover Threads](./docs/images/v1.6.8/v1.6.8-a062a3a06-android-pixel9fold-1-folded-threads.png) | ![Pixel 9 Pro Fold Unfolded Flat Two-Pane Thread](./docs/images/v1.6.8/v1.6.8-a062a3a06-android-pixel9fold-2-flat-thread.png) | ![Pixel 9 Pro Fold Book Agent Board](./docs/images/v1.6.8/v1.6.8-a062a3a06-android-pixel9fold-3-book-board.png) |

|                                                Pixel 9 Pro Fold — Tabletop Compute                                                |                                     Galaxy Z Fold 7.6 — Book Diff Review                                      |                                             Galaxy Z Fold 7.6 — Tabletop Terminal                                              |                                                  Pixel 10 Pro — Portrait                                                   |
| :-------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------: | :----------------------------------------------------------------------------------------------------------------------------: | :------------------------------------------------------------------------------------------------------------------------: |
| ![Pixel 9 Pro Fold Tabletop Local Compute](./docs/images/v1.6.8/v1.6.8-a062a3a06-android-pixel9fold-4-tabletop-local-compute.png) | ![Galaxy Z Fold 7.6 Book Diff Review](./docs/images/v1.6.8/v1.6.8-a062a3a06-android-zfold7-3-book-review.png) | ![Galaxy Z Fold 7.6 Tabletop Flex Terminal Deck](./docs/images/v1.6.8/v1.6.8-a062a3a06-android-zfold7-4-tabletop-terminal.png) | ![Pixel 10 Pro Baseline Portrait Threads](./docs/images/v1.6.8/v1.6.8-a062a3a06-android-pixel10pro-1-portrait-threads.png) |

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

Install and authenticate any combination of local runtimes and coding CLIs on your machine (Codex, Claude Code, Grok, and Gemini/Antigravity are all available directly in the initial Welcome Wizard):

| Provider                                    | Setup                                                                                                                                                                 |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Local Models** (Ollama / llama.cpp / MLX) | Auto-discovered with JEV routing & VRAM telemetry ([guide](./docs/user/local-models.md))                                                                              |
| **Claude Code**                             | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login` (or sign in from the Welcome Wizard / Settings)                             |
| **Codex (ChatGPT)**                         | Managed ChatGPT sign-in in the Welcome Wizard / Settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`                       |
| **Gemini (Antigravity / ACP)**              | Enable & install in the Welcome Wizard or Settings → Providers ([Antigravity guide](./docs/user/providers-antigravity.md), [ACP guide](./docs/user/providers-acp.md)) |
| **Grok**                                    | Enable in the Welcome Wizard or Settings, install [Grok CLI](https://x.ai/cli), and run `grok login`                                                                  |
| **Cursor**                                  | Install [Cursor CLI](https://cursor.com/cli) and run `agent login`                                                                                                    |
| **OpenCode**                                | Install [OpenCode](https://opencode.ai) and run `opencode auth login`                                                                                                 |
| **Hermes**                                  | Local ACP (`hermes-acp`): **Settings → Providers → Add provider → ACP Registry → Local command → `hermes-acp`** ([guide](./docs/user/providers-acp.md))               |
| **Pi**                                      | Configure Pi CLI ([guide](./docs/user/providers-pi.md))                                                                                                               |
| **Muse**                                    | Configure Muse CLI ([guide](./docs/user/providers-muse.md))                                                                                                           |

### Verified Local Apple Silicon Benchmarks (`$0.00`, Auto-Unloaded)

Measured live inside **Settings → Local models → Run `$0` Local Benchmark** (and `node scripts/benchmark-local-models.ts`) on Apple M5 Max (128 GB unified memory, Ollama 0.40.21, sequential 1-at-a-time, `{"models":[]}` post-unload; decode throughput varies with system load and thermal state — e.g. `125–153 tok/s` observed on `qwen3-coder:30b`, `72–87 tok/s` on `qwen3.5-9b-quick`, `79–104 tok/s` on `Qwen4-35B-A3B`):

| Model                                         | Size    | TTFT    | Decode Speed    | Auto-Tuned JEV Lane |
| --------------------------------------------- | ------- | ------- | --------------- | ------------------- |
| `qwen3.5-9b-quick:q4km`                       | 5.29 GB | 1907 ms | **85.4 tok/s**  | `Quick`             |
| `qwen3-coder:30b`                             | 17.3 GB | 3209 ms | **149.1 tok/s** | `Code`              |
| `orcarouter/Qwen4-35B-A3B-abliterated:latest` | 30.8 GB | 3750 ms | **101.1 tok/s** | `Deep`              |
| `qwen3-coder-30b-a3b-abliterated:q5km`        | 20.2 GB | 3735 ms | 130.9 tok/s     | —                   |
| `qwen3.8-27b-uncensored:q4km`                 | 15.7 GB | 3947 ms | 29.6 tok/s      | —                   |

## Remote access & Alstead Online (Option 3 — "Obsidian Playbook")

Workshop supports every connectivity model without locking you in:

1. **Direct (LAN, SSH, or Tailscale):**
   ```bash
   alstead serve --tailscale-serve   # expose on your tailnet over HTTPS
   alstead pair --tailscale          # print a pairing QR/link for phone or tablet
   ```
2. **Self-Hosted Relay (free forever):** Deploy [`infra/relay`](./infra/relay/README.md) on your own Cloudflare account for encrypted remote relay, push notifications, and cross-device discovery.
3. **Alstead Online (`https://alstead.asv-labs.com` / Alstead Anywhere — strictly optional):** Hosted operating environment & PostgreSQL capability plane (invite-gated alpha, **free while in alpha**, nothing on sale yet; **Work** and **Board** are operator-lab gated; **Ledger** hides idle ticks by default with raw audit toggleable).

### Hard Security Boundary & 6 Integration Bridges

Alstead Online **never** runs local Workshop agents, **never** sees your local files, repositories, Workshop threads, or BYOS provider sign-ins, and **cannot** stop a local Workshop process. For direct Workshop computers, Alstead Online stores **only the computer's name and origin address** while `#token=...` stays in your browser URL fragment:

1. **Direct pairing & embed (`@alstead/workshop-contract` v1):** `/.well-known/alstead-workshop/environment`, `?embed=alstead`, and `alstead:appearance` `postMessage`.
2. **Optional managed remote access (`alstead connect`):** Short-lived `EdDSA` JWT (`connect:manage` / `connect:frame`), signed `POST /api/connect/allowance`, `MessagePort` token handoff, and free self-hostable `infra/relay`.
3. **Shared Memory via inbound Streamable HTTP MCP (`/api/plane/mcp`):** Scoped `Bearer alst_...` keys (`health` + `memory`) with the 5-client selector (`Any MCP client`, `Claude Code`, `Codex`, `Cursor`, `Gemini CLI`, `OpenCode`).
4. **Operator-lab bi-directional Board sync (`board__sync` on `/api/plane/mcp`):** Scoped `board_sync` key wired to Workshop **Settings → Connections → Alstead Board sync** (calling `tools/call` `board__sync` on `/api/plane/mcp`, while `/board` console UI uses `/api/plane/board` and `/api/plane/board/workshop/[id]/decide`); local execution remains in Workshop.
5. **Team Agents / Co-Work Directory (`RFC-001`, `/team/agents`):** `L0–L4` Cloud Shadow directory (up to 16 KB), deterministic keyword lookup with no cloud AI inference, auto-secret scrubber, and escalation inbox (`L3`/`L4` live remote execution not active yet in alpha).
6. **Signed release update feed & public routes:** `/workshop-updates/latest-mac.yml` (`v1.6.7` signed `.dmg` feed) plus `/download` and `/sponsors` — build artifacts only, zero telemetry.

See the full [Alstead Online guide](./docs/user/alstead-online.md).

## Documentation, Manual & FAQ

- **[Complete End-to-End User Manual](./docs/USER-MANUAL.md)** — Beginner → Power-User walkthrough with screenshots
- **[Frequently Asked Questions (FAQ)](./docs/FAQ.md)** — 53 questions covering architecture, local models & 6-category benchmarks, multi-machine cluster & LAN sync, Compare & Swarm modes, Memory Hub, App Studio, Overnight Work, external agent systems, themes, Windows/WSL2, and foldables
- **[Full Docs Index](./docs/README.md)** · **[`v1.6.8` Screenshot Matrix](./docs/images/v1.6.8/MANIFEST.md)**

Focused guides in [`docs/user/`](./docs/user):

- [Alstead Online (optional hosted companion)](./docs/user/alstead-online.md) · [Board sync](./docs/user/board-sync.md)
- [Install & first run](./docs/user/install.md) · [Welcome wizard](./docs/user/welcome-wizard.md) · [Appearance, themes & background scenes](./docs/user/appearance.md)
- [Messages, Persistent Mode & Voice](./docs/user/composer.md) · [ACP providers (incl. `hermes-acp`)](./docs/user/providers-acp.md) · [Antigravity / Gemini](./docs/user/providers-antigravity.md)
- [Local models & VRAM telemetry](./docs/user/local-models.md) · [Permission modes (`approval-required` default)](./docs/user/permission-modes.md)
- [Remote access (LAN, SSH, Tailscale, Relay)](./docs/user/remote-access.md) · [Self-hosting `infra/relay`](./infra/relay/README.md)
- [Source control integrations (6 Git hosts)](./docs/user/source-control.md) · [Terminal (Ghostty WASM)](./docs/user/terminal.md) · [Keyboard shortcuts](./docs/user/keybindings.md)
- [Project settings](./docs/user/project-settings.md) · [Background service](./docs/user/background-service.md) · [Devices](./docs/user/devices.md)
- [Connect external agents over MCP](./docs/user/outside-agents.md) · [Telemetry policy (zero by default)](./docs/user/telemetry.md)

Contributing or working with coding agents on this repo? Read [CONTRIBUTING.md](./CONTRIBUTING.md), [CHANGELOG.md](./CHANGELOG.md), [SECURITY.md](./.github/SECURITY.md), [AGENTS.md](./AGENTS.md), [docs/internals/overview.md](./docs/internals/overview.md), and [docs/operations/development.md](./docs/operations/development.md).

## License & Attribution

Alstead Workshop is open source under the **Apache License, Version 2.0**. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

Alstead Workshop incorporates and builds upon foundational code from **T3 Code**, which is MIT licensed (`Copyright (c) 2026 T3 Tools Inc.`), with full attribution preserved in [NOTICE](./NOTICE) and [`./third-party-licenses/`](./third-party-licenses/).
