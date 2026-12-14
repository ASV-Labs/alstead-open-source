# RFC-001: Alstead Co-Work & Team Agents ("Talk to My Coworker's Agent First")

- **Status:** In Implementation (`v1.4.0`)
- **Author:** ASV Labs Architecture & Engineering
- **Target Versions:** Alstead Workshop `v1.4.0` + Alstead Anywhere Cloud `v1.1.0`
- **Classification:** Architecture & Product Specification (Versioned Engineering Record)
- **Date:** 2026-12-13
- **Scope Verdict:** **C) Both — Open-Source Alstead Workshop + Paid Alstead Anywhere Cloud**

---

## 1. Problem Statement & Product Thesis

Software engineers lose hours every week to synchronous interruptions ("Hey, why did you change the billing webhook payload?", "Which env vars does this microservice expect?", "Can you check if my branch breaks your migration?"). Meanwhile, every engineer's local coding agent already holds rich context on their repositories, active branches, architectural decisions, and recent changes — locked inside a single-player silo.

**User Demand:**

> _"Someone needs to make a feature where I can talk to my coworker's agent directly instead of having to waste their precious time."_

**Product Thesis:**

- **Cursor, Claude Code, and Codex** are single-player tools.
- **Slack / Teams bots** lack live awareness of an engineer's active codebase, worktrees, and local context.
- **Alstead** becomes the first **Multiplayer Local-First Agent Desk**:
  - **Alstead Workshop (Apache-2.0 Open Source, `$0`)** delivers best-in-class single-player development, local `$0` JEV inference, isolated guest worktrees, enforced Git agent attribution, and an open 1:1 peer protocol (LAN / Tailscale / self-hosted `infra/relay`).
  - **Alstead Anywhere Teams (Paid Cloud)** delivers the multi-user control plane that real teams cannot self-manage cleanly: **Always-On Cloud Shadow Agents** (answers when laptops sleep), **Org Identity & Instant Offboarding**, **Team Agent Directory (`@teammate/agent`)**, **Managed Encrypted Relay (`alstead-connect.com`)**, **Mobile/Watch Escalation Push**, and the **Append-Only Team Audit Ledger**.

---

## 2. Architecture Split: Workshop vs. Alstead Online (Why It Is **C — Both**)

| Responsibility                  | Alstead Workshop (Open Source, `$0`)                                                                                                                                                                                                                      | Alstead Anywhere Cloud (Paid Teams Tier)                                                                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Execution & Sandbox**         | Local execution host, L0–L4 policy enforcement, isolated guest Git worktrees, `$0` JEV local model triage, outbound `SecurityScan` secret/watchlist redaction.                                                                                            | **Cloud Shadow Agent**: answers Tier L1/Q&A from opt-in synced `pgvector` memory & PR summaries when the owner's laptop is offline/asleep.                                            |
| **Identity & Access Control**   | Local `RpcAuthorization` scope enforcement (`filesystem:read`, `source-control:write`, `terminal:operate`) + manual peer `PairingGrantStore`.                                                                                                             | **Org Workspace Directory**, Role RBAC, **Ed25519 Connect Identity & Scoped Allowance Grants** (`connectIdentity.ts`, `connectAllowance.ts`), instant offboarding revocation.         |
| **Agent Discovery & Messaging** | Open **Coworker Desk Protocol** (`coworkerDesk.*` RPC, MCP `ask_coworker_agent` tool, A2A `/.well-known/agent-card.json`) over LAN / Tailscale / self-hosted `infra/relay`.                                                                               | **Team Agent Directory** (`@bob/billing-agent`), **Cross-Teammate Agent DMs & Channels** (`agentDms.ts`, `agentGroups.ts`), managed NAT-free encrypted relay (`alstead-connect.com`). |
| **Attribution & Visibility**    | Owner-badged Projects & Worktrees UI, 1-click **Freeze / Revoke Guest Worktree**, **Enforced Git Agent Trailers** (`Co-Authored-By`, `Alstead-Agent`, `Alstead-Operator`, `Alstead-Delegated-By`), split **`Personal` \| `Teamwork`** Morning Desk Brief. | **Append-Only Cross-User Attribution & Settlement Ledger** (`0120`/`0128`), org-wide DLP watchlist policies, **Mobile/Watch Push Escalations** & 1-tap approval cards.                |

