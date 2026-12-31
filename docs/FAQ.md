# Alstead — Complete Frequently Asked Questions (FAQ)

**Version:** 1.6.8 (`00bb8e596` — Alstead Workshop OSS + Optional Alstead Anywhere; Persistent Mode `ALPHA`, HALO + Kokoro-82M, Co-Work `L0–L4`, Windows 11 Native + WSL2, Foldable Mobile & Wear OS)  
**Publisher:** ASV Labs (`alstead.asv-labs.com`)

---

## Table of Contents

1. [General & Product Philosophy](#1-general--product-philosophy)
2. [Installation, Platforms & Hardware Requirements](#2-installation-platforms--hardware-requirements)
3. [Local Models, JEV Auto-Switching & $0 Auto-Tuner](#3-local-models-jev-auto-switching--0-auto-tuner)
4. [9 BYOS Frontier CLIs & Hybrid Workflows](#4-9-byos-frontier-clis--hybrid-workflows)
5. [Nightly Dreaming & Morning Desk Brief ($0 Local)](#5-nightly-dreaming--morning-desk-brief-0-local)
6. [Security, Privacy, Approvals & Zero Telemetry](#6-security-privacy-approvals--zero-telemetry)
7. [IDE Features: Git, Worktrees, Checkpoints, Ghostty & Preview](#7-ide-features-git-worktrees-checkpoints-ghostty--preview)
8. [Remote Control, Foldables, Galaxy Watch & Alstead Anywhere](#8-remote-control-foldables-galaxy-watch--alstead-anywhere)
9. [External Agent Systems (Grokbot, Claude Duet, ChatGPT, Dot & MCP)](#9-external-agent-systems-grokbot-claude-duet-chatgpt-dot--mcp)
10. [Licensing, Attribution, Sponsorship & Troubleshooting](#10-licensing-attribution-sponsorship--troubleshooting)

---

## 1. General & Product Philosophy

### Q1. What is Alstead in one sentence?

**Alstead** is a local-first, Apache-2.0 open-source autonomous coding and AI agent workstation (**Alstead Workshop**) that runs local models and 9 frontier coding CLIs side by side on your own hardware, with an optional managed companion (**Alstead Anywhere**) for turnkey cellular phone relay, push notifications, encrypted backup, and team audit ledgers.

### Q2. Why does Alstead exist when Cursor, Claude Code, Codex, and LM Studio already exist?

Because today you are forced into an artificial split:

- Frontier coding tools (**Claude Code, Codex, Grok, Cursor**) lock you into one vendor or proprietary editor and do not give you transparent, RAM-safe, task-aware local model switching on Apple Silicon or NVIDIA CUDA.
- Local-only tools (**LM Studio, Ollama UIs, Cove**) run models locally but lack multi-agent Git worktrees, 6 Git hosts, Ghostty terminal, 9 BYOS frontier CLIs, and foldable/watch remote control.

Alstead unifies **local `$0` models + 9 frontier BYOS coding CLIs + Pro IDE tooling + away-from-desk control** inside one open-source application.

### Q3. What is Option 3 ("The Obsidian Playbook")?

Just like Obsidian gives away the full local-first core app free forever and charges only for optional Sync/Publish:

- **Alstead Workshop is Apache-2.0 open source and `$0` forever** (`v1.6.8` source-verified across macOS Apple Silicon, Windows 11 Native + WSL2, iPhone Duo `iOS 27.3`, Android Foldables, and Wear OS; signed macOS `.dmg` feed on `v1.6.7`) — zero mandatory account, zero feature paywalls, zero telemetry, plus a **free self-hostable Cloudflare Relay (`infra/relay`)**.
- **Alstead Online (`https://alstead.asv-labs.com` — also referred to as Alstead Anywhere) is strictly optional** — an optional hosted operating environment & PostgreSQL capability plane for multi-computer browser access, scoped `alst_` agent governance & `Needs you`, durable shared Memory over Streamable HTTP MCP, Team Agents (`RFC-001`) Cloud Shadow directory, append-only Ledger, operator-lab Board sync & bounded cloud Work, and planned 1-click managed remote access (`alstead connect`), push alerts, and encrypted off-device backup. Invite-gated and **free while in alpha** (nothing on sale yet). See [Alstead Online](./user/alstead-online.md).

### Q4. Do I ever have to create an Alstead account to use Workshop?

**No.** Click **Start Locally** and you are working inside your local desk in seconds with zero account creation, zero email collection, and zero cloud dependencies.

### Q5. How is Alstead related to T3 Code?

Alstead Workshop is derived from **T3 Code** (`Copyright (c) 2026 T3 Tools Inc.`, MIT License), with full upstream attribution preserved in `LICENSE` and `README.md`. Alstead extends that foundation with the JEV Task-Aware Local Model Router, 6-domain Stakes Guard, cross-platform Metal/CUDA VRAM telemetry + 1-click `Unload`, `$0` Local Model Auto-Tuner, `$0` Local Nightly Dreaming / Morning Desk Brief, `QuickRunsDeck` & effort pills, safe `contextIsolation` Live Preview Error Bridge, preview-tested Foldable Mobile (`Z Fold` / `iPhone Duo`) and native Jetpack Compose Galaxy Watch Wear OS companion (animated 2D sprite stage with tilt/Canvas effects), and security/reliability hardening (`SEC-001`–`SEC-022`).

---

## 2. Installation, Platforms & Hardware Requirements

### Q6. Which operating systems and GPUs does Alstead Workshop support?

- **macOS Apple Silicon (M1 / M2 / M3 / M4 / M5):** First-class, live-verified native support (`v1.6.8` / `00bb8e596`) with Apple Metal Unified Memory telemetry (`vm_stat` + `memory_pressure`), Ollama/MLX/llama.cpp support, HALO desktop control (`alstead-halo-hands` + `qwen2.5vl:7b` Grounder), bundled offline **Kokoro-82M** studio voices, and **Apple Developer ID signed & notarized `v1.6.7` `.dmg` (`Team 6KZQK3A2B3`) with live `latest-mac.yml` self-update feed**.
- **Intel Macs (`x86_64` / `x64`):** Packaged as an Apple Developer ID signed & notarized `.dmg` (`Team 6KZQK3A2B3`) with explicit `Intel Mac (CPU)` hardware detection and memory/speed advisory; physical Intel Mac runtime verification remains queued.
- **Windows 11 Native & WSL2 (`Ubuntu-24.04`):** Live-verified in `v1.6.8` (`00bb8e596`) on Surface Pro 9 (`Windows 11 X64`) in both Native mode (native Windows 11 top-right minimize/maximize/close controls matched to the active theme chrome, 4-provider initial setup with Codex/Claude/Grok/Gemini, NTFS Git worktrees with Developer Mode OFF, ConPTY terminals, `@napi-rs/keyring` DPAPI credential store, and platform-honest UI omitting macOS-only HALO/Kokoro) and **WSL2 Dual-Mode (`Ubuntu-24.04`)**. Linux desktop installers and physical NVIDIA `RTX 3080 Ti` CUDA hardware telemetry QA remain queued.
- **Mobile & Wearables:** Expo React Native iOS/Android app verified in `v1.6.8` (`a062a3a06`, carried forward cleanly to `00bb8e596`) across all **5 `iPhone Duo` postures (`iOS 27.3`)**, **Android Foldables (`Alstead_Pixel_9_Pro_Fold`, `Alstead_ZFold_7_6_API36`, `Pixel_10_Pro`)**, plus native Jetpack Compose **Wear OS** unit-tested mascot stage (`apps/wear`). Physical store distribution hardening is ongoing.

### Q7. How much RAM / VRAM do I need for local models?

Workshop reads your exact hardware on **Settings → Local models** and tells you honestly which models **Fit**, are **Tight**, or are **Too big**:

- **16–24 GB RAM / 12 GB VRAM:** Comfortable for compact `7B–9B` Q4 models (e.g., `qwen3.5-9b-quick:q4km` uses ~5.3 GB) plus all 9 BYOS frontier CLIs.
- **32–64 GB Unified RAM / 24 GB VRAM:** Runs `Quick` (9B) + `Code` (30B-A3B MoE, ~17 GB) smoothly with automatic 1-click unload.
- **96–128 GB+ Unified RAM:** Runs flagship `30B–122B` local models at 85–153+ tok/s with massive headroom for builds, Docker, and browsers simultaneously.

### Q8. Does Alstead Workshop require Docker?

**No.** Workshop runs natively on your OS and talks directly to native macOS Metal (`Ollama`, `LM Studio`, `MLX`, `llama-server`) or native NVIDIA CUDA servers. Running local LLMs inside Docker Desktop on macOS is **discouraged** because Docker runs inside a Linux VM without native Metal GPU acceleration and creates severe memory pressure.

### Q9. What prerequisites do I need to build from source?

- **Node.js `24.13.1`** (via `mise`, `nvm`, or official installer)
- **pnpm `11.x`**
- Commands: `git clone https://github.com/ASV-Labs/alstead-open-source.git && cd alstead-open-source && pnpm install && pnpm build && node apps/server/dist/bin.mjs serve`

### Q10. Can I migrate my existing T3 Code history?

Yes. Run `alstead import-t3-state` once to copy your existing conversations and settings into `~/.alstead/workshop`.

### Q10b. Can I add my own custom backgrounds or just use custom colors?

**Yes — you can do either (or combine both) on desktop and web in `v1.6.8`.** Open **Settings → Appearance**:

- **Custom Colors Only (No Background Photo Required):** Set Background to **`None`** (or **`Midnight`**) and choose from **7 built-in color themes** (_Workshop Classic_, _Alstead_, _Orchid_, _Grove_, _Ocean_, _Ember_, _Iris_) across `System`, `Light`, or `Dark` modes — you can even assign different color themes to your Light and Dark halves independently. Want your own exact palette? Click **`Create theme`** to open the live **Theme Color Picker** (with built-in readability contrast checks) and dial in your own custom colors, or click **`+ Add theme`** to import a custom theme file.
- **Custom Backgrounds & Bundled Scenic Gallery (Desktop & Web Frosted Glass):** Under **Background**, click **`Upload a photo`** to add any of your own `.jpg`, `.png`, or `.webp` images as a custom workspace background (kept strictly local on your device — never uploaded), or pick from **13 bundled offline photographs + Midnight** (_Forest mist_, _Alpine_, _Lake & clouds_, _Quiet boardwalk_, _Moss garden_, _Forest path_, _Autumn reflections_, _Open sky_, _Golden evening_, _Above the clouds_, _Coastal blue_, _Quiet shore_, and _Winter waterfront_, plus _Midnight_). Workshop turns the sidebar and main workspace into translucent frosted glass, with live **Contrast** and **Glass opacity** sliders so text stays crisp at every setting. On mobile, Workshop keeps the full 7 built-in color palettes plus Android **Material You** (background photos remain desktop/web-only).

---

## 3. Local Models, JEV Auto-Switching & $0 Auto-Tuner

### Q11. What is JEV Task-Aware Local Model Auto-Switching?

**JEV** is ASV Labs' task-aware local model router built directly into Alstead Workshop. Instead of forcing one huge slow model (or one weak tiny model) to answer every message, JEV inspects every turn and automatically selects the fastest sufficient local lane:

- **`Quick`:** Greetings, short Q&A, summaries, light rewrites.
- **`Code`:** Coding help, debugging, diffs, refactors, API/schema design.
- **`Deep`:** Multi-hop architecture, formal proofs, security reviews, irreversible/high-stakes operations.
- **`Vision`:** Automatically selected whenever your prompt includes image attachments.

### Q12. What is the 6-Domain Stakes Guard ("High-Stakes Tripwire")?

Even if a prompt is short, certain topics carry severe real-world downside if handled by a small fast model. **Stakes Guard** checks both your current prompt and recent conversation turns across **6 domains**:

1. `medical`
2. `safety`
3. `legal`
4. `financial`
5. `security` (e.g., leaked private keys, auth bypasses, CVEs)
6. `irreversible` (e.g., `DROP TABLE`, production rollbacks, force deletes)

When triggered, Stakes Guard escalates the turn to your strongest **`Deep`** model (with `>= 96%` confidence) and highlights the amber **Stakes Guard Active** badge in the top bar and **`RoutingReceipt`**.

> **Honest Heuristic Disclaimer:** Stakes Guard is a fast heuristic/pattern-based defense-in-depth tripwire — it catches common high-risk prompts and destructive cues, but it is **not** a formal guarantee against every phrasing or novel edge case. Always review high-impact actions in `Supervised` mode (or pin your `Deep` / frontier model directly).

### Q13. How do I know which model actually answered my turn and why?

You never have to guess. Every routed turn produces an immutable **`RoutingReceipt`** visible in the top **Local Compute Bar** popover showing:

- Exact lane (`Quick` / `Code` / `Deep` / `Vision`) and tier (`nano` / `fast` / `balanced` / `frontier`)
- Exact model ID and whether it ran **Local** or **Cloud Fallback**
- Scorer mode (`JEV Heuristic`, `JEV Logprobs`, `Manual`, or `Vision Auto`), confidence %, and routing latency (`<1ms` for Stage-1 heuristic)
- Plain-English routing rationale and any active Stakes Guard categories
- Live RAM usage and `tok/s`

### Q14. How does the Stoppable, Resumable 6-Category `$0` Real-Work Benchmark & JEV Lane Auto-Tuner work?

Open **Settings → Local models** (or click **`Auto-Tune ($0)`** inside the top compute bar popover) and click **`Run $0 Local Benchmark`**:

- **Strict `$0` Loopback Guarantee:** Only probes `127.0.0.1`, `localhost`, or `[::1]` servers with no embedded credentials and `redirect: "error"` — remote/cloud servers are skipped cleanly with zero network traffic.
- **Sequential 1-at-a-Time & Guaranteed Auto-Unload:** Benchmarks one model at a time so large models never collide in RAM/VRAM, and runs `Effect.ensuring` with `keep_alive: 0` after every model, leaving `{"models":[]}` resident when complete.
- **6 Real-Work Capability Categories:** Evaluates **Speed** (TTFT + `tok/s`), **Coding** (deterministic code synthesis checked inside an isolated child process with a 64 MB heap cap, empty env, zero filesystem/network access, and 1s timeout), **Using tools** (JSON tool-call accuracy), **Long docs** (~4,000-token structured recall), **Everyday** (instruction-following constraints), and **Vision** (image QA when supported; cleanly `skipped` otherwise).
- **Stoppable, Resumable & Persisted Per Computer:** Results flush to SQLite **per computer and quantization** (`local_model_benchmark_runs`). You can click **Stop** mid-run while keeping completed scores and click **Resume** later.
- **1-Click Apply + Restart Persistence:** Click **`Apply Optimal JEV Lanes`** to assign `Quick`, `Code`, `Deep`, and `Vision` using weighted category scores and persist them atomically to `userdata/task-routing-policy.json` (`0600`).

### Q15. What is the difference between Stage-1 Heuristic and Stage-2 Local Logprob Scorer?

- **Stage-1 Heuristic (default, `<1ms`):** Zero-inference deterministic classifier + 6-domain Stakes Guard + conservative confidence bump (`< 0.55` escalates one lane). Works with every local server instantly.
- **Stage-2 Local Logprob Scorer ("System One", opt-in):** Sends a 1-token classification request (`max_tokens: 1`, `temperature: 0`, `logprobs: true`, `top_logprobs: 20`, mirrored option orders to prevent position bias, `4000ms` timeout) to your loopback local server. If your server does not return `top_logprobs`, Workshop automatically falls back to Stage-1 and logs an explicit note in the receipt.

### Q16. How do the Unified Local Model Recommender, Abliterated Catalog, and multi-engine weight detection work?

**Settings → Local models** uses a single consolidated catalog in `@alstead/contracts` with:

- **Multi-Engine Weight Detection:** Detects installed weights across **Ollama**, **LM Studio**, and **local MLX caches** (`~/.cache/huggingface/hub` / `~/.lmstudio/models`) so already-downloaded weights are reused.
- **3-Tier Hardware Picks + Pre-Download `tok/s` Estimates:** Recommends **`Fast & smaller`**, **`Sweet spot — Recommended`**, and **`Larger & smarter`** for your exact RAM/VRAM, showing projected **`~XX–YY tok/s`** before you download.
- **`Abliterated / Uncensored` Section:** Lists hardware-graded abliterated/uncensored weights with maker provenance (`abliteratedBy`, `baseModel`, monthly downloads), modality tags, and an upfront disclaimer (_"Changed by others to refuse fewer requests, and can be less accurate than the original."_). Standard models always stay the default recommendation.
- **Registry & Owner Tag Pulls:** Pull standard, trending, or registry/owner-qualified tags (`hf.co/Org/Model:Quant`, `owner/model:tag`) over loopback Ollama with strict path-traversal and URL-scheme rejection.

### Q17. Why did my local model stay in RAM after finishing? How do I free RAM fast?

Ollama keeps the last-used model warm in memory for 5 minutes by default. Whenever a model is resident, Workshop displays a red **`Unload`** button right on the top-right **Local Compute Bar** (and beside each loaded model inside the popover). One click sends `keep_alive=0` and frees the RAM/VRAM immediately.

---

## 4. 9 BYOS Frontier CLIs & Hybrid Workflows

### Q18. Which 9 frontier coding CLIs does Workshop support?

Workshop orchestrates **9 frontier coding CLIs** side by side with local models (with **Codex / ChatGPT**, **Claude Code**, **Grok**, and **Gemini (Antigravity)** all ready to enable and sign in directly from the initial Welcome Wizard):

- **Built-in drivers:** **Claude Code, Codex, Grok, Cursor, OpenCode, Antigravity (Gemini), Pi, and Muse**
- **ACP Registry & Local ACP:** **Gemini CLI** and **Hermes (`hermes-acp`)** (configured via **Settings → Providers → Add provider → Local command**)

### Q19. Does Alstead charge any markup or per-token fee on frontier CLIs?

**Zero markup.** You authenticate directly with your own subscriptions (`claude auth login`, `codex login`, `grok login`, etc.) and pay only your provider directly.

### Q20. What does "Plan Frontier, Execute Local" mean in practice?

You can use **Claude Code** or **Codex** (`DEEP` effort) to design an architecture plan or audit a subtle concurrency bug, then switch to your local **Apple Silicon / CUDA `qwen3-coder:30b`** (`149+ tok/s`, `$0`) inside the exact same project and worktree to implement tests, refactors, commit summaries, and routine edits without burning frontier subscription quota.

### Q21. Can I route Pi, OpenCode, or Codex through Workshop's local inference gateway?

**Yes.** In **Settings → Providers**, choose your registered Ollama or LM Studio server under **Model server** on a supported provider card. Requests flow through Workshop's local gateway with live `Auto-JEV` routing, token/speed logging, loop detection, and the 2-hour runaway-run watchdog.

---

## 5. Nightly Dreaming & Morning Desk Brief ($0 Local)

### Q22. What do 1-Click Overnight Work and Nightly Dreaming actually run and send to the model?

- **1-Click Overnight Work (`Overnight Work` in the composer):** Launches durable SQLite-backed runs from 4 presets (**`Code Cleanup`**, **`Bug Hunt`**, **`Feature Build`**, **`Research Report`**) with isolated Git worktrees, verification commands, max runtime (`1–12` hours) and optional token budgets (`maxTotalTokens`), safe **`Supervised` (`approval-required`)** ceiling (or explicit `auto`), and optional nightly cron scheduling.
- **Morning Desk Brief & Overnight Runs Digest:** **Only lightweight local metadata — never your source code diffs or private file contents — is used for brief synthesis.** Workshop collects project names, active Git branch names, 24-hour commit counts, dirty file counts, open Agent Board card counts, and **last-24h Overnight Runs** (branch, commit counts, verification pass/fail verdict, artifact paths like `REPORT.md` / `EXECUTION_SUMMARY.md` / `CHANGES.diff`, and open questions), wraps untrusted strings in randomized 16-hex prompt-injection delimiters, and synthesizes your Morning Desk Brief strictly on a loopback local model (`127.0.0.1` / `localhost`) with 1-click **Open thread**, **Review diff**, and **Resume** actions.

### Q23. Is Nightly Dreaming enabled by default? Can it ever spend cloud dollars?

- **Off by default:** Nightly scheduling does not run until you explicitly toggle **`Nightly`** ON inside the Morning Desk Brief card.
- **Hard `$0` guarantee:** `MorningBriefService` strictly rejects any non-loopback endpoint and never falls back to a cloud provider. If no local model is running, it produces a clean deterministic offline brief instead.
- **Zero lingering RAM:** Unloads the local model immediately (`keep_alive: 0`) inside `Effect.ensuring` as soon as synthesis finishes.

---

## 6. Security, Privacy, Approvals & Zero Telemetry

### Q24. Is Alstead Workshop safe by default for autonomous agents?

**Yes.** Every new thread defaults to **`Supervised` (`approval-required`)**, meaning agents cannot execute shell commands or perform high-impact mutations without your explicit approval. In addition, our Project Reckoning hardening sprint (`SEC-001`–`SEC-022`) verified:

- Strict Electron `contextIsolation: true` across all preload bridges (including the Live Preview Error Bridge).
- Canonicalized `realPath` nested-symlink confinement so file tools cannot escape your project workspace root.
- Role-scoped RPC authorization (`orchestration:read` vs `orchestration:operate`) enforced on every mutation and benchmark endpoint.
- Atomic `0600` file permissions on local policy/brief files and `0700` on `userdata/secrets/`.
- **`0` Critical CVEs** (`pnpm audit --audit-level=critical`) and `0` leaked secrets across audited release commits (`gitleaks`).

### Q25. Does Alstead Workshop collect telemetry or analytics?

**No.** Workshop ships with **zero product analytics, zero tracking pixels, zero installation IDs, and zero unsolicited phone-home calls.** OpenTelemetry (OTLP) diagnostic export is completely disabled by default and only sends traces if you explicitly configure your own collector endpoint.

### Q26. How does Alstead defend against prompt injection in repositories?

- Untrusted repository titles, commit messages, and board strings in Morning Desk Brief are isolated inside per-call randomized 16-hex delimiter tags.
- JEV Stage-2 prompt templates neutralize delimiter spoofing and run strictly read-only (`max_tokens: 1`).
- Agent execution defaults to `Supervised` (`approval-required`) so untrusted repo instructions cannot silently run shell commands.
- Local inference benchmarks and logprob scorers enforce `redirect: "error"` and strict loopback-only URLs to block SSRF.

### Q27. How does Alstead protect my local database from corruption?

Workshop runs SQLite in WAL mode and automatically executes **daily WAL-safe `VACUUM INTO` backups** into `~/.alstead/workshop/userdata/backups/sqlite/` without locking or interrupting active agent threads.

---

## 7. IDE Features: Git, Worktrees, Checkpoints, Ghostty & Preview

### Q28. Which Git hosts are supported?

Six hosts natively: **GitHub**, **GitLab**, **Bitbucket**, **Azure DevOps**, **Forgejo**, and **GitCafe**.

### Q29. How do isolated Git worktrees prevent agents from breaking my main branch?

Selecting **New isolated worktree** on a thread creates a dedicated Git worktree for that agent. You can run 3–5 agents simultaneously on separate tasks without merge collisions or dirty-working-tree conflicts.

### Q30. What are per-turn hidden-ref checkpoints?

After every agent turn, Workshop records a lightweight hidden Git ref inside your repo. If an agent takes a wrong turn, you can inspect the exact diff and **roll back that single turn cleanly in one click** without cluttering your public Git commit history.

### Q31. What powers the built-in terminal?

A custom **`libghostty-vt` WASM + Canvas 2D** terminal backed by `node-pty` on desktop/web (and native Ghostty on mobile), delivering low-latency rendering and full ANSI/TUI compatibility.

### Q32. How do Auto-Tested Interactive Artifacts (`autoVerify`), App Studio, and the Self-Healing Live Preview Error Bridge work?

- **Auto-Tested Interactive Artifacts (`autoVerify`):** When an agent calls `html_render` (or you publish in App Studio), Workshop automatically runs a headless Chromium verification pass (`autoVerify` defaults to `true`, gracefully degrading if Chromium isn't installed). If console or runtime errors occur, diagnostics are fed back for up to **2 automatic self-heal retries** (or 1-click **`Auto-fix with agent`**), and passing apps display a **`Tested in browser`** badge.
- **Versioned App Studio (`Preview | Code | Changes`):** Save HTML apps to SQLite with **`Save as App`**, browse or restore revision **`History`**, **`Export (.html)`**, compare diffs in **`Changes`**, tweak **`Theme colors`** via CSS variables, and edit copy inline with **`Edit text`** (`postMessage`) — all while keeping `sandbox="allow-scripts allow-forms"` strict isolation (never `allow-same-origin`).
- **Live Preview Error Bridge:** When previewing a local dev server inside Workshop, runtime console/page errors are forwarded safely across Electron's `contextIsolation: true` preload boundary so you can inject the exact stack trace into your active agent thread in one click.

---

## 8. Remote Control, Foldables, Galaxy Watch & Alstead Anywhere

### Q33. Do I have to pay for Alstead Anywhere to control Workshop from my phone or watch?

**No.** You have two completely free options forever:

1. **Direct via LAN, SSH, or Tailscale** (`alstead serve --tailscale-serve` + `alstead pair --tailscale`).
2. **Self-host `infra/relay`** — our Apache-2.0 open-source Cloudflare Worker relay included right in the repository.

### Q34. What is Alstead Online (`https://alstead.asv-labs.com`), what is the hard security boundary, and what are all 6 integration bridges?

**Alstead Online** (also referred to as **Alstead Anywhere**) is the optional hosted operating environment & governance plane that sits beside local Workshop.

**Hard Security Boundary:**

- Alstead Online **never** runs your local Workshop agents.
- Alstead Online **never** sees your local files, repositories, Workshop threads, or BYOS provider sign-ins.
- Alstead Online **cannot** stop a process running locally on your computer.
- For direct Workshop computers, Alstead Online stores **only the computer's name and origin address**; one-time pairing tokens stay in the browser URL fragment (`#token=...`) and pass directly from browser to local Workshop.

**The 6 Integration Bridges:**

1. **Direct pairing & embed (`@alstead/workshop-contract` v1):** Probes `/.well-known/alstead-workshop/environment`, frames with `?embed=alstead`, and syncs theme via `alstead:appearance` `postMessage`.
2. **Optional managed remote access (`alstead connect`):** Short-lived `EdDSA` JWT (`connect:manage` / `connect:frame`), signed `POST /api/connect/allowance`, and `MessagePort` token transfer (relay never reads Online's Postgres DB; `infra/relay` stays self-hostable free forever).
3. **Shared Memory via inbound Streamable HTTP MCP (`/api/plane/mcp`):** Uses `Bearer alst_...` keys scoped to `health` + `memory` via the 5-client selector (`Any MCP client`, `Claude Code`, `Codex`, `Cursor`, `Gemini CLI`, `OpenCode`) on `/workshop` Step 3 and `/agents`.
4. **Operator-lab bi-directional Board sync (`board__sync` on `/api/plane/mcp`):** Uses a `board_sync` key wired to Workshop **Settings → Connections → Alstead Board sync** (calling JSON-RPC `tools/call` `board__sync` on `/api/plane/mcp`, while `/board` UI uses `/api/plane/board` and `/api/plane/board/workshop/[id]/decide`); local execution remains in Workshop.
5. **Team Agents / Co-Work Directory (`RFC-001`, `/team/agents`):** `L0–L4` Cloud Shadow directory (up to 16 KB), deterministic keyword lookup with no cloud AI inference, auto-secret scrubber, and escalation inbox (`L3`/`L4` live remote execution not active yet in alpha).
6. **Signed release update feed & public routes:** `/workshop-updates/latest-mac.yml` (`v1.6.7` signed `.dmg` feed) plus `/download` and `/sponsors` — build artifacts only, zero telemetry.

**Honest Alpha Limits:** Alstead Online is invite-gated and **free while in alpha** (`Free ($0)` vs planned `Personal $25/mo`; nothing on sale yet). **Work** (`/work`) and **Board** (`/board`) are operator-lab gated; **Ledger** (`/ledger`) hides idle `schedule.tick` (`count=0 code=ok`) rows by default with raw audit toggleable; and `L3`/`L4` live remote co-work execution is not active yet. See [Alstead Online](./user/alstead-online.md).

### Q35. What makes the Foldable and Galaxy Watch experience different from generic SSH apps?

- **Foldables (`Z Fold` / `iPhone Duo` — Preview-Tested):** Adaptive multi-pane UI sharing `packages/client-runtime` — view your agent thread alongside live diffs, Agent Board cards, and approval prompts without pinching or zooming (physical device & Play/App Store release hardening in progress).
- **Galaxy Watch (Wear OS — Preview-Tested):** Native Jetpack Compose Wear OS mascot stage (animated 2D sprite stage with tilt/Canvas effects) showing live agent run status at a glance plus Bluetooth phone-paired Data Layer status & quick-reply approvals (standalone cellular watch push planned; physical device & Play/App Store release hardening in progress).

---

## 9. External Agent Systems (Grokbot, Claude Duet, ChatGPT, Dot & MCP)

### Q36. Can external AI agents (Grokbot, Claude Duet, ChatGPT, Dot, Claude Code, Codex) talk directly to my local Alstead Workshop?

**Yes.** Every Alstead Workshop installation includes a built-in authenticated Streamable HTTP MCP server (`/mcp`) with RFC 9728 / RFC 8414 OAuth 2.1 discovery (PKCE + Dynamic Client Registration) and scoped bearer tokens, managed directly in **Settings → Connections → External agent systems**.

External agents can inspect your projects, read/search threads, check worktrees and pull requests, review pending approvals, and (if you grant write access) launch or steer coding threads inside your local Workshop — always capped at the permission ceiling you choose (`Read only`, `Supervised`, `Auto-accept edits`, `Auto`, or `Full access`).

### Q37. Do new users have to configure Cloudflare DNS or reverse proxies to connect external agents?

**No — only if you choose to self-host your own Cloudflare Tunnel / reverse proxy.**

- **Local agents on the same computer** (`Claude Code`, `Codex`, `Cursor`, stdio bridges) connect straight to `http://127.0.0.1:3773/mcp` with zero tunnel setup.
- **Cloud-hosted agents** (`Grokbot`, `Claude / Claude Duet`, `ChatGPT Web & Android/iOS`, `Dot`) need a public HTTPS `/mcp` address. Using **Alstead Connect** (managed remote access) or **Tailscale Funnel** provides that HTTPS origin automatically without touching Cloudflare DNS or Access policies.
- **Self-hosted reverse proxy / Cloudflare Access:** Save your **Public HTTPS origin** in **Settings → Connections → External agent systems** (takes effect immediately with zero env vars and zero restart) and click **Test reachability**. If Cloudflare Access or SSO intercepts discovery, add a Bypass policy for `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, and `/oauth/mcp/*` (Cloudflare Access's `/.well-known/*` wildcard matches only one path segment) while keeping `/`, `/api/*`, and `/connect-agent` behind your normal login gate.

### Q38. What is the one-time setup per external app (Grokbot, Claude Duet, ChatGPT, Dot)?

Because each external vendor controls its own app and Workshop stays strictly owner-approved, you add your Workshop `/mcp` URL once per platform:

- **Grokbot (`grok.com/bot`):** **Settings → Connect Apps → Add a custom connector → Add MCP Server** → enter your HTTPS `/mcp` URL and `Authorization: Bearer <token>` (minted in **Connect agent…**). Optional: click **Download `SKILL.md`** in Workshop and upload `alstead-workshop-SKILL.md` under **Settings → Skills → New Skill → Upload skill file**.
- **Claude & Claude Duet:** In **Claude** (`Claude` desktop app or `claude.ai`), open **Plugins → Add → Add custom connector** → paste your HTTPS `/mcp` URL → click **Continue** (OAuth 2.1 DCR is auto-detected) → **Add** → approve on `/connect-agent`. Once connected, **Alstead Workshop** syncs automatically into **Claude Duet → Settings → Connections → Your plugins → Connectors**.
- **ChatGPT Web & Phone (Android / iOS):** Open **`chatgpt.com/plugins` → Add → Add custom MCP server** → enter your HTTPS `/mcp` URL with **Authentication: OAuth** → **Create as a plugin** → approve on `/connect-agent`. Syncs automatically across `chatgpt.com` and the ChatGPT mobile app. _(Note: ChatGPT Desktop's **Settings → Manage extensions → MCPs → Add server → Type: Streamable HTTP** is local to that desktop app and does not sync to phones.)_
- **Dot (`getdot.ai`):** **Settings → Connections → Add MCP Server** with your HTTPS `/mcp` URL and scoped `Authorization: Bearer <token>` header.
- **Stdio-only hosts & shell bots:** Use `alstead mcp-bridge --url <url> --token-env WORKSHOP_MCP_TOKEN` or one-shot `alstead mcp-call <tool> '<json>'`.

### Q39. What is the portable `SKILL.md` file and where do I get it?

`skills/alstead-workshop/SKILL.md` (downloadable in one click as `alstead-workshop-SKILL.md` or copyable to clipboard from **Settings → Connections → External agent systems → Connect agent…**) teaches any external agent how to orient itself in Workshop (`alstead_project_list` → `orchestrator_capabilities` → `alstead_thread_list`), respect permission ceilings, prefer local `$0` models for triage, avoid tight polling, and report clean summaries with commit SHAs and pending approvals.

### Q40. How does Workshop keep external agents safe, and how do I revoke one?

- **Separate audience (`mcp-client`):** External tokens work **strictly on `/mcp`** and can never access your Workshop UI or host desktop (`halo_*` host GUI tools are intentionally blocked for external clients).
- **Hard permission ceiling:** Defaults to **Read only**; even when granted **Supervised**, **Auto-accept edits**, **Auto**, or **Full access**, no thread launched or steered by that agent can exceed its granted ceiling.
- **1-click revocation:** Every connected agent (`Grokbot`, `Claude Duet`, `ChatGPT`, `Dot`, etc.) is listed with its access badge, last active time, and expiry under **Settings → Connections → External agent systems → Connected external agents**. Click **Revoke** (or run `alstead auth session revoke <id>`) to cut off access immediately.

---

## 10. Licensing, Attribution, Sponsorship & Troubleshooting

### Q41. What license is Alstead Workshop released under?

**Apache License 2.0 (`Apache-2.0`).** You can inspect, fork, self-host, modify, and use Alstead Workshop and `infra/relay` commercially under the permissive Apache-2.0 license (including explicit patent grant), preserving the Apache-2.0 notice and upstream MIT License attribution to `T3 Tools Inc.`.

### Q42. How can individuals or companies sponsor Alstead Workshop?

Visit `https://alstead.asv-labs.com/sponsors` (or reach out directly via the contact link listed there) to support independent, local-first open-source engineering. Sponsors never get backdoors or telemetry — sponsorship keeps the Apache-2.0 core fast, independent, and vendor-neutral.

### Q43. Why did a cloud request or MCP provider hang? Does Workshop prevent zombie runs?

Workshop enforces **ACP fast-fail** (immediately surfacing non-retryable auth/binary/connection errors instead of hanging silently) and a **2-hour `max-duration` inference gateway watchdog** that terminates runaway runs cleanly and frees slots.

### Q44. How do I report a security vulnerability?

Follow `.github/SECURITY.md` in `ASV-Labs/alstead-open-source` to report vulnerabilities privately via GitHub Security Advisories (available publicly as soon as the repository flips public) or the security contact listed in `SECURITY.md`. Please never open a public GitHub issue for an unpatched security vulnerability.

### Q45. What if I want to verify Alstead's speed on my own machine before trusting any benchmark?

Run either **Settings → Local models → Run `$0` Local Benchmark** in the UI OR run `node scripts/benchmark-local-models.ts` from the terminal. Both measure your exact local hardware live at `$0.00` across real-work prompts and auto-unload every model immediately afterward.

### Q46. How do Multi-Machine Compute Cluster telemetry, `"Is there room?"` routing, and SHA-256 LAN Model Sync work?

When you connect multiple Workshop computers (over LAN, SSH, or Tailscale), the top-bar **Cluster badge** (`N nodes · X/Y GB pooled`) and **Task Model Switcher** let you inspect live node memory and trigger **remote `Load` / `Unload`** on any paired computer without switching sessions. In **Settings → Connections → Compute Cluster**, view **`Online | Offline | X GB Memory you can use`**, switch between **`Library | Activity`**, let **`"Is there room?"` capacity routing** pick a node with headroom and loaded residency, and click **`Sync to this node over LAN`** to transfer Ollama weights over your private network/Tailscale using short-lived tag-scoped HMAC tokens, DNS-pinned private-network validation, `redirect: "error"`, and full SHA-256 manifest + blob verification.

### Q47. How does Inline Compare Models work in the composer?

Toggle **`Compare models`** inside the composer model picker to select **2–4 local and/or frontier models** side-by-side inside one thread (while preserving Cmd/Ctrl-click background thread fan-out when Compare mode is off). In Git worktree mode, each target gets its own isolated worktree; responses stream into synchronized columns with live `tok/s`, latency (`ms`), and cost badges; follow-up messages broadcast to all targets; and clicking **`Continue with this model`** collapses the comparison into the winning thread while cleaning up non-winning threads and clean temporary worktrees.

### Q48. What is Lightweight Swarm Mode (`Review` / `Compare`) and how does it differ from the Kanban Agent Board?

The **Agent Board** is for persistent Kanban cards and ongoing roles. **Swarm Mode** is for fast, single-prompt multi-agent collaboration:

- **`Review` (`2–5` agents):** Independent drafts → cross-review and disagreement flagging → single synthesized answer highlighting unresolved disagreements.
- **`Compare` (`2–10` agents):** Parallel independent replies side-by-side with zero cross-reading.
- **Per-Computer Scheduling & Context Policy:** Slots on different computers run in parallel while slots on the same computer serialize to protect RAM. Choose **`Isolated`** (prompt-only, excluding history/files/memory/tools) or **`Tool-Enabled Research`** (read-only repo/web research within project confinement), or launch from **4 built-in Saved Swarm presets** (`Review my code`, `Weigh a stack idea`, `Help me decide`, `Research brief`) plus custom saved teams.

### Q49. What is the Workshop-native Personal Intelligence / Memory Hub (`/memory`)?

Available at **`/memory`** in the sidebar, **Memory Hub** is a **100% local SQLite** personal memory store organized into **`Identity`**, **`People`**, **`Work`**, and **`Preferences`** with 4 sub-tabs (**`Overview`**, **`Style & About Me`**, **`Connected Folders`**, **`Learning Sources`**) and an interactive **Memory Brain Map**. It requires zero cloud account and sends zero analytics.

### Q50. How do I import past ChatGPT or Claude conversations without dumping noise into Memory Hub?

Click **`Bring in past conversations`** in **`/memory`** and drop in a **ChatGPT** (`conversations.json` or `.zip`), **Claude** (`conversations.json`), or pasted summary. Workshop extracts candidate memories locally and opens a review modal so you inspect, edit, check/uncheck, and approve each memory before anything is saved.

### Q51. How do the Outbound Consent Gate and Edit-Driven Preference Learning protect my privacy?

- **Authoritative Server-Side Outbound Consent Gate:** Before any turn dispatches to a cloud frontier model or web search, Workshop checks on the server whether local Memory Hub items would be injected. Under **`Ask always`** (default), you must explicitly choose **`Send once with memories`**, **`Send without memories`**, **`Always allow for this provider`**, or **`Cancel`**; under **`Never send memories`**, all Memory Hub items are stripped unconditionally on the server.
- **Opt-In Edit-Driven Preference Learning:** When you edit generated diffs or prose, Workshop can surface **`Accept to Memory`** / **`Dismiss`** preference proposals so your memory store never mutates silently behind your back.

### Q52. Does the `Popular right now` local model feed send telemetry or my searches?

**No.** The **`Popular right now`** feed in **Settings → Local models** is strictly opt-out (1-click **`Turn off`** toggle), queries only public Hugging Face / Ollama trending lists over HTTPS with no redirects, and sends **zero** user search terms, cookies, prompts, or machine identifiers.
