# Changelog

All notable changes to **Alstead Workshop** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.6.8] — 2026-12-25

- **Persistent Mode Windows `ShellVerifier` & Path Redaction:** Fixed Windows `cmd.exe` script quoting, POSIX/win32 verification parity, and host-path redaction in `ShellVerifier`.
- **Co-Work / Security Scan Hardening:** Updated `ENV_KEY_VALUE_RE` to case-insensitive matching so lowercase env-style secret assignments are caught during outbound scrubbing and pre-commit scans.
- **Responses 32K Fit & Reasoning-Stream TTFT Telemetry:** Aligned Responses 32K context-budget enforcement and recorded reasoning-stream TTFT and native decode `tok/s` telemetry across `InferenceGateway`, `LocalComputeTelemetry`, and `benchmark-local-models.ts`.
- **HALO Reactive Grounder & `loginwindow` Guard:** Added reactive grounder status refresh in `HaloService` and fail-closed `loginwindow` lock detection across `HaloService` and `native/halo-hands/Windows.swift`.
- **Windows `ScheduledTaskService` & Terminal Fixes:** Applied verbatim `cmd.exe` quoting for Windows gate scripts, resolved replay race conditions, awaited `taskkill` tree cleanup on gate timeouts, and pinned POSIX terminal test assumptions.
- **iPhone Duo & Android Foldable Posture / Orientation / Navigation:** Resolved Duo posture metrics and `SettingsSheet` navigation collisions, unlocked unfolded Android foldable rotation with active-display capture and keyguard wake support, and added Duo / Android fold showcase automation drivers.

## [1.6.7] — 2026-12-24

- **Persistent Mode (`ALPHA`):** Durable, SQLite-backed autonomous multi-iteration research & development execution with atomic worker leases, crash recovery, context compaction/rotation, hardware-aware resource guards, non-destructive `artifact_append`/`artifact_patch` deliverables (`REPORT.md`, `EXECUTION_SUMMARY.md`, `CHANGES.diff`), isolated Git worktrees, and separated Artifact / Evidence / Rubric / opt-in Shell verification.
- **Streamlined Chat Composer:** Collapsed the redundant `QUICK | THINK | DEEP` pill switch (retaining the reasoning dropdown), capped long local model names, and integrated the `Persistent ALPHA` toggle, server/model dropdowns, background session indicator, and inline deliverable viewer directly inside the main chat composer.
- **Security Hardening:** Blocked `VITE_DEV_SERVER_URL` in packaged Electron builds, closed blind HTTP redirect SSRF and XML breakout vectors in research retrieval, redacted OTLP URL credentials and malformed `ALSTEAD_OTLP_HEADERS` secrets, and enabled desktop `dpop` header redaction.

## [1.5.0 – 1.6.5] — 2026-12-19 to 2026-12-23

- **HALO Hands-Free Desktop Control & Kokoro-82M Neural Voice (macOS):** Added 21 provider-agnostic `halo_*` MCP tools, native Swift helper (`alstead-halo-hands`), Accessibility + Set-of-Mark AX/DOM fusion, local Ollama Dual-Model Visual Grounder, NOCA anti-drift safety & runaway circuit breakers, bundled offline **Kokoro-82M** studio voices (8 voices, off-thread worker, anti-stutter barge-in), floating **Skydive** Voice HUD, **Slop-to-Prompt** cross-platform dictation override, and global `Cmd+Shift+Esc` emergency stop.
- **Full `@alstead/*` Brand Migration & Mass-Market Hardening:** Migrated internal packages/tools (`alstead_*`), hardened workspace/Git/SSH/MCP boundaries, stabilized Grok OIDC auth, Ghostty WASM terminal, mobile foldable parity (`Galaxy Z Fold` & `Apple iPhone Duo`), and Wear OS companion.

## [1.3.1 – 1.4.1] — 2026-12-12 to 2026-12-19

- **Co-Work & Team Agents (`RFC-001`):** Added opt-in `L0–L4` trust ladder (`L0 Off` default), isolated guest worktrees (`.alstead/guest-worktrees/`), session-bound principal lockouts (Migration `066`), instant Freeze & Revoke, A2A `agent-card.json`, outbound secret/IP/watchlist scrubbing, and `Alstead-Agent:` Git trailers.
- **Security Scan, Pre-Commit Gate & Optional Patchline Advisories:** Added deterministic local secret/regression/prompt-injection scanner, custom keyword watchlist, UI Pre-Commit Gate, and opt-in Patchline advisory integration (default `OFF`).