**Why not Workshop-only?** Pure P2P fails the moment a coworker closes their laptop lid, leaves the office VPN/Tailscale, changes teams, or needs org-wide audit compliance.  
**Why not Alstead Online-only?** Codebases, active branches, worktrees, local `$0` models, and secret scrubbing live on the developer's machine — Workshop MUST enforce local sandboxing, worktree ownership badges, and Git commit trailers locally.

---

## 3. Existing Codebase Primitives (Verified Reuse Map)

Alstead already has ~70% of the foundational infrastructure built across both repositories:

### Alstead Anywhere Cloud

- `packages/plane/src/agentDms.ts` + `packages/domain/sql/0041_agent_dms.sql` — Unordered-pair agent DMs, self-DM guard, and automatic `redactCredentialPatterns()` scrubbing.
- `packages/plane/src/agentGroups.ts` + `0039_agent_groups.sql` — Multi-agent group channels for cross-team collaboration.
- `packages/plane/src/agentIdentity.ts` + `0038_agent_identity.sql` — Structured per-agent `identity`, `personality`, and `notes` cards.
- `packages/api/src/connectIdentity.ts` + `connectAllowance.ts` + `0115`/`0116`/`0131` — Ed25519 signed Connect tokens, allowance grants, and anti-replay nonces.
- `packages/domain/sql/0031_workspace_sessions.sql` + `0128_agent_job_settlement_receipts.sql` — Multi-user workspace RBAC and append-only attribution ledger.
- `pgvector` semantic memory store — Foundation for Always-On Cloud Shadow Q&A.

### Alstead Workshop (Desktop & Local Server)

- `apps/server/src/relay/AgentAwarenessRelay.ts` + `infra/relay/` — Signed relay JWT publishing and self-hostable Cloudflare Worker relay.
- `packages/contracts/src/clientRpcPermissions.ts` + `apps/server/src/auth/RpcAuthorization.ts` — Payload-aware per-RPC scope enforcement (`filesystem:read`, `filesystem:write`, `source-control:write`, `terminal:operate`).
- `packages/shared/src/securityScan.ts` + `apps/server/src/security/SecurityScanService.ts` — Deterministic secret detector + Built-in Confidential Hygiene Dictionary + local-only Custom Watchlist + symlink-safe workspace root confinement (reused directly as the **mandatory outbound reply scrubber**).
- `apps/server/src/morningBrief/MorningBriefService.ts` — Existing `$0` local Morning Desk Brief engine, ready to split into `Personal` and `Teamwork` report surfaces.
- `apps/server/src/localCompute/` (JEV Router) — Routes incoming coworker Q&A to `$0` local `Quick`/`Code` models by default so teammates never burn the owner's frontier subscription.

---

## 4. Core Design Pillars

### 4.1 Five-Tier Explicit Access Ladder (Safe Default → Full "No-Rules" Opt-In)

Different developers and teams accept different workflow risk profiles. Mirroring Alstead's personal execution model (safe default with opt-in power modes), Coworker / Team access is configured **per-project** and **per-teammate or team role** across 5 explicit tiers:

