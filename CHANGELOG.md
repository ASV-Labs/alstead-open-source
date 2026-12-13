# Changelog

All notable changes to **Alstead Workshop** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
  - **Galaxy Watch Wear OS 3D companion** with live mascot status and remote notifications over LAN, SSH, Tailscale, self-hosted `infra/relay`, or optional Alstead Anywhere.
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
