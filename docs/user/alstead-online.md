# Alstead Online (Optional Hosted Operating Environment)

**Alstead Online** (`https://alstead.asv-labs.com` — also referred to as **Alstead Anywhere**) is the optional hosted operating environment and governance plane that sits _beside_ your local **Alstead Workshop** workstation.

Following **Option 3 ("The Obsidian Playbook")**, Alstead Workshop remains **100% Apache-2.0 open source, local-first, and free forever** (zero mandatory account, zero telemetry; `v1.6.8` source-verified across macOS Apple Silicon, Windows 11 Native + WSL2 `Ubuntu-24.04`, iPhone Duo `iOS 27.3`, Android Foldables, and Wear OS, with the Apple Developer ID signed & notarized macOS `.dmg` auto-update feed currently serving `v1.6.7`). You never need an Alstead Online account to run local models, coding CLIs, Ghostty terminal, worktrees, or self-hosted remote access (`infra/relay`).

When you _opt in_ to Alstead Online, it adds a multi-computer control room backed by a PostgreSQL capability kernel for things a single laptop cannot easily do alone:

1. **Unified multi-computer desk (`/overview`, `/workshop`):** See and open your Workshop machines in one browser tab over LAN, Tailscale, or optional managed remote access.
2. **Scoped agent governance (`alst_` keys & `Needs you`):** Create named agents on `/agents` with granular per-tool permissions, rotate/pause/retire keys immediately, and intercept unauthorized calls in the `/needs-you` human-in-the-loop queue.
3. **Durable shared Memory over MCP (`/memory`):** A workspace memory spine (`About you`, `Company`, `Voice`, `People`, `Docs`) that your local Workshop agents and external coding CLIs can read and write using a memory-only key.
4. **Team coordination & auditability (`/team/agents`, `/ledger`, `/board`):** Publish opt-in Team Agent Cloud Shadow notes (`RFC-001`), inspect an append-only capability **Ledger** (which never stores message bodies, memory text, or keys), and sync Board cards in the operator lab (`board__sync` on `/api/plane/mcp`).
5. **Bounded cloud work (`/work` — operator lab):** Run explicit, spending-limited, read-only cloud tasks using encrypted BYO model API keys (`/models`), with cryptographic evidence receipts.

---

## The Hard Security Boundary

Alstead Online is built around a strict separation between your local machine and the hosted control plane:

- **Alstead Online never runs your local Workshop agents.** All local models (`Ollama`, `llama.cpp`, `MLX`, `LM Studio`) and BYOS coding CLIs (**Claude Code, Codex, Grok, Gemini / Antigravity, Cursor, OpenCode, Hermes, Pi, Muse**) run exclusively on your computer.
- **Alstead Online never sees your local files, repositories, Workshop threads, or provider sign-ins.** Your `statev2.sqlite` database, Git checkouts, worktrees, and local CLI credentials stay on your own machine.
- **Alstead Online cannot stop a process running locally on your computer.** Local execution, `Supervised` (`approval-required`) gates, and process lifecycles remain under your machine's control.
- **Browser-direct pairing only:** For direct Workshop computers, Alstead Online stores **only the computer's name and origin address**. One-time pairing tokens stay in the browser URL fragment (`#token=...`) and pass straight from your browser to your local Workshop server — never to Alstead Online's servers.

---

## All 6 Integration Bridges

Alstead Online connects to Alstead Workshop through six explicit, cleanly bounded bridges:

|  #  | Bridge                             | Contract / Endpoint                                                                                            | What Crosses                                                                                                            | What Stays Separate                                                                                                       |
| :-: | :--------------------------------- | :------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------ |
|  1  | **Direct Pairing & Embed**         | `@alstead/workshop-contract` v1 (`/.well-known/alstead-workshop/environment`, `?embed=alstead`, `postMessage`) | Computer name + origin address; browser probes local Workshop and syncs theme via `alstead:appearance`                  | `#token=...` stays in browser hash; threads, files, and local sessions never touch Online servers                         |
|  2  | **Optional Managed Remote Access** | `alstead connect` (`EdDSA` JWT, `connect:manage` / `connect:frame`, `POST /api/connect/allowance`)             | Short-lived scoped JWTs, environment links, `0\|1` allowance check, `MessagePort` token transfer                        | Relay never reads Online's Postgres DB; static managed client never frames tunnel root; `infra/relay` stays self-hostable |
|  3  | **Shared Memory (Inbound MCP)**    | `https://alstead.asv-labs.com/api/plane/mcp` (Streamable HTTP + `Bearer alst_...`)                             | Workspace Memory read/write (`scopes: ["health", "memory"]`) across the 5-client selector                               | Key cannot send email, spend money, or call unticked capabilities; revocable anytime in `/agents`                         |
|  4  | **Bi-Directional Board Sync**      | `/api/plane/mcp` (`tools/call` `board__sync`, `scopes: ["health", "board_sync"]`)                              | Board cards, waiting states, and `Accept` / `Send back` decisions (UI uses `/api/plane/board` + `workshop/[id]/decide`) | Local execution stays in Workshop; operator-lab gated during alpha                                                        |
|  5  | **Team Agents Directory**          | `RFC-001` (`/team/agents`, `L0–L4` Cloud Shadow up to 16 KB, escalation inbox)                                 | Opt-in scrubbed Cloud Shadow notes, deterministic keyword answers, provenance/redaction receipts                        | Auto-rejects raw secrets; **no cloud AI inference**; `L3`/`L4` live remote execution not active yet in alpha              |
|  6  | **Signed Update Feed & Downloads** | `/workshop-updates/latest-mac.yml`, `/download`, `/sponsors`                                                   | Signed macOS build metadata (`latest-mac.yml`), release archives, and open-source info                                  | Build artifacts only; zero user telemetry                                                                                 |

### 1. Direct Computer Pairing & Embedded Workspace (`@alstead/workshop-contract` v1)

When you add a computer on `/workshop` in Alstead Online:

- Your browser queries the computer directly at `/.well-known/alstead-workshop/environment` (falling back to `/.well-known/t3/environment` for older builds) to verify its `environmentId`, `serverVersion`, and `contractVersion`.
- One-time pairing tokens travel strictly in the URL fragment (`#token=...`) from your browser to `<origin>/pair`.
- Opening `/workshop/workspace?c=<id>` frames Workshop's web UI with `?embed=alstead` and synchronizes Day/Night theme tokens over `window.postMessage` (`alstead:appearance-ready` → `alstead:appearance`).
- Note: If Alstead Online is served over `https://` and your computer uses plain `http://` on a non-loopback LAN IP, browsers block mixed-content embedding; use **Tailscale HTTPS**, open the computer in its own tab, or use managed remote access.

### 2. Optional Managed Remote Access (`alstead connect`)

To reach a Workshop computer across networks without opening router ports or hosting your own relay:

- On the host, run `alstead connect` (or toggle **Use from your phone** in the desktop app).
- Alstead Online issues short-lived **`EdDSA`** JWTs (`aud: alstead-connect-relay`) with either `connect:manage` (managing computer links) or single-environment `connect:frame` (`eid`-pinned).
- The relay checks owner limits by calling Alstead Online's signed `POST /api/connect/allowance` endpoint (Ed25519 signature + anti-replay nonce) — the relay never has direct access to Alstead Online's PostgreSQL database.
- Inside the web control room, `connect:frame` tokens are handed off exclusively over a transferred **`MessagePort`** (the static managed client never frames a raw tunnel root).
- Prefer full infrastructure ownership? Deploy [`infra/relay`](../../infra/relay/README.md) on your own Cloudflare account, or use LAN / SSH / Tailscale HTTPS — all free forever. See [Remote access](./remote-access.md).

### 3. Inbound Streamable HTTP MCP Shared Memory (`/api/plane/mcp`)

To give your local coding agents persistent shared workspace memory without exposing email, billing, or other capabilities:

1. In Alstead Online, mint a memory key on `/workshop` (Step 3) or `/agents` — these `alst_...` bearer keys are scoped strictly to `health` and `memory`.
2. Connect your local client to `https://alstead.asv-labs.com/api/plane/mcp` using the **5-client selector** on `/workshop` Step 3 or `/agents`:
   - **Any MCP client** (generic Streamable HTTP JSON snippet)
   - **Claude Code**
   - **Codex**
   - **Cursor**
   - **Gemini CLI**
   - **OpenCode**