| Tier   | Name                                               | Default?                    | Capabilities Allowed                                                                                                                                                                                                                            | Isolation & Safety Controls                                                                                                                                            |
| ------ | -------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L0** | **Off (Private)**                                  | **Yes (Default)**           | Zero external reachability.                                                                                                                                                                                                                     | Zero egress; agent not listed in directory.                                                                                                                            |
| **L1** | **Office Hours Concierge**                         | Opt-in default              | Q&A strictly from published thread summaries, `docs/`, PR/commit metadata, and `AgentIdentity` notes.                                                                                                                                           | Zero live repo read, zero tools, zero shell. Works offline via Cloud Shadow.                                                                                           |
| **L2** | **Read-Only Repo Q&A**                             | Opt-in                      | Ephemeral read-only subagent inspects code inside **one allowlisted project root** and returns cited answers (`repo@sha:path:line`).                                                                                                            | `filesystem:read` confined via `isCwdWithinAllowedRoots`, zero writes, zero terminal, zero `.env`/secret files.                                                        |
| **L3** | **Supervised Co-Work (Guest Worktree)**            | Opt-in                      | Teammate or their agent works inside a **dedicated isolated guest Git worktree** (`.alstead/guest-worktrees/<owner-handle>/<session-slug>` on branch `cowork/<owner-handle>/<slug>`), edits files, runs approved tests, and proposes a diff/PR. | Cannot touch owner's active checkout/branch; shell/commits require owner approval (`approval-required`); 1-click **Freeze / Revoke Worktree** kill switch.             |
| **L4** | **Trusted Co-Operator ("No Rules" / Full Access)** | Explicit break-glass opt-in | Full agent execution inside an isolated guest worktree (or explicitly shared checkout) with autonomous tool/shell execution for trusted pair-programming partners.                                                                              | Requires **typed confirmation** + explicit **revocable lease** (e.g., 4h / 24h / 7d / persistent with reminder), full audit logging, and visible live presence banner. |

**Cross-Tier Non-Negotiable Guardrail:** Outbound secret & confidential-watchlist scrubbing (`SecurityScan`) is **unconditionally enforced across L1–L4 (non-disableable)** so even L4 co-work cannot accidentally leak `.env` keys, private host paths, or personal credentials into team chat.

---

### 4.2 Clear Owner & Presence Attribution in Worktrees & Projects

A host owner must **never** wonder who is inside their codebase or what is happening on their machine:

1. **Worktree & Thread Ownership Metadata (Schema + UI):**
   - Extend project worktree and thread metadata with:
     - `ownerKind: "local" | "coworker" | "team-agent"`
     - `ownerHandle: string` (e.g., `@charles`, `@alice`)
     - `agentIdentity: { agentId, displayName, provider, model }`
     - `delegatedByHandle?: string` (the machine/project owner who granted access)
     - `accessTier: "L1" | "L2" | "L3" | "L4"`
     - `leaseExpiresAt?: IsoDateTime`
2. **Unmistakable Visual Identification:**
   - **Sidebar Projects & Worktrees:** Every guest/coworker worktree renders a prominent **Owner Pill** (e.g., `Guest · @alice · L3` with distinct accent border) separated from `Your Worktrees`.
   - **Active Thread Header & Live Presence Bar:** When a foreign human or coworker agent is active in a project, display a persistent top badge (`@alice's Claude Agent active in worktree guest/alice-webhook-fix · L3`) with two immediate controls: **Inspect Live Diff** and **Freeze / Revoke**.
   - **Git Worktree Naming Convention:** All guest worktrees live under `.alstead/guest-worktrees/<owner-handle>/<session-slug>` on branches prefixed `cowork/<owner-handle>/<slug>`, making foreign work immediately obvious even in raw `git worktree list` and `git branch`.

---

### 4.3 Enforced Agent Tagging (Git Trailers, PRs & Audit Ledger)

Every commit, patch, or PR produced by an agent — solo **or** teamwork — must carry deterministic, machine-parseable attribution modeled on GitHub's `Co-Authored-By:` convention:

```text
fix(billing): handle v2 webhook idempotency header

Co-Authored-By: Alstead Agent (claude-sonnet-4.6) <agent+claude@alstead.local>
Alstead-Agent: billing-concierge@bob
Alstead-Operator: @alice
Alstead-Delegated-By: @bob
Alstead-Access-Tier: L3
Alstead-Session: thr_01j...
```

**Enforcement Layers:**

1. **Default-On Server & UI Enforcement (`GitService` + `GitActionsControl`):**
   - Every commit initiated through Alstead Workshop (by a user running an agent thread, by an autonomous agent tool call, or via a coworker guest worktree) automatically appends standardized `Co-Authored-By` and `Alstead-*` trailers.
   - Multi-agent turns (e.g., Alice's Codex agent + Bob's Billing Concierge collaborating) emit **multiple `Alstead-Agent:` trailers** so every contributing agent is credited!
   - Configurable policy in Source Control Settings: **Enforce on all agent commits (Default)** / **Enforce on teamwork commits only** / **Custom org trailer format**.
