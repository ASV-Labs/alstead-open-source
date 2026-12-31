# Alstead Complete End-to-End User Manual

**Version:** 1.6.8 (`00bb8e596` — Alstead Workshop OSS + Optional Alstead Anywhere; Persistent Mode `ALPHA`, HALO + Kokoro-82M, Co-Work `L0–L4`, Windows 11 Native + WSL2, Foldable Mobile & Wear OS)  
**Edition:** Beginner → Intermediate → Advanced → Power User  
**License:** Apache-2.0 Open Source (Zero Mandatory Account · Zero Telemetry by Default)  
**Publisher:** ASV Labs (`alstead.asv-labs.com`)

---

## Table of Contents

1. [Welcome to Alstead — What You Just Installed](#1-welcome-to-alstead--what-you-just-installed)
2. [Quickstart: Zero to First Agent Run in 5 Minutes](#2-quickstart-zero-to-first-agent-run-in-5-minutes)
3. [Tour of the Alstead Workshop Desk](#3-tour-of-the-alstead-workshop-desk)
4. [Appearance: Themes, Custom Themes & Frosted-Glass Backgrounds](#4-appearance-themes-custom-themes--frosted-glass-backgrounds)
5. [Beginner Track: Local Models, $0 Auto-Tuning & Safe First Runs](#5-beginner-track-local-models-0-auto-tuning--safe-first-runs)
6. [Intermediate Track: JEV Auto-Switching, Stakes Guard & Hybrid BYOS CLIs](#6-intermediate-track-jev-auto-switching-stakes-guard--hybrid-byos-clis)
7. [Intermediate Track: Nightly Dreaming & Morning Desk Brief ($0 Local)](#7-intermediate-track-nightly-dreaming--morning-desk-brief-0-local)
8. [Advanced Track: Pro IDE Engine, 6 Git Hosts, Worktrees & Checkpoints](#8-advanced-track-pro-ide-engine-6-git-hosts-worktrees--checkpoints)
9. [Advanced Track: Scheduled Tasks, Live Preview Bridge & Ghostty Terminal](#9-advanced-track-scheduled-tasks-live-preview-bridge--ghostty-terminal)
10. [Power-User Track: Multi-Device, Compute Cluster, LAN Sync & Alstead Anywhere](#10-power-user-track-multi-device-compute-cluster-lan-sync--alstead-anywhere)
11. [External Agent Systems: Connect Grokbot, Claude Duet, ChatGPT, Dot & MCP](#11-external-agent-systems-connect-grokbot-claude-duet-chatgpt-dot--mcp)
12. [Personal Intelligence: Local Memory Hub, Importer & Outbound Consent Gate](#12-personal-intelligence-local-memory-hub-importer--outbound-consent-gate)
13. [Operations Reference: CLI, Storage, Backups & Troubleshooting](#13-operations-reference-cli-storage-backups--troubleshooting)

---

## 1. Welcome to Alstead — What You Just Installed

**Alstead** is a local-first autonomous coding and AI agent workstation designed around one core promise: **you own your hardware, your subscriptions, your code, and your data.**

Alstead consists of two clean halves (**Option 3 — "The Obsidian Playbook"**):

1. **Alstead Workshop (100% Free, Apache-2.0 Open Source, Local-First):**
   - Live-verified on **macOS Apple Silicon (`arm64`)**, **Windows 11 (`X64`) Native + WSL2 (`Ubuntu-24.04`)**, **iOS Foldables (`iPhone Duo`, `iOS 27.3` 5-posture)**, **Android Foldables (`Pixel 9 Pro Fold`, `Galaxy Z Fold 7.6`, `Pixel 10 Pro`)**, and **Wear OS** (with Apple Developer ID signed & notarized macOS `v1.6.7` `.dmg` release feed and `v1.6.8` source builds across macOS, Linux, and Windows).
   - Orchestrates **local models** (Ollama, llama.cpp, MLX, LM Studio, vLLM) AND **9 Bring-Your-Own-Subscription (BYOS) frontier CLIs** — 7 built-in drivers (**Claude Code, Codex, Grok, Cursor, OpenCode, Pi, Muse**), **Gemini CLI** via ACP Registry, and **Hermes** via Local ACP (`hermes-acp`) — side by side in one workspace.
   - Features **Persistent Mode (`ALPHA`)** & **1-Click Overnight Work** presets (`Code Cleanup`, `Bug Hunt`, `Feature Build`, `Research Report`) with durable SQLite multi-iteration execution, `SIGKILL` crash recovery, token/runtime ceilings, and isolated Git worktrees; **HALO Hands-Free Desktop Control & Kokoro-82M Neural Voice** on macOS; **Co-Work & Team Agents (`L0–L4`)**; **JEV Task-Aware Local Model Auto-Switching** (`Quick` / `Code` / `Deep` / `Vision`) with **6-domain Stakes Guard** and **6-category Real-Work Local Benchmarks**; **Unified Local Model Recommender** (3 hardware tiers with pre-download `tok/s` estimates, hardware-graded **Abliterated / Uncensored** catalog, opt-out `Popular right now` feed, and Ollama/LM Studio/MLX weight detection); **Multi-Machine Compute Cluster & SHA-256 LAN Model Sync**; **Inline Compare Models** (2–4 local + frontier models side-by-side) and **Lightweight Swarm Mode** (`Review` 2–5 / `Compare` 2–10 + Saved Swarms); **Auto-Tested Interactive Artifacts (`autoVerify`) & Versioned App Studio (`Preview | Code | Changes`)**; **Workshop-native Personal Intelligence / Memory Hub (`/memory`)** with ChatGPT/Claude import and server-side **Outbound Consent Gate**; **`$0` Local Nightly Dreaming & Morning Desk Brief**; **Ghostty WASM terminal**; **6 Git hosts**; **per-turn hidden-ref checkpoints**; and **self-hostable Apache-2.0 Cloudflare Relay (`infra/relay`)**.
   - **Zero mandatory account. Zero analytics or telemetry enabled by default.**
2. **Alstead Online (`https://alstead.asv-labs.com` / Alstead Anywhere — Strictly Optional Managed Companion):**
   - For engineers and teams who want a browser-accessible hosted operating environment and capability plane beside their local machine: unified multi-computer desk, scoped `alst_` agent governance and `Needs you` human-in-the-loop approvals, durable shared Memory over Streamable HTTP MCP (`/api/plane/mcp` with 5-client selector), append-only **Ledger** (hiding idle ticks by default with raw audit toggleable), **Team Agents** (`RFC-001` `L0–L4` Cloud Shadow directory up to 16 KB, deterministic keyword lookup with no cloud AI inference), operator-lab **Board** sync (`board__sync` MCP tool on `/api/plane/mcp`) and bounded read-only **Work** lab, plus optional 1-click managed remote access (`alstead connect`), push notifications & Live Activities (standalone cellular watch push planned), and planned encrypted off-device `statev2.sqlite` backup.
   - **Hard security boundary:** Alstead Online **never** runs local Workshop agents, **never** sees local files, repositories, threads, or provider sign-ins, and **cannot** stop a local Workshop process; for direct Workshop computers it stores only the computer's name and origin address while `#token=...` stays in your browser URL fragment. Invite-gated and **free while in alpha** (nothing on sale yet). See the [Alstead Online guide](./user/alstead-online.md).

---

## 2. Quickstart: Zero to First Agent Run in 5 Minutes

### Option A — macOS Desktop App (Signed & Notarized `.dmg`)

1. Download the signed & notarized macOS `.dmg` from GitHub Releases (`ASV-Labs/alstead-open-source`; current signed macOS release feed is `v1.6.7`, Apple Developer ID signed & notarized with stapled ticket `Team 6KZQK3A2B3` and live `latest-mac.yml` self-update feed, while `v1.6.8` is verified from source on Apple Silicon `arm64`, Windows 11 Native + WSL2, iOS, Android, and Wear OS; physical Intel Mac `x64` runtime QA remains queued).
2. Double-click the `.dmg` and drag **Alstead Workshop** into **Applications**.
3. Launch **Alstead Workshop** from Applications or Spotlight (`⌘ + Space` → `Alstead Workshop`).
4. When the welcome screen appears, click **Start Locally (No Account Required)** — or step through the Welcome Wizard to connect **Codex (ChatGPT)**, **Claude Code**, **Grok**, and **Gemini (Antigravity)** right away.

### Option B — Build & Run from Source (macOS, Linux, Windows)

> **Platform Verification Status (`v1.6.8` / `00bb8e596`):** Verified live on macOS Apple Silicon (`arm64`), Windows 11 Native + WSL2 (`Ubuntu-24.04`), `iPhone Duo` (`iOS 27.3` 5-posture, carried forward from `a062a3a06`), Android Foldables (`Pixel 9 Pro Fold` & `Galaxy Z Fold 7.6`, carried forward from `a062a3a06`), and Wear OS (`a062a3a06`). Linux desktop installers, physical Intel Mac (`x64`) runtime, and physical NVIDIA `RTX 3080 Ti` CUDA hardware telemetry remain queued for physical hardware verification.

**Prerequisites:** Node.js `24.13.1` (via `mise`, `nvm`, or official installer) and `pnpm 11.x`.

```bash
git clone https://github.com/ASV-Labs/alstead-open-source.git
cd alstead-open-source
pnpm install && pnpm build
node apps/server/dist/bin.mjs serve
```

In a second terminal, mint a one-time pairing link to connect your browser, phone, or secondary workstation:

```bash
node apps/server/dist/bin.mjs pair --label "my-browser"
```

### Pairing Your Browser or Remote Device

When you open the Workshop web URL (`http://127.0.0.1:3773` by default) from a new browser without a session cookie, you will see the **Pair with this computer** gate:

![Pair with this computer screen](./images/01-welcome-start-locally.png)

**Click-by-Click:**

1. Either open the full pairing URL printed by `node apps/server/dist/bin.mjs pair` directly in your browser (auto-pairs immediately), **OR** paste the pairing code into the **Pairing code** field.
2. Click **Continue**.
3. Workshop authenticates your browser with an HttpOnly session token bound to this computer — no cloud account needed.

> **Where is my data stored?** All local settings, threads, SQLite state, and daily backups live in `~/.alstead/workshop` (override anytime via `ALSTEAD_WORKSHOP_HOME`). Migrating from T3 Code? Run `alstead import-t3-state` once to copy your threads and settings.

---

## 3. Tour of the Alstead Workshop Desk

Once paired, you land directly in your **Alstead Workshop** workspace:

![Alstead Workshop main workspace](./images/18-settings-appearance-scenes.png)

Every control on this screen is organized into **4 clear zones**:

| Zone                            | Location       | What It Does                                                                                                                                                                                                                                                                                                                                                                                                    |
| :------------------------------ | :------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Project & Thread Sidebar** | Left rail      | Switch between projects, create threads (`+`), search conversations (`/`), open **Memory Hub** (`/memory`), or jump to **Settings** (gear icon bottom-left), **Git**, **Activity**, **Board**, and **Usage**.                                                                                                                                                                                                   |
| **2. Live Local Compute Bar**   | Top right pill | Always-visible hardware & model ownership bar: shows engine (`Apple Silicon` / `NVIDIA CUDA` / `Intel Mac`), active model, JEV routing mode (`Auto (JEV)` / `Auto · Quick` / `Auto · Deep`), live **Unified RAM or GPU VRAM bar**, live `tok/s`, a **1-click `Unload` button** whenever a model is resident in memory, and (when `>1` computer is paired) a live **Cluster badge** (`N nodes · X/Y GB pooled`). |
| **3. Composer & Safety Bar**    | Bottom center  | Pick your active provider/model, set reasoning depth with **`QUICK \| THINK \| DEEP`** pills, check safety mode (**`Supervised`** / `approval-required` by default!), dictate with voice, attach screenshots/files, and send.                                                                                                                                                                                   |
| **4. Host, IDE & Git Drawer**   | Top right card | Shows which computer owns this thread (e.g., `MacBook Pro`), **Open in Cursor / IDE**, **Actions**, current Git branch, **Push & create PR**, and live `+insertions / -deletions` diff badge.                                                                                                                                                                                                                   |

---

## 4. Appearance: Themes, Custom Themes & Frosted-Glass Backgrounds

Alstead Workshop pairs pro-grade autonomous engineering with a calm, deeply customizable **frosted-glass** workspace. Every theme and gallery photograph is bundled offline inside the app — nothing is fetched from external CDNs.

Open **Settings → Appearance**:

![Settings — Appearance showing System/Light/Dark modes, 7 built-in themes, Create theme, and Add theme](./images/17-settings-appearance-themes.png)

### Choosing or Creating a Theme (Click-by-Click)

1. **Mode (`System` / `Light` / `Dark`):** Follow macOS/Windows system appearance automatically or pin Light or Dark mode.
2. **7 Built-In Themes:** Pick **Workshop Classic**, **Alstead** (default), **Orchid**, **Grove**, **Ocean**, **Ember**, or **Iris** — you can even pick separate light and dark halves independently.
3. **Use Custom Colors Only (No Photo Required) or Build Your Own Theme:**
   - Prefer a clean solid color workspace with no photo? Leave Background set to **`None`** (or **`Midnight`**) and pick any of the 7 built-in color palettes, **or** click **`Create theme`** to dial in your own custom colors with the live **Theme Color Picker** and automatic contrast checker.
   - Click **`+ Add theme`** to import a community or custom theme JSON file.

### Scenic Frosted-Glass Backgrounds & Custom Photo Upload

Scroll down to the **Background** section on **Settings → Appearance**:

![Settings — Appearance Background gallery showing 13 bundled scenic photographs plus Midnight, custom Upload a photo, and Contrast / Glass opacity sliders](./images/18-settings-appearance-scenes.png)

1. **13 Bundled Offline Photographs + Midnight:** Choose from _Lake & clouds_, _Forest mist_, _Quiet boardwalk_, _Moss garden_, _Forest path_, _Autumn reflections_, _Open sky_, _Golden evening_, _Above the clouds_, _Coastal blue_, _Quiet shore_, _Winter waterfront_, and _Alpine_, plus _Midnight_ or _None_. The sidebar and main workspace panels automatically switch to translucent frosted glass over your chosen photograph.
2. **Upload Your Own Photo:** Click **`Upload a photo`** to use any local `.jpg`, `.png`, or `.webp` image (kept strictly inside your local browser storage — never uploaded or synced off-device).
3. **Fine-Tune Readability:** Adjust **Contrast** and **Glass opacity** sliders in real time so text and buttons stay crisp at any translucency level.

---

## 5. Beginner Track: Local Models, $0 Auto-Tuning & Safe First Runs

This track gets you running **100% private, `$0` local AI** on your own Mac or GPU box with zero cloud bill and zero risk of running out of RAM.

### Step 1 — Connect Ollama or LM Studio (2 Minutes)

1. Install [Ollama](https://ollama.com) (or LM Studio) and pull at least one local model (for example, `ollama pull qwen3-coder:30b` or `ollama pull qwen3.5:9b`).
2. In Workshop, click the **Settings** gear icon (bottom-left sidebar) → click **Local models** in the Settings navigation.

![Settings — Local models and Auto-Tuner](./images/08-settings-local-models-tuner.png)

3. Verify the **This computer** panel at the top:
   - **Hardware:** Automatically detects your chip and total RAM (e.g., `Apple M5 Max (18 cores) · 128 GB unified memory` or your NVIDIA CUDA GPU VRAM).
   - **Room for models:** Calculates safe memory headroom (`~96 GB` on 128 GB Macs) and free disk space so you never trigger macOS swap thrashing.
   - **Multi-Engine Weight Detection:** Discovers installed weights across **Ollama**, **LM Studio**, and **local MLX caches** (`~/.cache/huggingface/hub` / `~/.lmstudio/models`), reusing already-downloaded weights cleanly.
   - **Unified Local Model Recommender & Abliterated Catalog:**
     - **Picked for this computer (3 plain-English tiers):** **`Fast & smaller`**, **`Sweet spot — Recommended`**, and **`Larger & smarter`**, each showing hardware fit (`Fits` / `Tight` / `Too big`), download size, and **pre-download projected `~XX–YY tok/s`** calculated from your machine's memory bandwidth and active parameters.
     - **`Abliterated / Uncensored models`:** Hardware-graded entries with maker provenance (`abliteratedBy`, `baseModel`, monthly downloads), modality tags, and an upfront disclaimer (_"Changed by others to refuse fewer requests, and can be less accurate than the original."_). Standard models always stay the default recommendation.
     - **Opt-Out `Popular right now` Feed:** Shows live trending models from public Hugging Face and Ollama lists with **zero telemetry** (no user search terms, cookies, or machine identifiers ever sent) and a 1-click **`Turn off`** toggle.
     - **Registry & Owner Tag Pulls:** Pull standard catalog picks, trending models, or custom registry/owner-qualified Ollama tags (`hf.co/Org/Model:Quant`, `owner/model:tag`) directly from **Settings → Local models** (strictly loopback-only with traversal/URL-scheme rejection).

### Step 2 — Run the Stoppable, Resumable 6-Category `$0` Real-Work Benchmark

Instead of guessing which local model is fastest or which model should handle quick questions vs. coding vs. deep reasoning, let Workshop measure your real hardware across **6 real-work capability categories** at **`$0.00`**.

**Click-by-Click:**

1. On **Settings → Local models**, locate the **Local Model Benchmark & JEV Lane Auto-Tuner** card.
2. Confirm the safety badge: **`$0 Local · Sequential 1-at-a-time · Auto-Unloads RAM`** (Workshop strictly blocks non-loopback endpoints with `redirect: "error"`, tests only one model at a time so models never collide in RAM, and unloads each model immediately via `keep_alive: 0` when its run finishes).
3. Click **`Run $0 Local Benchmark`** to evaluate all installed loopback models across **6 categories**:
   - **Speed:** Streaming Time-To-First-Token (`TTFT`) and decode `tok/s`.
   - **Coding:** Deterministic code synthesis evaluated inside an **isolated child process** (64 MB heap limit, empty environment, zero filesystem/network access, 1s timeout).
   - **Using tools:** Multi-turn JSON tool-call accuracy and grounded final responses.
   - **Long docs:** ~4,000-token structured needle-and-synthesis recall.
   - **Everyday:** Instruction-following constraints and formatting accuracy.
   - **Vision:** Multimodal image QA (automatically marked `skipped` on text-only models).
4. **Stop, Resume & Per-Computer Persistence:** Results flush to SQLite immediately **per computer and quantization** (`local_model_benchmark_runs`). You can click **Stop** mid-run while keeping completed scores and click **Resume** later to finish remaining categories/models.
5. Inspect category scores and recommended `Quick`, `Code`, `Deep`, and `Vision` badges (weighted by real category performance: e.g., Coding + Tools → `Code`; Long Docs + Coding → `Deep`), then click **`Apply Optimal JEV Lanes`**.

![Benchmarked local models and local inference readiness](./images/v1.6.8/v1.6.8-a062a3a06-macos-local-models-benchmark.png)

7. Confirm the green banner: **`Optimal JEV lanes applied (Auto-JEV routing active).`**
   - Your lane assignments are atomically persisted to `~/.alstead/workshop/userdata/task-routing-policy.json` (`0600` permissions) so they survive restarts.
   - Every benchmarked model displays **`OK`** + **`Unloaded`** — zero GB stays locked in RAM after benchmarking.

### Step 3 — Run Your First Task Safely (`Quick Runs` + `Effort Pills` + `Supervised`)

Return to the main workspace (click **`← Back`** in the bottom-left sidebar).

![Provider configuration and safety settings](./images/10-settings-providers.png)

**Click-by-Click:**

1. On any new draft thread, click a **Quick Runs** recipe card below the composer (e.g., _Review open PRs / diff_, _Triage & fix a bug_, _Build a feature_, or _Local private chat_). Workshop prefills a structured prompt and sets the recommended lane automatically.
2. Adjust depth in one click using the **`QUICK | THINK | DEEP`** effort pills directly below the text box:
   - **`QUICK`**: Short answers, summaries, quick Q&A.
   - **`THINK`**: Balanced coding, debugging, refactoring, diff review.
   - **`DEEP`**: Architecture design, multi-file audits, proofs, security reviews.
3. Verify the lock icon shows **`Supervised`** (`approval-required`). In Supervised mode, **no agent can execute a shell command or mutate files outside your approval**. You will receive an inline approval card before any risky action runs.
4. Press **Enter** (or click the **↑** Send button) to run your first task!

### `v1.6.8` Highlights: Persistent Mode (`ALPHA`), HALO & Kokoro-82M, Co-Work (`L0–L4`)

![v1.6.8 Streamlined Composer with Persistent ALPHA toggle, Morning Desk Brief, and Quick Runs](./images/v1.6.8/v1.6.8-a062a3a06-macos-welcome-composer-persistent.png)

- **Persistent Mode (`ALPHA`):** Toggle **`Persistent ALPHA`** directly in the composer to launch durable, SQLite-backed multi-iteration runs with atomic worker leases, `SIGKILL` crash/restart recovery, `.revisions/` artifact backups, and isolated Git worktree verification.
- **HALO Hands-Free Desktop Control & Kokoro-82M (macOS):** Open **HALO** (`Cmd+Shift+Esc` emergency stop) to check macOS Accessibility/Screen Recording/Input Monitoring permissions (`alstead-halo-hands`), inspect the local **`qwen2.5vl:7b`** Visual Grounder, or pick from **8 bundled offline Kokoro-82M studio voices** (`Heart`, `Bella`, `Nova`, `Sky`, `Michael`, `Fenrir`, `Emma`, `George`). On Windows 11 and Linux, HALO and Kokoro-82M stay explicitly disabled with platform-honest notices.

![HALO Permissions, alstead-halo-hands Native Helper, and qwen2.5vl:7b Visual Grounder](./images/v1.6.8/v1.6.8-a062a3a06-macos-halo-control.png)

![HALO Voice Output with 8 Bundled Kokoro-82M Neural Voices](./images/v1.6.8/v1.6.8-a062a3a06-macos-kokoro-voice.png)

- **Local Whisper + Silero VAD & Slop-to-Prompt (`Settings → Voice`):** Configure local speech transcription, silence filtering, filler-word removal, and the **Slop-to-Prompt** post-processing model with sanitized XML boundaries.

![Settings — Voice with Silence Filtering, Filler Removal, and Slop-to-Prompt Post-Processing](./images/v1.6.8/v1.6.8-a062a3a06-macos-voice-slop-to-prompt.png)

- **Co-Work & Team Agents (`L0–L4` Opt-In in `Settings → Connections`):** Every project defaults to **`L0 Off`** (zero egress). Opt in per project to **`L1 Concierge`**, **`L2 Read-Only Repo`**, **`L3 Guest Worktree`** (with `Alstead-Agent:` Git trailers, Freeze & Revoke lockout), or **`L4 Trusted Co-Operator`** (`"NO RULES"` typed confirmation), all protected by the always-on **Outbound Secret Scrubber**.

![Settings — Connections showing Co-Work L0-L4 Trust Ladder and Outbound Secret Scrubber](./images/v1.6.8/v1.6.8-a062a3a06-macos-cowork-settings.png)

---

## 6. Intermediate Track: JEV Auto-Switching, Stakes Guard & Hybrid BYOS CLIs

Once you're comfortable running local models, unlock Alstead's signature superpower: **combining JEV Task-Aware Local Auto-Switching with 9 frontier BYOS coding CLIs inside one workspace.**

### Using the Live Local Compute Bar & Task Model Switcher

Click the **Local Compute Bar** pill in the top-right header (`Apple Silicon · qwen3.5-9b-quick · Auto (JEV) · 39/128 GB`) to open the **Task Model Switcher Popover**:

**What you can control right from this popover (zero page navigation):**

- **Live Memory Gauge & Cluster Nodes Switcher:** Shows `UNIFIED RAM` on Apple Silicon (e.g., `39.2 / 128 GB (31%)`) or `VRAM` + GPU utilization on NVIDIA CUDA. When multiple computers are connected, the **Cluster Nodes** section lets you inspect each paired node's live memory and click **`Load`** or **`Unload`** on any remote node directly from the top bar without switching sessions.
- **Installed Local Models List:** Click any installed model to switch immediately; click **`Unload`** on any resident model (or the **`Unload`** button right on the top header pill) to immediately free memory (`keep_alive=0`).
- **Auto-Switch by Task (JEV) Toggle & `"Is There Room?"` Capacity Routing:** Automatically selects the fastest sufficient local model for every prompt (`Quick`, `Code`, `Deep`, or `Vision` when images are attached), and across multi-node clusters evaluates live memory headroom, loaded residency, and queue depth to route prompts to a node with room.
- **Stakes Guard (High-Stakes Tripwire) Toggle:** Evaluates every turn (and recent user turns) across **6 high-stakes domains** (`medical`, `safety`, `legal`, `financial`, `security`, `irreversible`) — including destructive table/backup/production ops, secret/key rotation, auth/RBAC/SQL injection, and billing/refund webhooks — and escalates matching operations to your strongest `Deep` model as a heuristic defense-in-depth tripwire before quick-lane heuristics run (note: it is a fast pattern/heuristic safeguard, not a formal guarantee against every phrasing).
- **Local Logprob Scorer Toggle (Advanced):** Enables Stage-2 loopback-only 1-token JEV logprob classification (`max_tokens: 1`, mirrored prompt orders, `4000ms` timeout) when your local server supports `top_logprobs`, gracefully falling back to Stage-1 (`<1ms` heuristic) when unsupported.
- **Task Lane Models + `Auto-Tune ($0)` Shortcut:** Manually pin any installed model to `Quick`, `Code`, `Deep`, or `Vision` — or click **`Auto-Tune ($0)`** to jump directly to the `$0` Benchmark panel.

### Verifying Routing Decisions with Live `RoutingReceipt`

You should **never** have to guess which model answered a turn or why. Test any prompt right inside the **Last JEV Routing Receipt** box at the bottom of the popover:

**Example 1 — Fast Low-Stakes Prompt (`Quick` Lane):**

1. Type `hey thanks, summarize this in one sentence` into the `Test JEV route` field and click **Route**.
2. Inspect the live receipt: routes to **`QUICK`** (`tier:nano` / `fast`) on `qwen3.5-9b-quick:q4km` in **`<1ms`**.

**Example 2 — High-Stakes Security/Database Prompt (`Stakes Guard` → `Deep` Lane):**

1. Type `we leaked a production private key, verify DROP TABLE rollback` and click **Route**.
2. Observe the amber **`Stakes Guard Active (High-Stakes Tripwire) [security, irreversible]`** banner: confidence escalates to **`96%`**, the top header pill flips to amber **`Auto · Deep`**, and Workshop automatically selects your flagship `Deep` model (`orcarouter/Qwen4-35B-A3B-abliterated:latest`).

### Connecting Your 9 BYOS Frontier Coding CLIs

Alstead never charges a token markup. Bring the subscriptions you already pay for and run them side by side with local models (**"Plan Frontier, Execute Local"**):

1. Open **Settings → Providers**.

![Settings — Providers showing Hermes ACP (hermes-acp) alongside Codex and Claude Code](./images/v1.6.8/v1.6.8-a062a3a06-macos-local-models-providers.png)

2. Toggle on any detected built-in CLI (**Claude Code, Codex, Grok, Cursor, OpenCode, Pi, Muse**), connect **Gemini CLI** via the **ACP Registry**, or configure **Hermes** via **Local ACP (`hermes-acp`)** using **`+ Add provider → Local ACP`** (Hermes runs via Local ACP rather than a separate built-in settings preset).
3. **Link Local Models to a Coding CLI (Optional):** On any Pi, OpenCode, or Codex provider card, select your registered Ollama/LM Studio server under **Model server** to route that agent harness directly through Workshop's local inference gateway (with live `Auto-JEV` per-turn switching, request logging, 32K context compaction, dead-local fail-closed behavior, and the 2-hour runaway-run watchdog!).

### Inline Compare Models (Local + Frontier Side-by-Side)

Compare **2–4 models** at once — mixing local Ollama/LM Studio/MLX models and frontier CLIs (Claude Code, Codex, Gemini, Grok, etc.) — directly inside your active thread:

1. Open the composer model picker and turn on the **`Compare models`** toggle, then pick 2–4 models. _(When Compare mode is off, Cmd/Ctrl-clicking models continues to launch separate background fan-out threads.)_
2. Submit your prompt. In worktree mode, each target provisions its own isolated Git worktree so parallel runs never collide on files.
3. Watch all 2–4 columns stream side-by-side with live **`tok/s`**, **latency (`ms`)**, and **cost** (`$0.00` for local) badges.
4. Send follow-up prompts to **broadcast** across all compared models in synchronized rounds.
5. Click **`Continue with this model`** on the best column to collapse the grid into that winning thread and automatically clean up non-winning threads and clean temporary worktrees.

### Lightweight Swarm Mode & Saved Swarms

For fast single-prompt multi-agent collaboration without setting up a persistent Kanban Agent Board, launch **Swarm Mode** from the composer/workspace toolbar:

- **Two Swarm Patterns:**
  - **`Review` (`2–5` agents):** Agents write independent drafts → cross-review every draft and flag disagreements → synthesize one final answer highlighting unresolved disagreements.
  - **`Compare` (`2–10` agents):** Independent side-by-side replies with zero cross-reading.
- **Per-Agent Slot Scheduling:** Assign each slot a role, instructions, target **computer/environment**, and provider/model. Slots on different computers run in parallel; slots on the same computer serialize automatically so local RAM is never overloaded.
- **Context & Tools Policy Toggle:** Choose **`Isolated`** (prompt-only, stripping chat history, workspace files, Memory Hub items, and tools) or **`Tool-Enabled Research`** (grants read-only repo/web research tools within project confinement).
- **Saved Swarms:** Start from **4 built-in presets** (**`Review my code`**, **`Weigh a stack idea`**, **`Help me decide`**, **`Research brief`**) or save your own custom multi-machine team definitions in SQLite.

---

## 7. Intermediate Track: Overnight Work, Nightly Dreaming & Morning Desk Brief ($0 Local)

Start autonomous overnight runs in one click and wake up to an instant, grounded briefing of your projects — generated **100% locally at `$0.00` cloud spend**.

### 1-Click Overnight Work Launcher

Click **`Overnight Work`** next to the `Persistent ALPHA` toggle in the composer to open the guided launcher:

1. **Pick a Preset:** **`Code Cleanup`**, **`Bug Hunt`**, **`Feature Build`**, or **`Research Report`** (or expand **Advanced settings** for full Persistent Mode controls).
2. **Set Your Guardrails:** Choose an isolated Git worktree branch, verification command (e.g., `pnpm test`), max runtime ceiling (`1–12` hours), optional **token budget** (`maxTotalTokens`), and safe approval ceiling (**`Supervised` (`approval-required`)** default vs. explicit `auto`).
3. **Optional Nightly Cron:** Optionally schedule the preset to recur automatically on a nightly cron schedule.

### Morning Desk Brief & Overnight Runs Digest

![Scheduled tasks and nightly local automation settings](./images/11-settings-scheduled-tasks.png)

**Click-by-Click:**

1. Open a new thread in Workshop — the **Morning Desk Brief** card sits cleanly above the **Quick Runs** deck.
2. Click the **Refresh** (`↻`) button to run an immediate local synthesis:
   - Workshop reads only high-level local git pulse (branch names, 24h commit count, dirty file count), open Agent Board card counts, and **last-24h Overnight Runs** (branch, commit counts, verification pass/fail verdict, artifact paths like `REPORT.md` / `EXECUTION_SUMMARY.md` / `CHANGES.diff`, and open questions) — **no source code diffs or private file paths ever leave your machine**.
   - Untrusted repo titles, commit subjects, and run outputs are wrapped in randomized 16-hex prompt-injection delimiters before local synthesis.
   - Synthesis runs **strictly on loopback local models (`127.0.0.1` / `localhost`)** and immediately unloads the model afterward (`RAM Unloaded` badge).
   - If no local model server is running, Workshop still generates a clean **Offline deterministic** brief automatically.
3. Under **Overnight Runs**, inspect each run's status and test verdict pills and click **`Open thread`**, **`Review diff`**, or **`Resume`** — or click any **Action Card** inside the brief to prefill the composer in one click.
4. **Enable Opt-In Nightly Dreaming:** Toggle **`Nightly`** ON to automatically refresh your brief overnight (default 3:00 AM local time, `$0` local, auto-unloads RAM immediately on completion). Nightly Dreaming is **OFF by default** until you enable it.

---

## 8. Advanced Track: Pro IDE Engine, 6 Git Hosts, Worktrees & Checkpoints

Alstead Workshop is not a chat wrapper — it is a full multi-agent software engineering workstation.

### Configuring Source Control & 6 Git Hosts

Open **Settings → Source Control**:

![Settings — Source Control showing Git, GitHub, GitLab, Azure DevOps](./images/12-settings-source-control.png)

Workshop natively integrates with **6 Git hosts**: **GitHub** (`gh`), **GitLab** (`glab`), **Bitbucket**, **Azure DevOps** (`az`), **Forgejo**, and **GitCafe**.

**Recommended Pro Settings:**

- **Automatically pull:** Keeps default branches fresh when your checkout is clean.
- **Remove agent credits when merging:** Optionally strips automated agent co-author trailers on merge/squash PRs.
- **Default merge method:** Standardize squash, rebase, or merge commits across all projects.

### Isolated Git Worktrees & Per-Turn Hidden-Ref Checkpoints

When running multiple agents in parallel on the same repository:

1. Click the branch selector underneath the composer (`Current checkout ▾`) and choose **New isolated worktree**. Each thread gets its own Git worktree so parallel agents never trample each other's uncommitted edits.
2. Every agent turn automatically records a **hidden Git ref checkpoint** inside your repository.
3. Open the right-hand **Changes** drawer to inspect inline diffs (`@pierre/diffs`), review PR guides, or **revert any single agent turn cleanly in one click** without touching your Git history.

---

## 9. Advanced Track: Scheduled Tasks, Live Preview Bridge & Ghostty Terminal

### Autonomous Scheduled Tasks

Open **Settings → Scheduled Tasks** to automate recurring engineering workflows (nightly test sweeps, dependency audits, PR triage, or docs checks):

![Settings — Scheduled Tasks configuration](./images/11-settings-scheduled-tasks.png)

**Click-by-Click:**

1. Choose scope at the top (`All projects` or a specific repo, across `All computers` or one host).
2. Click **`+ New task`**.
3. Define the prompt, cron schedule, target provider/local model, and approval policy.
4. All scheduled inference requests are guarded by Workshop's **2-hour `max-duration` gateway watchdog** so a stuck agent can never burn runaway compute overnight.

### Embedded Ghostty WASM Terminal, Auto-Tested Artifacts & App Studio

- **Ghostty WASM Terminal:** Open the integrated terminal panel in any thread (powered by `libghostty-vt` WASM + Canvas 2D + `node-pty`) for GPU-smooth logs, tests, and interactive shells scoped to that thread's exact worktree.
- **Auto-Tested Interactive Artifacts (`autoVerify` + 2-Retry Self-Heal):** Whenever an agent publishes an interactive HTML artifact via `html_render` (or you publish in App Studio), Workshop automatically verifies the rendered page in headless Chromium (`autoVerify` defaults to `true`; gracefully degrades when Chromium is not installed). If console or uncaught runtime errors appear, Workshop feeds the exact diagnostics back to the agent for up to **2 automatic repair retries** (or 1-click **`Auto-fix with agent`** in App Studio) and stamps passing builds with a **`Tested in browser`** badge.
- **Versioned App Studio (`Preview | Code | Changes`):** Inspect and iterate on generated HTML apps inside the App Studio drawer:
  - Switch between **`Preview`**, **`Code`**, and **`Changes`** (line diff against the previous saved version).
  - Click **`Save as App`** to store SQLite-backed revisions, switch or restore from **`History`**, or **`Export (.html)`**.
  - Tweak **`Theme colors`** inline using CSS custom properties, or toggle **`Edit text`** to edit copy directly in the preview via strict `postMessage` — always inside `sandbox="allow-scripts allow-forms"` (never `allow-same-origin`).
- **Self-Healing Live Preview Error Bridge:** When previewing a web app inside Workshop's embedded Preview pane, uncaught console/runtime errors are captured safely across Electron's strict `contextIsolation: true` preload boundary and can be injected directly into your active agent thread with one click — eliminating manual copy-pasting of stack traces.

---

## 10. Power-User Track: Multi-Device, Compute Cluster, LAN Sync & Alstead Anywhere

Control your home MacBook Pro or workstation from your phone, foldable tablet (`Z Fold` / `iPhone Duo`), or **Galaxy Watch** (preview-tested native Jetpack Compose Wear OS mascot stage — animated 2D sprite stage with tilt/Canvas effects, Bluetooth phone-paired Data Layer status & quick-reply approvals; standalone cellular watch push planned; physical mobile/watch device & Play/App Store release hardening in progress) — using **whichever connectivity mode you prefer, with zero vendor lock-in**:

Open **Settings → Connections** (including **Settings → Connections → Compute Cluster**) to inspect your host address, permissions, paired remote computers, **Compute Cluster**, and Board sync:

![Settings — Connections showing local server, remote computers, and Board sync](./images/13-settings-connections.png)

### Multi-Machine Compute Cluster & SHA-256 LAN Model Sync

When you pair more than one Workshop computer (over LAN, SSH, or Tailscale), Workshop pools telemetry across every linked node under **Settings → Connections → Compute Cluster**:

- **Cluster Header Strip:** Shows **`Online`**, **`Offline`**, and **`X GB Memory you can use`** (total available RAM/VRAM pooled across online nodes), plus `"Is there room?"` capacity readiness.
- **`Library | Activity` Tabs:** View installed models per computer with **remote `Load` / `Unload`** buttons (dispatching directly to that node without switching sessions), and inspect live inference queues across your cluster under `Activity`.
- **SHA-256 LAN Model Sync:** Click **`Sync to this node over LAN`** on any node's `Library` card to transfer Ollama weights directly from another paired computer on your private network or Tailscale tailnet — authenticated with short-lived tag-scoped HMAC tokens, DNS-pinned private-network validation (`redirect: "error"`), and full SHA-256 manifest + blob verification before loopback Ollama import.

### Windows 11 Native & WSL2 Dual-Mode + Verified Foldable Postures (`v1.6.8`)

- **Windows 11 Native & WSL2 (`Ubuntu-24.04`):** Workshop runs natively on Windows 11 (native top-right minimize/maximize/close controls matched to your theme chrome, 4-provider Welcome Wizard with **Codex**, **Claude**, **Grok**, and **Gemini (Antigravity)**, NTFS Git worktrees with Developer Mode OFF, ConPTY terminals, `@napi-rs/keyring` DPAPI) and switches or pairs seamlessly with **WSL2 (`Ubuntu-24.04`) Dual-Mode** in **Settings → Connections**.

![Windows 11 Initial Setup Step 2 showing Codex, Claude, Grok, and Gemini Antigravity](./images/v1.6.8/v1.6.8-00bb8e596-win11-onboarding-providers.png)

![Windows 11 WSL2 Dual-Mode Settings showing Ubuntu-24.04 backend](./images/v1.6.8/v1.6.8-a062a3a06-win11-wsl-dual-mode-connections.png)

- **Foldable Mobile (`iPhone Duo`, `Pixel 9 Pro Fold`, `Galaxy Z Fold`):** Adaptive two-pane layouts verified across Cover, Flat, Book, and Tabletop flex-split postures.

![iPhone Duo Half-Open Tabletop Flex Split Posture (Local Compute)](./images/v1.6.8/v1.6.8-a062a3a06-iphone-duo-5-half-open-tabletop-local-compute.png)

![Android Pixel 9 Pro Fold Half-Open Book Posture (Agent Board)](./images/v1.6.8/v1.6.8-a062a3a06-android-pixel9fold-3-book-board.png)

### Three Ways to Connect Remotely & Alstead Online's 6 Integration Bridges

1. **Direct (LAN, SSH Tunnel, or Tailscale — Free Forever):**
   ```bash
   alstead serve --tailscale-serve   # Expose over HTTPS on your private tailnet
   alstead pair --tailscale          # Generate a QR/pairing link for phone or foldable
   ```
2. **Self-Hosted Cloudflare Relay (`infra/relay` — 100% Open Source, Free Forever):**
   - Deploy the included Apache-2.0 Cloudflare Worker under `infra/relay` on your own Cloudflare account for encrypted phone relay and push alerts without opening router ports.
3. **Alstead Online (`https://alstead.asv-labs.com` / Alstead Anywhere — Strictly Optional Managed Companion):**
   - Invite-gated and **free while in alpha** (`Free ($0)` vs planned `Personal $25/mo`; nothing on sale yet).
   - **Hard security boundary:** Alstead Online **never** runs local Workshop agents, **never** sees your local files, repositories, Workshop threads, or provider sign-ins, and **cannot** stop a local Workshop process. Direct computers store only computer name and origin address while `#token=...` stays in your browser URL fragment.
   - **All 6 Integration Bridges:**
     1. **Direct pairing & embed (`@alstead/workshop-contract` v1):** `/.well-known/alstead-workshop/environment`, `?embed=alstead`, and `alstead:appearance` `postMessage`.
     2. **Optional managed remote access (`alstead connect`):** Short-lived `EdDSA` JWT (`connect:manage` / `connect:frame`), signed `POST /api/connect/allowance`, and `MessagePort` token transfer (relay never reads Online's Postgres DB; `infra/relay` stays self-hostable).
     3. **Shared Memory via inbound Streamable HTTP MCP (`/api/plane/mcp`):** Scoped `Bearer alst_...` keys (`health` + `memory`) with the 5-client selector (`Any MCP client`, `Claude Code`, `Codex`, `Cursor`, `Gemini CLI`, `OpenCode`) on `/workshop` Step 3 and `/agents`.
     4. **Operator-lab bi-directional Board sync (`board__sync` on `/api/plane/mcp`):** Scoped `board_sync` key connected via **Settings → Connections → Alstead Board sync** (calling JSON-RPC `tools/call` `board__sync` on `/api/plane/mcp`, while `/board` UI uses `/api/plane/board` and `/api/plane/board/workshop/[id]/decide`; local execution stays in Workshop).
     5. **Team Agents / Co-Work Directory (`RFC-001`, `/team/agents`):** `L0–L4` Cloud Shadow directory (up to 16 KB), deterministic keyword lookup with no cloud AI inference, auto-secret scrubber, and escalation inbox (`L3`/`L4` live remote execution not active yet in alpha).
     6. **Signed release update feed & public routes:** `/workshop-updates/latest-mac.yml` (`v1.6.7` signed `.dmg` feed) plus `/download` and `/sponsors` — build artifacts only, zero telemetry.
   - **Honest alpha limits:** **Work** (`/work`) and **Board** (`/board`) are operator-lab gated; **Ledger** (`/ledger`) hides idle `schedule.tick` (`count=0 code=ok`) ticks by default with raw audit toggleable. Read the full [Alstead Online guide](./user/alstead-online.md).

![Alstead Workshop public /download page in Alstead Slate Night theme](./images/14-cloud-download-night.png)

![Side-by-side comparison of Free Open-Source Workshop vs Optional Alstead Anywhere](./images/15-cloud-download-compare.png)

![Alstead Sponsors and Open Source page in Alstead Paper Day theme](./images/16-cloud-sponsors-day.png)

---

## 11. External Agent Systems: Connect Grokbot, Claude Duet, ChatGPT, Dot & MCP

Alstead Workshop exposes an authenticated, owner-approved Streamable HTTP MCP endpoint (`/mcp`) so outside AI assistants — **Grokbot**, **Claude & Claude Duet**, **ChatGPT (Web, Android/iOS, Desktop)**, **Dot**, **Claude Code**, **Codex**, **Cursor**, or custom shell bots — can inspect your local projects and threads, check diffs/PRs, and (when permitted) launch or steer coding runs right on your machine.

### Step 1 — Open **Settings → Connections → External agent systems**

![Settings — External agent systems hub showing Workshop MCP URL, Public HTTPS origin, Test reachability, and connected external agents](./images/19-settings-external-agent-systems.png)

1. **Local agents on the same computer** (`Claude Code`, `Codex`, `Cursor`, stdio bridges) can connect straight to the local `/mcp` URL (`http://127.0.0.1:3773/mcp`) with zero tunnel setup.
2. **Cloud-hosted agents** (`Grokbot`, `Claude / Claude Duet`, `ChatGPT`, `Dot`) need a public HTTPS route:
   - Using **Alstead Connect** or **Tailscale Funnel** provides a public HTTPS origin automatically without manual Cloudflare or DNS work.
   - Using your own reverse proxy or **Cloudflare Tunnel**? Enter your **Public HTTPS origin** (for example, `https://workshop.yourdomain.com`) and click **Save** — OAuth 2.1 discovery updates immediately with **zero environment variables and zero restart**.
3. Click **Test reachability** to run Workshop's SSRF-hardened probe against `/.well-known/oauth-protected-resource/mcp`:
   - **Ready:** confirms cloud agents can discover your OAuth 2.1 metadata.
   - **Blocked by proxy (`302` / SSO / Cloudflare Access):** add a Bypass policy for `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, and `/oauth/mcp/*` (Cloudflare Access's `/.well-known/*` wildcard matches only one path segment), leaving `/`, `/api/*`, and `/connect-agent` behind your normal login gate.

### Step 2 — Click **Connect agent…** (Presets, Scoped Tokens & Portable `SKILL.md`)

![Connect external agent dialog showing 7 client presets, access ceiling, token generator, and Copy/Download SKILL.md](./images/20-connect-external-agent-dialog.png)

Pick your target client (**Grokbot**, **Duet**, **Dot**, **Claude Code**, **Codex**, **ChatGPT**, or **Generic / Stdio**), choose the lowest permission ceiling the agent needs (defaults to **Read only**), and copy or download `alstead-workshop-SKILL.md`:

- **Grokbot (`grok.com/bot`):** Generate a scoped bearer token → open **Settings → Connect Apps → Add a custom connector → Add MCP Server** → enter Name, HTTPS `/mcp` URL, and Header `Authorization` = `Bearer <token>` → upload `alstead-workshop-SKILL.md` under **Settings → Skills → New Skill → Upload skill file**.
- **Claude & Claude Duet (OAuth 2.1 DCR):** Open **Claude** (`Claude` desktop app or `claude.ai`) → **Plugins → Add → Add custom connector** → paste your HTTPS `/mcp` URL → click **Continue** → **Add** → approve on `/connect-agent`. **Alstead Workshop** syncs automatically into **Claude Duet → Settings → Connections → Your plugins → Connectors**.
- **ChatGPT Web & Phone (Android / iOS — OAuth 2.1):** Open **`chatgpt.com/plugins` → Add → Add custom MCP server** → enter Name, HTTPS `/mcp` URL, and **Authentication: OAuth** → click **Create as a plugin** → approve on `/connect-agent`. Syncs automatically across `chatgpt.com` and the ChatGPT mobile app.
  - _ChatGPT Desktop (Mac / Windows):_ **Settings → Manage extensions → MCPs → Add server → Type: Streamable HTTP → Save → Authenticate**. Desktop extensions remain local to that computer and do not sync to phones.
- **Dot (`getdot.ai`):** **Settings → Connections → Add MCP Server** with Name `Alstead Workshop`, Slug `alstead-workshop`, HTTPS `/mcp` URL, and `Authorization: Bearer <token>`.
- **Stdio-only hosts & shell bots:** Use `alstead mcp-bridge --url <url> --token-env WORKSHOP_MCP_TOKEN` or one-shot `alstead mcp-call alstead_project_list '{}'`.

### Step 3 — Approve OAuth Sign-In (`/connect-agent`) & Revoke Anytime

![Scrollable /connect-agent OAuth 2.1 approval page with 5 permission ceilings and pairing code](./images/21-connect-agent-oauth-approval.png)

When an OAuth client connects for the first time, your browser opens `/connect-agent`:

1. Confirm the agent name and callback host match the sign-in you just started.
2. Pick the maximum permission ceiling (`Read only`, `Supervised`, `Auto-accept edits`, `Auto`, or `Full access`).
3. Paste a one-time pairing code (from **Settings → Connections** or `alstead auth pairing create`) and click **Approve**.
4. Audit or cut off access anytime under **Settings → Connections → External agent systems → Connected external agents → Revoke** (or `alstead auth session revoke <id>`). See the full [Outside agents guide](./user/outside-agents.md).

---

## 12. Personal Intelligence: Local Memory Hub, Importer & Outbound Consent Gate

Open **`/memory`** from the sidebar to manage your **Workshop-native Personal Intelligence / Memory Hub** — stored **100% locally** in Workshop SQLite with zero cloud analytics and zero mandatory account.

1. **4 Human Categories & Brain Map:** Organize approved memories across **`Identity`**, **`People`**, **`Work`**, and **`Preferences`**, explore an interactive **Memory Brain Map**, and switch across 4 sub-tabs (**`Overview`**, **`Style & About Me`**, **`Connected Folders`**, and **`Learning Sources`**).
2. **`Bring in past conversations` Importer:** Import **ChatGPT** (`conversations.json` or `.zip`), **Claude** (`conversations.json`), or pasted summaries locally. Workshop extracts candidate memories and presents a mandatory review checklist so you edit, select, and approve every item before committing.
3. **Authoritative Server-Side Outbound Consent Gate:** Before any turn dispatches to a cloud frontier provider or enables web search, Workshop's server-side gate inspects whether local Memory Hub items would be injected:
   - **`Ask always` (default):** Prompts you to **`Send once with memories`**, **`Send without memories`**, **`Always allow for this provider`**, or **`Cancel`**.
   - **`Allow trusted search`** / **`Never send memories`:** Strips all Memory Hub items unconditionally on the server whenever `Never send memories` is selected.
4. **Opt-In Edit-Driven Preference Learning:** When you edit agent-generated code or prose, Workshop can surface opt-in **`Accept to Memory`** / **`Dismiss`** preference proposals without ever silently mutating your memory store.

---

## 13. Operations Reference: CLI, Storage, Backups & Troubleshooting

### Essential CLI Commands

| Command                                                                                     | Purpose                                                                                             |
| :------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------- |
| `node apps/server/dist/bin.mjs serve`                                                       | Start the local Workshop server (`127.0.0.1:3773` by default).                                      |
| `node apps/server/dist/bin.mjs pair --label "phone"`                                        | Mint a short-lived pairing link/code for another browser or device.                                 |
| `alstead auth mcp-client issue --label "Grokbot" --access read-only --ttl 90d --token-only` | Mint a scoped `/mcp`-only bearer token for an external agent (defaults to `read-only`).             |
| `alstead mcp-bridge --url https://<host>/mcp --token-env WORKSHOP_MCP_TOKEN`                | Bridge stdio-only MCP clients (Cursor, Claude Desktop, Windsurf) to Workshop `/mcp` safely via env. |
| `alstead mcp-call alstead_project_list '{}'`                                                | One-shot CLI tool call against Workshop `/mcp` for shell-only agents and scripts.                   |
| `node scripts/benchmark-local-models.ts --json`                                             | Run the `$0` sequential loopback Ollama benchmark directly from the CLI and print JSON metrics.     |
| `alstead import-t3-state`                                                                   | One-time migration of conversations and settings from T3 Code.                                      |

### Key Local Files (`~/.alstead/workshop/userdata/`)

| File / Directory           | Permissions | Purpose                                                                                                                     |
| :------------------------- | :---------: | :-------------------------------------------------------------------------------------------------------------------------- |
| `statev2.sqlite`           |   `0600`    | Primary local SQLite WAL database (threads, orchestration state, Agent Board, pairing links; `userdata/` locked to `0700`). |
| `backups/sqlite/`          |   `0700`    | Automatic daily WAL-safe `VACUUM INTO` backups (`0600` files; never blocks active writers).                                 |
| `settings.json`            |   `0644`    | Registered local inference servers, providers, UI and workspace preferences.                                                |
| `task-routing-policy.json` |   `0600`    | Atomically persisted JEV auto-routing policy and `Quick`/`Code`/`Deep`/`Vision` lane assignments.                           |
| `morning-brief.json`       |   `0600`    | Atomically persisted `$0` local Morning Desk Brief and Nightly Dreaming toggle state.                                       |
| `secrets/`                 |   `0700`    | Local Ed25519 signing keys and secret request salts (never logged or synced unencrypted).                                   |

### Quick Troubleshooting Matrix

| Symptom                                                     | Fast Verified Fix                                                                                                                                                                                                               |
| :---------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Local models not appearing in top bar**                   | Open **Settings → Local models**, confirm Ollama (`127.0.0.1:11434/v1`) or LM Studio is running, and click **Scan again**.                                                                                                      |
| **MacBook RAM feels tight after a big local run**           | Click the **`Unload`** button directly on the top-right **Local Compute Bar** (sends `keep_alive=0` immediately and reclaims unified memory).                                                                                   |
| **Slow local responses on thinking models (Qwen3.5/Qwen4)** | Workshop automatically sends `reasoning_effort: "none"` for fast JSON/benchmark calls. For interactive quick chats, switch to the **`QUICK`** effort pill or let **Auto (JEV)** route trivial turns to your `Quick` lane model. |
| **Benchmark skipped a server**                              | By design, `Run $0 Local Benchmark` strictly requires loopback URLs (`127.0.0.1`, `localhost`, `[::1]`) with no embedded credentials or redirects so it can never incur cloud spend.                                            |
| **Want to reset a bad agent edit**                          | Open the right-hand **Changes** drawer and restore the previous hidden-ref turn checkpoint in one click.                                                                                                                        |
