# Outside agents

Outside agents interact with Alstead in two distinct, complementary ways:

1. **Drive a local Workshop computer (`/mcp`):** External agents (Claude Code, Codex, ChatGPT, bots) connect to your computer's own MCP server to read projects/threads and start or steer local runs.
2. **Share Memory with Alstead Online (`/api/plane/mcp`):** Your local coding agents connect inbound over Streamable HTTP to **Alstead Online** (`https://alstead.asv-labs.com/api/plane/mcp`) using a scoped `Bearer alst_...` key (`health` + `memory`) so they share durable workspace memory without touching your local files or gaining email/billing powers. See [Alstead Online](./alstead-online.md).

---

## Option A: Shared Memory via Alstead Online (`/api/plane/mcp`)

If you opt into [Alstead Online](./alstead-online.md), local coding CLIs on your machine can read and write workspace Memory (`About you`, `Company`, `Voice`, `People`, `Docs`) through Bridge 3:

- **Endpoint:** `https://alstead.asv-labs.com/api/plane/mcp` (Streamable HTTP)
- **Auth header:** `Authorization: Bearer alst_...`
- **Scopes:** `health` and `memory` only — the key cannot send email, spend money, or run unticked tools, and can be paused, rotated, or revoked anytime on `/agents`.
- **Hard security boundary:** Alstead Online never runs your local Workshop agents, never sees your local files, repos, threads, or provider sign-ins, and cannot stop a local Workshop process.

In Alstead Online's **Workshop** (`/workshop`, Step 3) and **Agents** (`/agents`) pages, use the **5-client selector** (**Any MCP client**, **Claude Code**, **Codex**, **Cursor**, **Gemini CLI**, **OpenCode**) to copy the exact ready-to-run snippet for your client with your `alst_` key filled in.

---

## Option B: Drive a local Workshop computer (`/mcp`)

Agents that Alstead Workshop did not start can work with a computer through its local MCP
server. They can read projects and threads, start and message threads, and
check which providers and models are available. This covers Claude Code or
Codex in your own terminal, ChatGPT, and bots that support MCP. Each agent signs
in once, and you choose what it may do.

## External agent systems hub (**Settings → Connections**)

In **Settings → Connections**, open the **External agent systems** section right under your computer to set up and manage outside agents in one place:

- **Workshop MCP URL & Public HTTPS origin:** Copy the active `/mcp` URL with one click. For cloud-hosted agents (**Grokbot**, **Duet**, **Dot**, **ChatGPT**), enter your tunnel's **Public HTTPS origin** (for example, `https://workshop.yourdomain.com`) and click **Save**. Workshop immediately advertises that origin for RFC 9728 / RFC 8414 OAuth 2.1 discovery with **no environment variables and no restart** (`ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS` continues to work for headless or container deployments).
- **Test reachability:** Click **Test reachability** to probe `/.well-known/oauth-protected-resource/mcp` on your public HTTPS origin from Workshop.
  - **Ready:** confirms cloud agents can discover OAuth metadata.
  - **Blocked by proxy (`302` / SSO / Cloudflare Access):** if a reverse proxy or Cloudflare Access intercepts MCP discovery with a login redirect or block page, add a Bypass/exempt rule for `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, and `/oauth/mcp/*` (Cloudflare Access's `/.well-known/*` wildcard only matches a single path segment, so list both `.well-known` endpoints explicitly while keeping `/`, `/api/*`, and `/connect-agent` behind your normal login policy).
- **Connect agent…:** Opens the guided connector pre-filled with your active MCP URL, with presets for **Grokbot**, **Duet**, **Dot**, **Claude Code**, **Codex**, **ChatGPT**, and **Generic / Stdio**, a one-click scoped bearer token generator (defaulting to **Read only**), and **Copy `SKILL.md`** / **Download `SKILL.md`** buttons.
- **Connected external agents:** Lists active outside agents (`Grokbot`, `Dot`, `Duet`, etc.) with their granted access badge (`Read only`, `Read + Run`, or `Full access`), last active time, expiry, and one-click **Revoke**.
- On any other saved computer, open its `…` menu and choose **Connect external agent…** or **Copy MCP URL**.

The MCP URL is the computer's address followed by `/mcp`, for example:

```text
https://<environment-address>/mcp
```

- **An agent on your own computers** can use any address that computer reaches
  the computer at: a LAN or Tailscale address, managed remote access, or `localhost` on
  the host. See [remote access](./remote-access.md).
- **A hosted agent**, such as Grokbot, Duet, Dot, or ChatGPT running in the cloud, must reach
  the computer from the internet. Use Alstead Connect managed remote access, Tailscale Funnel, or a Cloudflare Tunnel, then save the **Public HTTPS origin** under **External agent systems** and run **Test reachability**. A Tailscale tailnet address only works from your own tailnet.

## Approve a sign-in

The first time an agent connects, it opens a sign-in page on the computer.
The page names the agent and where its access goes:

- For an agent on your computer, approval returns to a `localhost` address on
  the computer that opened the page.
- For a hosted agent, approval goes to that service, such as `chatgpt.com`.
  Anyone who runs that service gets the access.

Only approve a sign-in you just started. To approve, enter a pairing code from
**Settings → Connections** or from `alstead auth pairing create` on the host. A
browser already signed in to the computer as an administrator can approve
without a code.

Then choose what the agent may do:

- **Read only** is the default. The agent can read projects and threads and see
  the available providers and models. It cannot change anything.
- **Supervised** through **Full access** also let it start, message and stop
  threads in every project. A thread it starts or steers cannot run with more
  permissions than the mode you chose.

The agent only sees the tools its access allows, and when it connects Workshop
tells it what Workshop is and what it may do there.

## Claude Code

```sh
claude mcp add --transport http alstead-workshop https://<environment-address>/mcp
claude mcp login alstead-workshop
```

`claude mcp login` opens the sign-in page in your browser. On a machine
without a browser, add `--no-browser`, open the printed URL elsewhere, and
paste the final URL back when asked. That final URL points at `localhost`, so
it does not load on the other device; copy it from the address bar anyway, and
paste it within five minutes. `claude mcp list` shows `alstead-workshop` as connected once you
approve.

## Codex

```sh
codex mcp add alstead-workshop --url https://<environment-address>/mcp
codex mcp login alstead-workshop
```

`codex mcp login --no-browser` prints the sign-in URL instead of opening it,
then asks for the final URL the same way. `codex mcp list` shows `alstead-workshop` with
OAuth once you approve.

## What's automatic vs. one-time per external app

Workshop ships with its Streamable HTTP `/mcp` server, OAuth 2.1 PKCE + Dynamic Client Registration (DCR), scoped token minting, and **External agent systems** settings hub built in:

- **Automatic (no Cloudflare/DNS setup required):**
  - **Local agents on the same computer** (`Claude Code`, `Codex`, `Cursor`, `alstead mcp-bridge`) talk directly to `http://127.0.0.1:3773/mcp` with no tunnel.
  - **Alstead Connect** (managed remote access) or **Tailscale Funnel** provides a public HTTPS `/mcp` origin without manually configuring Cloudflare DNS, tunnels, or Cloudflare Access rules.
  - Self-hosted reverse proxies or **Cloudflare Access** only require bypassing `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, and `/oauth/mcp/*` (leaving `/`, `/api/*`, and `/connect-agent` behind your normal login policy).
- **One-time step per external platform:** Because each third-party AI vendor (OpenAI, Anthropic, xAI, etc.) controls its own app and every Workshop computer stays zero-trust and owner-approved, each user pastes their Workshop `/mcp` URL into the external app once and approves access on `/connect-agent` (or pastes a scoped bearer token).

## ChatGPT

- **ChatGPT Web & Phone (Android / iOS — syncs across Web and mobile):**
  1. Open **`chatgpt.com/plugins` → Add → Add custom MCP server**.
  2. Set **Name** (`Alstead Workshop`), **MCP Server URL** (`https://<environment-address>/mcp`), and **Authentication** to **OAuth** (ChatGPT discovers endpoints automatically; no client ID or secret needed).
  3. Confirm the trust notice, click **Create as a plugin**, and approve the `/connect-agent` page that opens in your browser.
  4. Once connected, **Alstead Workshop** syncs automatically to `chatgpt.com` and the ChatGPT mobile app (Android/iOS).
- **ChatGPT Desktop (Mac / Windows — local to that computer only):**
  1. Open **Settings → Manage extensions → MCPs → Add server**.
  2. Change **Type** from `STDIO` to **Streamable HTTP**.
  3. Set **Name** (for example, `alstead_workshop`) and **URL** to `https://<environment-address>/mcp`, leaving **OAuth client registration** set to **Automatic**.
  4. Click **Save**, then click **Authenticate** and approve `/connect-agent` in your browser.
  5. _Note:_ ChatGPT Desktop's `Manage extensions → MCPs` list stays local to that desktop app and does **not** sync to Android or iOS — use `chatgpt.com/plugins` above if you want mobile access.

## Grokbot

Connect from `grok.com/bot`:

1. Open **Settings → Connect Apps → Add a custom connector → Add MCP Server**.
2. Enter **Name** (for example, `alstead-workshop`) and set **Server URL** to `https://<environment-address>/mcp` (use a public HTTPS route such as Alstead Connect, Tailscale Funnel, or Cloudflare Tunnel for cloud Grokbot).
3. Add header `Authorization` = `Bearer <token>` using a scoped token minted from **Settings → Connections → Connect agent…** or `alstead auth mcp-client issue`.
4. Optional: download `alstead-workshop-SKILL.md` from **Connect agent…** and upload it under **Settings → Skills → New Skill → Upload skill file**.

For `config.toml`-based Grokbot setups:

```toml
[mcp_servers.alstead_workshop]
url = "https://<environment-address>/mcp"
enabled = true

[mcp_servers.alstead_workshop.headers]
Authorization = "Bearer ${env:WORKSHOP_MCP_TOKEN}"
```

## Claude & Claude Duet

Add Workshop once in **Claude** (`Claude` desktop app or `claude.ai`) and it syncs automatically into **Claude Duet**:

1. Open **Claude → Plugins → Add → Add custom connector**.
2. Paste your Workshop HTTPS URL (`https://<environment-address>/mcp`) and click **Continue**. Claude automatically detects **Alstead Workshop** and **OAuth Detected** (**Automatic registration (DCR)**).
3. Click **Add** and approve the `/connect-agent` page in your browser.
4. Open **Claude Duet → Settings → Connections → Your plugins → Connectors** (close and reopen Connections if it was already open) to confirm **Alstead Workshop** is connected and adjust per-tool approval settings.

## Dot

Connect from **Dot** (`getdot.ai`):

1. Open **Settings → Connections → Add MCP Server**.
2. Set **Name** to `Alstead Workshop`, **Slug** to `alstead-workshop`, and **URL** to `https://<environment-address>/mcp`.
3. Add header `Authorization: Bearer <WORKSHOP_MCP_TOKEN>` and save.

## Stdio-only and shell-only agents (`alstead mcp-bridge` & `alstead mcp-call`)

If an external agent only speaks **stdio MCP** (such as Cursor, Claude Desktop, or custom local MCP hosts), use `alstead mcp-bridge`. Pass the token via an environment variable (`--token-env`) so credentials never appear on the command line:

```json
{
  "mcpServers": {
    "alstead-workshop": {
      "command": "alstead",
      "args": [
        "mcp-bridge",
        "--url",
        "https://<environment-address>/mcp",
        "--token-env",
        "WORKSHOP_MCP_TOKEN"
      ],
      "env": {
        "WORKSHOP_MCP_TOKEN": "<WORKSHOP_MCP_TOKEN>"
      }
    }
  }
}
```

For shell-only agents or scripts that invoke a single tool without maintaining a persistent MCP session:

```sh
export WORKSHOP_MCP_URL="https://<environment-address>/mcp"
printf "WORKSHOP_MCP_TOKEN: " && IFS= read -rs WORKSHOP_MCP_TOKEN && echo && export WORKSHOP_MCP_TOKEN
alstead mcp-call alstead_project_list '{}'
```

## Portable Agent Skill (`SKILL.md`)

Open **Settings → Connections → External agent systems → Connect agent…** to **Copy `SKILL.md`** directly to your clipboard (ready to paste into Grokbot instructions, Dot, or Duet) or **Download `SKILL.md`** (`alstead-workshop-SKILL.md`) to drop into any agent's skill directory (Claude Code, Codex, Cursor, or Antigravity). The source file also lives in this repository at `skills/alstead-workshop/SKILL.md`. It teaches external agents how to orient themselves in Workshop, respect access ceilings, inspect diffs before steering threads, and keep tokens safe.

## Other agents and bots

Any agent that supports remote MCP servers over HTTP with OAuth can connect. Give
it the MCP URL and choose OAuth, and the agent finds the sign-in settings itself.

## Agents that run unattended

A bot on another machine, or one whose MCP client only takes a fixed header,
can use a token instead of signing in. On the computer's host, issue one
token per agent:

```sh
alstead auth mcp-client issue --label "<agent>" --access auto --ttl 365d --token-only
```

`--access` takes `read-only` (the default), `approval-required`,
`auto-accept-edits`, `auto` or `full-access`, the same choices as the sign-in
page. Give the printed token to that agent only, and set it up with one of:

```sh
# Claude Code
claude mcp add --transport http --scope user alstead-workshop https://<environment-address>/mcp \
  --header "Authorization: Bearer <token>"

# Codex: reads the token from WORKSHOP_MCP_TOKEN in the agent's environment
codex mcp add alstead-workshop --url https://<environment-address>/mcp --bearer-token-env-var WORKSHOP_MCP_TOKEN
```

Any other MCP client needs the URL, the streamable HTTP transport, and the
header `Authorization: Bearer <token>`. The token works only on `/mcp`, never
for the rest of the computer.

## Remove an agent

Connected agents (`Grokbot`, `Dot`, `Duet`, etc.) appear directly under **Settings → Connections → External agent systems → Connected external agents** (as well as under **Authorized clients** and in `alstead auth session list` with subject `mcp-client`). Click **Revoke** there, or run `alstead auth session revoke <session-id>`, to cut off access immediately. A sign-in lasts 30 days; after that the agent asks you to approve it again. An issued token lasts 30 days unless you set `--ttl` (or choose a lifetime in **Connect agent…**); issue a new one when it expires.
