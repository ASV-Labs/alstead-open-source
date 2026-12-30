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

## Get the MCP URL (or open the guided connector)

In **Settings → Connections**:

- On **This computer**, click **Connect agent…** next to **External agents (MCP)** to open the guided setup modal with presets for **Grokbot**, **Duet**, **Dot**, **Claude Code**, **Codex**, **ChatGPT**, and **Generic / Stdio**, plus a one-click scoped bearer token generator (defaulting to **Read only**) and copyable `SKILL.md` path.
- On any saved computer, open its `…` menu and choose **Connect external agent…** or **Copy MCP URL**.

The MCP URL is the computer's address followed by `/mcp`, for example:

```text
https://<environment-address>/mcp
```

The copied URL uses the route this device is connected over, so an agent on the
same device can reach it.

- **An agent on your own computers** can use any address that computer reaches
  the computer at: a LAN or Tailscale address, managed remote access, or `localhost` on
  the host. See [remote access](./remote-access.md).
- **A hosted agent**, such as Grokbot, Duet, Dot, or ChatGPT running in the cloud, must reach
  the computer from the internet. Use Alstead Connect managed remote access, Tailscale Funnel, or a Cloudflare Tunnel. A Tailscale tailnet address only works from your own tailnet.
- **OAuth behind a custom HTTPS tunnel:** if you expose Workshop through your own reverse proxy, Tailscale Funnel, or Cloudflare Tunnel and want OAuth 2.1 discovery (`/.well-known/oauth-protected-resource/mcp`) to advertise that public HTTPS origin instead of `http://localhost`, set `ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS="https://<your-tunnel-host>"` on the Workshop host.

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

## ChatGPT

Add the computer as a custom MCP app in ChatGPT's apps settings:

1. Create a new app or plugin with a custom MCP server.
2. Set the server URL to `https://<environment-address>/mcp`, using the managed remote access address.
3. Choose **OAuth** for authentication. ChatGPT discovers the rest; you do not
   need a client ID or secret.
4. Create the app, then approve the sign-in page that opens.

## Grokbot

Connect from `grok.com/bot` or the **Grok Bot** desktop app:

1. Open **Settings → MCP Servers → Add Server**.
2. Set the URL to `https://<environment-address>/mcp` (use a public HTTPS route such as Alstead Connect, Tailscale Funnel, or Cloudflare Tunnel for cloud Grokbot).
3. Choose **OAuth** (auto-discovered via PKCE + Dynamic Client Registration) or **Header** auth with `Authorization: Bearer <token>` minted from **Settings → Connections → Connect agent…** or `alstead auth mcp-client issue`.

For `config.toml`-based Grokbot setups:

```toml
[mcp_servers.alstead_workshop]
url = "https://<environment-address>/mcp"
enabled = true

[mcp_servers.alstead_workshop.headers]
Authorization = "Bearer ${env:WORKSHOP_MCP_TOKEN}"
```

## Duet

Connect from **Duet**:

1. Open **Customize → Connectors → Add → Add Custom Connector**.
2. Paste your Workshop HTTPS URL (`https://<environment-address>/mcp`).
3. Sign in via **OAuth** or provide `Authorization: Bearer <WORKSHOP_MCP_TOKEN>`.

## Dot

Connect from **Dot**:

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
read -rs -p "WORKSHOP_MCP_TOKEN: " WORKSHOP_MCP_TOKEN && echo && export WORKSHOP_MCP_TOKEN
alstead mcp-call alstead_project_list '{}'
```

## Portable Agent Skill (`SKILL.md`)

This repository ships a portable agent skill at `skills/alstead-workshop/SKILL.md`. Drop it into any agent's skill directory (Grokbot, Duet, Dot, Claude Code, Codex, Cursor, or Antigravity) to teach the agent how to orient itself in Workshop, respect access ceilings, inspect diffs before steering threads, and keep tokens safe.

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

Approved agents appear under **Settings → Connections** like other clients, and
in `alstead auth session list` with the subject `mcp-client`. Revoke one there, or
with `alstead auth session revoke <session-id>`, to cut off its access
immediately. A sign-in lasts 30 days; after that the agent asks you to approve
it again. An issued token lasts 30 days unless you set `--ttl`; issue a new one
when it expires.