3. Rotate, pause, or revoke the `alst_` key anytime in `/agents`. See [Outside agents (MCP)](./outside-agents.md) for both local Workshop `/mcp` and Alstead Online `/api/plane/mcp`.

### 4. Operator-Lab Bi-Directional Board Sync (`board__sync` on `/api/plane/mcp`)

- Uses an `alst_` key scoped to `health` and `board_sync` calling JSON-RPC `tools/call` for the `board__sync` MCP tool on `/api/plane/mcp` (while Alstead Online's `/board` console UI uses `/api/plane/board`, `/api/plane/board/[id]`, and `/api/plane/board/workshop/[id]/decide`).
- Configured in Workshop under **Settings → Connections → Alstead Board sync**.
- Syncs cards and `Accept` / `Send back` decisions while **all local agent execution stays inside Workshop**. In Alstead Online alpha, Board (`/board`) is gated to the operator lab. See [Board sync](./board-sync.md).

### 5. Team Agents / Co-Work Directory (`RFC-001`, `/team/agents`)

- Publishes opt-in agent directory entries across the **`L0–L4`** trust ladder with an optional sanitized **Cloud Shadow** summary (up to **16 KB**).
- Incoming questions on `/team/agents` run **deterministic keyword lookup with no cloud AI inference**, return provenance and redaction receipts, and automatically scrub/reject raw secrets.
- Unanswered questions can be sent to the owner's **Escalation inbox** on `/team/agents`.
- **Honest alpha scope:** In Alstead Online alpha, `L3` (live per-action Workshop approval) and `L4` (live autonomous delegation) remote execution over `/api/cowork/ask` are **not active yet** — queries currently answer from opt-in Cloud Shadow notes only.

### 6. Signed Release Update Feed & Public Routes

- `/workshop-updates/latest-mac.yml` serves the signed macOS desktop update manifest and `.zip` archives for Workshop's in-app updater (currently serving signed `v1.6.7`, while `v1.6.8` is verified from source across macOS, Windows 11 Native + WSL2, iOS, Android, and Wear OS).
- `/download` and `/sponsors` are public static pages comparing Apache-2.0 Workshop (`$0`) with optional Alstead Anywhere and explaining how to sponsor open-source development.
- These routes serve build artifacts and static pages only — **zero user telemetry**. See [Telemetry](./telemetry.md).

---

## Honest Alpha Limits & Current Behavior

Alstead Online (`https://alstead.asv-labs.com`) is currently in **invite-gated alpha**:

- **Invite-gated & free while in alpha:** Sign-in requires an invite code (or allowlisted email). Everything is **free while in alpha** — plans show `Free ($0)` vs planned `Personal ($25/mo · Planned · not on sale yet)`, and **nothing is on sale yet**.
- **Alpha navigation (9 surfaces + operator lab):** Standard alpha workspaces see **Desk** (`/overview`), **Workshop** (`/workshop`), **Agents** (`/agents`), **Team Agents** (`/team/agents`), **Model keys** (`/models`), **Memory** (`/memory`), **Connections** (`/connections`), **Ledger** (`/ledger`), and **Account** (`/account`), plus **Needs you** (`/needs-you`). **Work (lab)** (`/work`) and **Board (lab)** (`/board`) are **operator-lab gated** during alpha.
- **Model keys vs BYOS subscriptions:** Hosted cloud runs on `/work` require vendor API keys in **Model keys** (`OpenAI`, `Anthropic`, `Gemini`, `xAI`, `OpenAI-compatible`) — subscription sign-ins (ChatGPT/Codex, Claude, Grok, Gemini) work locally in **Alstead Workshop**, and `Local` providers are refused for hosted cloud runs.
- **Ledger signal-to-noise:** The append-only **Ledger** (`/ledger`) records capability operations without message bodies, memory text, or secrets. By default, `/ledger` hides idle per-minute `schedule.tick` (`count=0 code=ok`) heartbeat rows so real operations stay visible; toggle off **Hide idle ticks** anytime to view the full raw audit stream.
- **Remote & directory limits:** `L3`/`L4` live remote co-work execution is not active yet in alpha, `Memory` automatic capture and cross-computer sync are marked coming soon, and payment/card/autonomous publishing capabilities remain default-deny in `/needs-you`.
