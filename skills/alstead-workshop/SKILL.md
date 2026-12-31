---
name: alstead-workshop
description: Operate a user's local Alstead Workshop environment from any external agent (Grokbot, Duet, Dot, Claude Code, Codex, ChatGPT, Cursor, Hermes, or custom MCP/shell bots) over Workshop's authenticated `/mcp` Streamable HTTP endpoint or `alstead mcp-bridge` stdio bridge. Use when asked to inspect projects, read/search threads, launch or steer coding agents, check diffs/worktrees/PRs, review pending approvals, or trigger scheduled tasks inside Alstead Workshop.
---

# Alstead Workshop External Agent Skill

Connect any external agent—**Grokbot**, **Duet**, **Dot**, **Claude Code**, **Codex**, **ChatGPT**, **Cursor**, **Hermes**, **OpenBot**, or a shell bot—into a running **Alstead Workshop** computer using Workshop's built-in Streamable HTTP MCP server (`/mcp`).

Every external connection is explicitly approved by the owner with a hard permission ceiling (`read-only`, `approval-required`, `auto-accept-edits`, `auto`, or `full-access`), visible and revocable at any time in **Settings → Connections**.

---

## 1. Connecting Your External Agent

### Get the MCP URL & Credential

In Alstead Workshop:

1. Open **Settings → Connections → External agent systems → Connect agent…** (or open a saved computer's menu (`⋯`) and choose **Connect external agent…**).
2. Choose either:
   - **OAuth 2.1 (recommended for interactive clients):** Point the client at `https://<workshop-host>/mcp`. Workshop serves RFC 9728 / RFC 8414 discovery (`/.well-known/oauth-protected-resource/mcp`) and dynamic client registration; approve the request in the `/connect-agent` browser screen.
   - **Scoped Bearer Token (for headless bots or fixed-header connectors):** Mint one scoped token per agent in **Connect external agent…** or via CLI:
     ```sh
     alstead auth mcp-client issue --label "Grokbot" --access approval-required --ttl 365d --token-only
     ```
     Tokens work **strictly on `/mcp`** and never grant access to the rest of the host.

> **Cloud reachability note:** Agents on the same machine or tailnet can reach `http://127.0.0.1:<port>/mcp` or your Tailscale Serve HTTPS URL. Cloud-hosted agents (such as `grok.com/bot`, Claude / Claude Duet, ChatGPT, or Dot) require a public HTTPS route to `/mcp` (Alstead Connect, Tailscale Funnel, or Cloudflare Tunnel). When using OAuth 2.1 over a custom HTTPS origin, save your **Public HTTPS origin** directly in **Settings → Connections → External agent systems** (takes effect immediately with zero restart), or set `ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS=https://<your-public-origin>` on headless/container Workshop hosts so OAuth discovery advertises that exact origin. If you put Cloudflare Access or an SSO gateway in front of your tunnel, add a Bypass policy for `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, and `/oauth/mcp/*` (Cloudflare Access's `/.well-known/*` wildcard only matches a single path segment).

### Client Setup Snippets

#### Grokbot (`grok.com/bot` / `config.toml`)

- **Web UI (`grok.com/bot`):** Open **Settings → Connect Apps → Add a custom connector → Add MCP Server** → enter **Name** (`alstead-workshop`), **Server URL** (`https://<workshop-host>/mcp`), and **Headers** (`Authorization` = `Bearer <token>` using a scoped token from **Connect agent…**). Upload `alstead-workshop-SKILL.md` under **Settings → Skills → New Skill → Upload skill file**.
- **TOML (`config.toml`):**
  ```toml
  [mcp_servers.alstead_workshop]
  url = "https://<workshop-host>/mcp"
  enabled = true

  [mcp_servers.alstead_workshop.headers]
  Authorization = "Bearer ${env:WORKSHOP_MCP_TOKEN}"
  ```

#### Claude & Claude Duet (Custom Connectors over OAuth 2.1)

1. Open **Claude** (`Claude` desktop app or `claude.ai`) → **Plugins → Add → Add custom connector**.
2. Paste `https://<workshop-host>/mcp` and click **Continue** — Claude auto-detects **Alstead Workshop** with **OAuth Detected** (**Automatic registration (DCR)**).
3. Click **Add** and approve in your browser on `/connect-agent`. Once connected, **Alstead Workshop** syncs automatically into **Claude Duet → Settings → Connections → Your plugins → Connectors**.

#### ChatGPT (Web + Android/iOS & Desktop over OAuth 2.1)

- **ChatGPT Web & Phone (Android / iOS — recommended for mobile sync):** Open **`chatgpt.com/plugins` → Add → Add custom MCP server** → enter **Name** (`Alstead Workshop`), **MCP Server URL** (`https://<workshop-host>/mcp`), and **Authentication: OAuth** → check the confirmation box and click **Create as a plugin**, then approve in your browser on `/connect-agent`. Syncs automatically to `chatgpt.com` and the ChatGPT mobile app (Android/iOS).
- **ChatGPT Desktop (Mac/Windows — local to desktop only):** Open **Settings → Manage extensions → MCPs → Add server** → switch **Type** from `STDIO` to **Streamable HTTP** → enter **Name** (`alstead_workshop`) and **URL** (`https://<workshop-host>/mcp`) → keep **OAuth client registration: Automatic** → click **Save**, then click **Authenticate** and approve on `/connect-agent`. _(Desktop extensions do not sync to mobile apps; add the plugin on `chatgpt.com/plugins` for phone access.)_

#### Dot (`getdot.ai`)

1. Open **Settings → Connections → Add MCP Server**.
2. Set Name `Alstead Workshop`, Slug `alstead-workshop`, and Server URL `https://<workshop-host>/mcp`.
3. Add header `Authorization` = `Bearer <token>`, save, and verify which mutating tools you want enabled.

#### Claude Code & Codex CLI

```sh
# Claude Code (OAuth)
claude mcp add --transport http alstead-workshop https://<workshop-host>/mcp
claude mcp login alstead-workshop

# Claude Code (Bearer token)
claude mcp add --transport http --scope user alstead-workshop https://<workshop-host>/mcp \
  --header "Authorization: Bearer $WORKSHOP_MCP_TOKEN"

# Codex (OAuth or Bearer token env var)
codex mcp add alstead-workshop --url https://<workshop-host>/mcp --bearer-token-env-var WORKSHOP_MCP_TOKEN
```

#### Stdio-Only MCP Hosts & Shell-Only Bots

For desktop or bot hosts that only speak stdio MCP (never pass raw tokens in CLI arguments):

```json
{
  "mcpServers": {
    "alstead-workshop": {
      "command": "alstead",
      "args": [
        "mcp-bridge",
        "--url",
        "http://127.0.0.1:3773/mcp",
        "--token-env",
        "WORKSHOP_MCP_TOKEN"
      ],
      "env": {
        "WORKSHOP_MCP_TOKEN": "<token-from-alstead-auth-mcp-client-issue>"
      }
    }
  }
}
```

Shell-only agents can invoke single tools directly:

```sh
export WORKSHOP_MCP_URL="http://127.0.0.1:3773/mcp"
printf "WORKSHOP_MCP_TOKEN: " && IFS= read -rs WORKSHOP_MCP_TOKEN && echo && export WORKSHOP_MCP_TOKEN
alstead mcp-call alstead_project_list '{}'
```

---

## 2. Operating Playbook (How External Agents Should Work in Workshop)

When connected to Alstead Workshop over `/mcp`, follow this exact sequence:

### Step 1 — Orient First (Read-Only)

Always establish ground truth before mutating anything:

1. Call `alstead_project_list` to discover available projects and their `projectId`s.
2. Call `orchestrator_capabilities` to see configured providers, models, and local `$0` JEV/Ollama/MLX options.
3. Call `alstead_thread_list` (passing `projectId` explicitly—outside agents have no implicit calling thread) and `alstead_thread_read` to inspect active or recent work.

### Step 2 — Respect Your Permission Ceiling

Workshop filters `tools/list` to match your approved access level (`read-only` through `full-access`):

- **`read-only`:** Inspect projects, threads, worktrees, diffs, pull requests, and boards. Never attempt writes; if the user asks for edits or launches, explain that your credential is `read-only` and ask them to grant a higher tier in **Settings → Connections**.
- **`approval-required` (default for write-capable tokens):** Any thread you launch or steer runs at most in `Supervised` (`approval-required`) mode. Check `alstead_pending_request_list` when a thread pauses for approval—**surface the pending action to the user** before calling `alstead_pending_request_respond`.
- **Host GUI tools (`halo_*`):** Intentionally blocked for outside MCP clients. Never try to work around that boundary.

### Step 3 — Choose the Right Provider & Isolate Work

- Prefer **local `$0` models** (via Ollama / MLX / JEV when advertised by `orchestrator_capabilities`) for lightweight triage, summarization, or status checks.
- Use frontier coding CLIs (Claude Code, Codex, OpenCode, Cursor, Gemini, Grok, Hermes) for deep engineering changes.
- Launch new work with `alstead_thread_launch` (explicit `projectId`, concise `title`, clear goal + verification requirement, and isolated worktree when making code edits).
- Steer an existing thread with `alstead_thread_send` or stop a runaway turn with `alstead_thread_interrupt`.

### Step 4 — Wait Cleanly (No Tight Polling)

- Use `alstead_thread_wait` to follow a running thread rather than polling `alstead_thread_read` in a tight loop.
- If the thread enters a waiting/approval state, inspect `alstead_pending_request_list` + `alstead_pending_request_read` and report the exact pending command/question back to the human.

### Step 5 — Verify & Report Back Clearly

Before reporting completion to the user:

1. Read final results via `alstead_thread_read` and inspect git/worktree status via `alstead_worktree_status` or `list_thread_pull_requests`.
2. Report concisely with:
   - `projectId` / `threadId`
   - Provider/model used
   - Summary of changes, verification commands/results, and any commit SHAs or PR links
   - Any pending approval requests or blockers that need the owner's input

---

## 3. Core Tool Reference (Outside-Agent Surface)

| Category               | Key Tools                                                                                                                              | Notes                                                                           |
| :--------------------- | :------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------ |
| **Discovery**          | `alstead_project_list`, `alstead_project_read`, `orchestrator_capabilities`, `alstead_environment_read`                                | Always pass `projectId` / `threadId` explicitly.                                |
| **Reading Threads**    | `alstead_thread_list`, `alstead_thread_read`, `alstead_thread_search`, `alstead_thread_wait`                                           | Available at all access levels including `read-only`.                           |
| **Running & Steering** | `alstead_thread_launch`, `alstead_thread_send`, `alstead_thread_interrupt`, `alstead_thread_fork`, `alstead_thread_configure`          | Requires `approval-required` or higher; threads capped at your token's ceiling. |
| **Approvals & Queue**  | `alstead_pending_request_list`, `alstead_pending_request_read`, `alstead_pending_request_respond`, `alstead_queue_list`                | Surface sensitive approvals to the owner.                                       |
| **Worktrees & PRs**    | `alstead_worktree_list`, `alstead_worktree_status`, `alstead_worktree_handoff`, `list_thread_pull_requests`, `read_pull_request_guide` | Inspect git state and PRs without direct shell access.                          |
| **Boards & Co-Work**   | `board_read`, `board_file_card`, `board_assign_card`, `ask_coworker_agent`                                                             | Respects Co-Work `L0–L4` policies and outbound redaction.                       |
| **Schedules & Admin**  | `list_scheduled_tasks`, `run_scheduled_task_now`, `alstead_project_create`, `alstead_environment_preferences_update`                   | Project/environment mutations & on-demand schedule runs require `full-access`.  |

---

## 4. Revocation & Hygiene

- Revoke any agent's access immediately in **Settings → Connections** or via `alstead auth session revoke <session-id>`.
- Issue **one distinct token per agent** (`--label "Grokbot"`, `--label "Duet"`, `--label "Dot"`) so access can be audited and revoked individually.
- Never paste raw bearer tokens into prompts, git commits, or shell history; always bind via secret headers or `--token-env`.
