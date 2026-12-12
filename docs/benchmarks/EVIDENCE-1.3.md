# Alstead Workshop 1.3.x — Committed Benchmark & Verification Evidence

Every performance or capability figure referenced in Alstead Workshop release notes or launch posts must trace back to a reproducible command, hardware profile, and date recorded here.

## Test Hardware Profile

- **Machine:** Apple Silicon MacBook Pro (Apple M5 Max, 18 cores, 128 GB Unified Memory)
- **OS:** macOS (Apple Silicon `arm64`)
- **Local Runtime:** Native macOS Ollama `0.40.21` on `http://127.0.0.1:11434` (Apple Metal; no Docker virtualization overhead)
- **Date Recorded:** `2026-12-12` (verified against `workshop-v1.3.0` / `workshop-v1.3.1`)

---

## 1. Local Model Streaming & Auto-Unload Benchmark (`$0.00`)

- **Command:**
  ```bash
  node scripts/benchmark-local-models.ts
  ```
  _(or **Settings → Local models → Run `$0` Local Benchmark** in the Workshop UI)_
- **Behavior Verified:**
  - Measures live streaming Time-To-First-Token (TTFT) and decode throughput (`tok/s`) sequentially one model at a time across loopback Ollama models.
  - Sends `keep_alive: 0` immediately after each benchmarked model completes so Workshop-triggered jobs return Ollama `/api/ps` to `{"models":[]}` (`0` resident models in Unified RAM).
  - **Honest Caveat:** Auto-unload (`keep_alive: 0`) is enforced by Workshop for Workshop-triggered runs (benchmarks, Morning Desk Brief, and explicit **Unload** button). If a user runs `ollama run ...` outside Workshop or configures `OLLAMA_KEEP_ALIVE=-1` globally in their OS environment, external Ollama invocations follow the user's global Ollama setting until unloaded.

---

## 2. Live `codex-cli` Tool-Calling Turn Against Local Ollama (`$0.00`)

- **Commit:** `ce19ad64a` (`apps/server/src/inference/InferenceGateway.ts` — `coalesceResponsesDeveloperMessages()`)
- **Root Cause Fixed:** `codex-cli 0.177.3` sends multiple `role: "developer"` items in `/v1/responses` `input[]`, which previously caused Ollama's Qwen Jinja chat template to return HTTP 500 (`System message must be at the beginning`). Coalescing consecutive/multiple developer items into the leading system message resolved the failure cleanly.
- **Automated Regression Verification:**
  ```bash
  vp test apps/server/src/inference/InferenceGateway.test.ts
  ```
  - Result: `47/47` passing.
- **Live End-to-End Turn Observed (`2026-12-12`):**
  - Provider: `codex-cli 0.177.3` routed through Workshop `InferenceGateway` to loopback Ollama `qwen3.5-9b-quick:q4km`.
  - Task: Read `hello.ts` and compute `add(17, 25) = 42` via live tool calling.
  - Observed wall-clock latency: **`7.88s`** at **`$0.00`** cloud spend; verified `/api/ps` returned `{"models":[]}` after auto-unload.

---

## 3. Alstead Security Scan + Live Patchline Security Desk (`2026-12-12`)

- **Commit:** `f156f1509` (`packages/shared/src/securityScan.ts`, `apps/server/src/security/SecurityScanService.ts`, `apps/server/src/security/PatchlineClient.ts`)
- **Automated Verification:**
  ```bash
  vp test packages/shared/src/securityScan.test.ts apps/server/src/security/SecurityScanService.test.ts
  ```
- **Live Dogfood Run Observed (`2026-12-12`):**
  - Scope: `changes` (`18` changed files) + live fetch of `https://raw.githubusercontent.com/ASV-Labs/patchline-data/main/index.json`.
  - Observed latency: **`284 ms`** total across all `18` files + **`371`** live Patchline advisories (`source: "live"`), with `0` raw secret values serialized in RPC output.

---

## 4. Signed & Apple-Notarized macOS Release Pipeline (`$0` Actions Storage)

- **Workflow Runs:** `49039846061` (`workshop-v1.3.0`) and `49051297560` (`workshop-v1.3.1`)
- **Verification:** Both `arm64` and `x64` `.app` bundles passed `spctl --assess` (`source=Notarized Developer ID`) and `xcrun stapler validate`, with cross-job runtime archives relayed via the tag's Draft GitHub Release (`0 MB` GitHub Actions artifact storage consumed).