## [1.3.0] — 2026-12-11 (Alstead Workshop OSS Flagship)

First public open-source flagship release of **Alstead Workshop** (`ASV-Labs/alstead-open-source`, Apache-2.0 License), derived from **T3 Code** (`Copyright (c) 2026 T3 Tools Inc.`).

### Added

- **JEV Task-Aware Local Model Auto-Switching:**
  - Automatic per-turn local model routing across **`Quick`**, **`Code`**, **`Deep`**, and **`Vision`** tiers.
  - **6-domain Stakes Guard** evaluating high-risk domains before model selection and execution.
  - Per-turn **`RoutingReceipt`** audit trails showing exact model, tier, and routing rationale directly in the thread.
  - Live **`LocalComputeBar`** and **`TaskModelSwitcherPopover`** workspace controls for real-time routing visibility and manual tier overrides.
  - Hardware-aware **Apple Silicon Metal**, **NVIDIA CUDA VRAM**, and **Intel Mac** telemetry with **1-click `keep_alive=0` model unload** to reclaim memory immediately.
  - **`$0` Local Model Benchmark & JEV Lane Auto-Tuner:** Sequential 1-at-a-time streaming TTFT + `tok/s` benchmark (`Settings → Local models` and `scripts/benchmark-local-models.ts`) with guaranteed loopback-only `$0` execution, automatic RAM unload, 1-click optimal `Quick`/`Code`/`Deep`/`Vision` lane assignment, and atomic `0600` `task-routing-policy.json` persistence across restarts.
- **Nightly Dreaming & Morning Desk Brief (`$0` Local):**
  - Opt-in local-only overnight briefing (`MorningBriefService` + `MorningDeskBriefCard`) combining grounded git pulse and agent board activity with loopback-only local synthesis, randomized prompt-injection boundaries, immediate `keep_alive=0` unload, and 1-click composer prefill.
- **5-Second Zero-Account Local Onboarding & Productivity:**
  - **`Start Locally`** onboarding path that launches a working local workspace in seconds with no account required.
  - **`QuickRunsDeck`** for one-click reusable prompt and workflow launches.
  - **`QUICK | THINK | DEEP`** effort pills in the composer for instant per-turn reasoning depth control.
  - **Self-Healing Live Preview Error Bridge** running under strict Electron **`contextIsolation: true`** to surface runtime preview errors directly back into the active agent loop.
- **Unified Multi-Device & Companion Surfaces:**
  - Unified foldable-aware mobile experience (**`Z Fold`** / **`iPhone Duo`**) sharing state via `packages/client-runtime`.
  - **Synced Agents Board** for monitoring and steering concurrent agent sessions across desktop, web, and mobile.
  - **Galaxy Watch Wear OS companion** with a Jetpack Compose 2D sprite stage, live mascot status, and remote notifications over LAN, SSH, Tailscale, self-hosted `infra/relay`, or optional Alstead Anywhere.
- **BYOS Frontier CLIs & Pro IDE Engine:**
  - Side-by-side orchestration of local model runtimes (Ollama, llama.cpp, MLX) and 9 BYOS coding CLIs (Claude Code, Codex, Gemini, Grok, Cursor, OpenCode, Hermes, Pi, Muse).
  - Built-in Ghostty WASM terminal, inline diff editor, 6 Git hosts (GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo, GitCafe), isolated Git worktrees, and per-turn hidden-ref checkpoints.

### Security & Reliability

- **Comprehensive Hardening (`SEC-001`–`SEC-022`):** End-to-end security hardening across Electron IPC/preload boundaries, MCP tool and workspace-root confinement, auth scopes, and safe-by-default `approval-required` execution, achieving **`0` Critical CVEs**.
- **ACP Fast-Fail:** Deterministic fast-fail handling for unavailable or misconfigured ACP providers to prevent silent stalls.
- **Daily WAL-Safe SQLite Backups:** Automated daily `VACUUM INTO` backups for corruption-resistant local SQLite persistence without blocking active WAL writers.
- **2-Hour Gateway Watchdog:** Enforced `max-duration` (`2h`) local inference gateway watchdog to terminate runaway or zombie runs cleanly.
- **Zero-Failure Server Test Suite:** Stabilized deterministic server test suite verified with `0` failures.

### Privacy

- **Strict Zero-Telemetry / Zero-Analytics Default:** Alstead Workshop ships with zero product analytics, zero installation tracking identifiers, and zero unsolicited phone-home calls. OpenTelemetry (OTLP) diagnostic export is disabled by default and strictly opt-in to user-configured receivers.