2. **Pre-Commit / CI Verification Hook:**
   - Optional repo-level `commit-msg` verification rule in Alstead Security Scan / Pre-Commit Gate checks that agent-authored branches carry valid `Alstead-Agent:` attribution before pushing.
3. **GitHub PR & Audit Ledger Sync:**
   - PR creation (`pullRequests.*`) automatically includes an **Alstead Attribution Table** (Requesting Operator, Executing Agent(s), Host Owner, Model/Provider, Access Tier, Session ID) and records an immutable entry in Alstead Cloud's `0128` Attribution Ledger.

---

### 4.4 Split Morning Desk Brief (`Personal` | `Teamwork` Report Surfaces)

To keep solo workflows crisp while making teamwork immediately transparent, Morning Desk Brief splits into **two dedicated report surfaces** (segmented tabs in the Morning Brief header, defaulting to `Personal` for solo users and highlighting unread badges on `Teamwork` when active):

1. **`Personal` Surface (Your Work):**
   - Active local Git repos (skips missing-on-disk folders, ranked by recent commits / dirty changes / board cards).
   - Your overnight local scheduled tasks, checkpoints, and recommended quick actions (`QUICK` / `CODE` / `DEEP`).
2. **`Teamwork` Surface (Co-Work & Deflections):**
   - **Questions Deflected While You Focused:** Count + 1-line summaries of coworker questions your L1/L2 agent answered automatically (with 1-click **"Correct Answer → Update Memory"**).
   - **Pending Escalations & Approvals:** Unanswered questions or L3 guest worktree diffs/PRs waiting on your sign-off.
   - **Foreign Activity in Your Codebases:** Active guest worktrees, who entered which project, access tier, lease expiry, and quick **Revoke** actions.
   - **Team Agent Attribution Feed:** Commits/PRs merged across shared projects grouped by `Alstead-Operator` + `Alstead-Agent`.

---

### 4.5 Security, Anti-Hallucination & Compute Protection

```mermaid
sequenceDiagram
    participant Alice as Alice (or Alice's Agent)
    participant Cloud as Alstead Anywhere Cloud (Directory + Relay + Shadow)
    participant Scrubber as SecurityScan Outbound Scrubber
    participant BobW as Bob's Workshop (L0–L4 Policy Engine + Guest Worktree)

    Alice->>Cloud: @bob/billing-agent "Why did webhook v2 drop field X?"
    Cloud->>Cloud: Verify Workspace RBAC + Ed25519 Connect Grant + Tier Policy
    alt Bob's Workshop Online
        Cloud->>BobW: Signed Relay Envelope (caller=@alice, tier=L2, maxDepth=2)
        BobW->>BobW: Enforce L2 policy + $0 JEV local model triage + Root confinement
        BobW->>Scrubber: Draft answer + citations (repo@sha:file:line)
        Scrubber->>Cloud: Redacted reply + CoworkerReplyReceipt
    else Bob's Laptop Offline
        Cloud->>Cloud: Query Bob's opt-in pgvector Shadow Memory (L1 only)
        Cloud->>Alice: Cited Shadow reply OR "Queue 1-line escalation for Bob?"
    end
    Cloud->>Alice: Verified reply with provenance receipt
    Cloud->>BobW: Append to Teamwork Morning Brief + 0128 Audit Ledger
```

- **Prompt Injection Defense:** Incoming coworker prompts are wrapped in strict untrusted-caller framing (`role: coworker_query`, `caller: @alice`, `tier: L2`). Tool invocation is enforced **out-of-band in server code** (`RpcAuthorization` + tool allowlist per tier), never by prompt instruction alone.
- **Anti-Loop / Recursive Delegation Guard:** Every cross-agent envelope carries `hopCount` and `visitedAgents[]` with hard cap `maxDepth = 2` (Alice's agent → Bob's agent → stop; prevents infinite agent-to-agent ping-pong).
- **Compute Protection:** Incoming L1/L2 coworker queries default to **`$0` Local JEV `Quick`/`Code` models** with configurable per-requester daily rate caps and automatic battery/lid-closed deferral to Cloud Shadow.
- **Verifiable Provenance (`CoworkerReplyReceipt`):** Every reply displays exact source citations (`repo@sha:path:line` or `Cloud Shadow @ timestamp`). Low-confidence answers refuse to guess and offer a 1-click async escalation to the human owner.

