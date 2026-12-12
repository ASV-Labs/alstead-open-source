# Outside agents

Agents that Alstead Workshop did not start can work with a computer through its MCP
server. They can read projects and threads, start and message threads, and
check which providers and models are available. This covers Claude Code or
Codex in your own terminal, ChatGPT, and bots that support MCP. Each agent signs
in once, and you choose what it may do.

## Get the MCP URL

In **Settings → Connections**, open a saved computer's menu and choose
**Copy MCP URL**. The URL is the computer's address followed by `/mcp`, for
example:

```text
https://<environment-address>/mcp
```

The copied URL uses the route this device is connected over, so an agent on the
same device can reach it.

- **An agent on your own computers** can use any address that computer reaches
  the computer at: a LAN or Tailscale address, managed remote access, or `localhost` on
  the host. See [remote access](./remote-access.md).
- **A hosted agent**, such as ChatGPT or a bot running in the cloud, must reach
  the computer from the internet. Use the managed remote access address. A Tailscale
  address only works from your own tailnet.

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