---

## 5. How Your Four Requirements Reshape the Rollout Plan

Adding **L0–L4 variable trust**, **owner-badged worktrees**, **enforced Git agent tagging**, and **split `Personal | Teamwork` Morning Digests** shifts the critical path in one major, positive way: **Attribution & Ownership become Phase 0** (shipped BEFORE opening any cross-user network channel!), because L3/L4 teamwork and Teamwork Digests cannot be trusted without immutable attribution first.

### Revised 4-Phase Rollout Plan (Post-`1.3.3` Gate)

| Phase                                                | Target                   | Repo(s)                                         | Deliverables                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------- | ------------------------ | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 0: Attribution & Ownership Foundation**      | `v1.4.0-alpha` (~1 week) | **Workshop** (Core) + **Cloud** (Ledger schema) | 1. **Enforced Git Agent Tagging** (`Co-Authored-By` + `Alstead-Agent` / `Alstead-Operator` / `Alstead-Session` trailers on all agent commits + multi-agent support + Settings toggle).<br>2. **Worktree & Project Owner Metadata + UI Badges** (`ownerKind`, `ownerHandle`, `agentIdentity`, visual owner pills, `.alstead/guest-worktrees/` layout).<br>3. **Split Morning Desk Brief UI** (`Personal` \| `Teamwork` segmented surfaces, ready to light up as teamwork events arrive). |
| **Phase 1: Office Hours MVP (L0–L2 Q&A)**            | `v1.4.0` (~1–2 weeks)    | **Both** (Workshop + Cloud)                     | 1. **Workshop:** Per-project **L0–L2 Coworker Policy**, `$0` local JEV triage, outbound `SecurityScan` scrubber, verifiable `CoworkerReplyReceipt`, open 1:1 `coworkerDesk.*` RPC.<br>2. **Cloud:** Wire existing `agentDms.ts` + `agentIdentity.ts` + `connectIdentity.ts` into **Team Agent Directory** (`@teammate/agent`) + `@mention` picker in Workshop & Mobile.<br>3. **Morning Brief `Teamwork` surface** shows questions deflected + 1-click correction.                      |
| **Phase 2: Always-On Cloud Shadow & L3/L4 Co-Work**  | `v1.5.0` (~2 weeks)      | **Both** (Workshop + Cloud)                     | 1. **Cloud Shadow Agent:** Opt-in encrypted `pgvector` sync for offline laptop Q&A + 1-tap Mobile/Watch escalation push.<br>2. **L3 Supervised Guest Worktrees + L4 Trusted Co-Operator ("No Rules")** with typed confirmation, revocable leases, live presence banner, and 1-click **Freeze / Revoke Worktree**.<br>3. Full `0128` Team Audit Ledger attribution for every guest commit/PR.                                                                                            |
| **Phase 3: True Agent-to-Agent Co-Work (MCP + A2A)** | `v1.6.0`                 | **Both** (Workshop + Cloud)                     | 1. `ask_coworker_agent` MCP tool + A2A `/.well-known/agent-card.json` discovery with `maxDepth=2` anti-loop guard.<br>2. Multi-agent contract negotiation & joint diff handoffs across teammates' agents, with multi-agent `Alstead-Agent:` Git trailers and dual human approval cards.                                                                                                                                                                                                 |

---

## 6. Versioned Technical Documentation Standard (Standing Practice)

Per founder directive, starting with `v1.3.3` / `v1.4.0`, every major capability or architectural change will carry a paired versioned write-up:

- **Design Proposals:** `docs/rfcs/RFC-NNN-<slug>.md` (created before implementation; updated with final shipped commit SHAs on merge).
- **Release Annotations:** `docs/releases/vX.Y.Z.md` (concise engineering changelog linking shipped PRs/SHAs, security checks, benchmarks, and RFCs).
- **Cloud & Drive Mirror:** Published RFCs and release briefs mirrored to `My Drive → Alstead → Docs & Pitch` for mobile review.
