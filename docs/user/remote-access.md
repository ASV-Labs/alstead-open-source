# Remote access

Connect a phone, browser, or another desktop app to Alstead Workshop running on a different
machine. That machine must stay running and reachable while you work.

Remote access uses a LAN or private address, [Tailscale](#tailscale-https),
[SSH](#desktop-managed-ssh), a self-hosted Cloudflare Relay ([`infra/relay`](../../infra/relay/README.md), free forever under Apache-2.0), or optional [Alstead Online](#alstead-online--managed-remote-access) (`https://alstead.asv-labs.com`) managed remote access via `alstead connect`. A source build has no managed Alstead Connect service unless you run your own relay.

## Alstead Online & Managed Remote Access

When you pair or reach a Workshop computer through [Alstead Online](./alstead-online.md) (`https://alstead.asv-labs.com`), two strict bridges govern how data moves while keeping the **hard security boundary** intact (Alstead Online never runs local Workshop agents, never sees local files/repos/threads/provider sign-ins, and cannot stop a local Workshop process):

1. **Direct pairing & embedded workspace (`@alstead/workshop-contract` v1):**
   - For direct computers added on `/workshop`, Alstead Online stores **only the computer's name and origin address**.
   - Your browser probes `/.well-known/alstead-workshop/environment` directly, sends any one-time pairing token (`#token=...`) purely in the browser URL fragment to `<origin>/pair` (never to Alstead Online's servers), and embeds `/workshop/workspace?c=...` with `?embed=alstead` and `alstead:appearance` `window.postMessage` theme sync.
2. **Optional managed remote access (`alstead connect`):**
   - Uses short-lived **`EdDSA`** JWTs (`aud: alstead-connect-relay`) with `connect:manage` (account link management) and single-environment `connect:frame` (`eid`-pinned) scopes.
   - The relay verifies owner limits via signed `POST /api/connect/allowance` (Ed25519 + replay nonce) and **never** reads Alstead Online's PostgreSQL database.
   - Embedded tokens transfer strictly over a **`MessagePort`** (the static managed client never frames a raw tunnel root).
   - **Alpha & self-hosting honesty:** Alstead Online is invite-gated and **free while in alpha** (`Free ($0)` vs planned `Personal $25/mo` — nothing is on sale yet). You can self-host [`infra/relay`](../../infra/relay/README.md) or use LAN / SSH / Tailscale HTTPS free forever.

## Pair over a LAN or private network

Use direct pairing when the other device can reach the host's network address.

On a desktop host, open **Settings → Connections**, enable **Network access**,
then create a pairing code using an address the other device can reach. Changing
network access restarts the desktop app. You can turn it off in the same place.

For a command-line host, replace `<private-ip>` with the host's LAN or tailnet
address:

```bash
alstead serve --host <private-ip>
```

If a server is already running, generate a fresh link without restarting it:

```bash
alstead pair
```

Scan the QR code on your phone or paste the pairing URL into **Add computer**
in the receiving app. Connection settings are under **Settings → Connections**
on web and desktop and **Settings → Computers** on mobile. A loopback address
such as `127.0.0.1` reaches only the device opening the link.

Pairing authorizes that device for future connections. Use a fresh one-time link
for each new device; you do not need the original token to reconnect. Links
created in Settings can only be copied from the client that created them while
its Connections page stays open. If you leave or reload that page, create
another link to share.

### Reach one machine several ways

A machine can have more than one route: LAN, Tailscale, another VPN, a public
URL, SSH, or Alstead Connect. Tailscale shares its `100.64.0.0/10` address range with
other VPNs such as Cloudflare WARP, so an address in that range shows as VPN
unless the machine confirms it is on Tailscale. To add a route, choose **Add
route** in the machine's route list, or next to it in the Alstead Connect list.
Pairing the same machine again over another address also adds a route instead
of a second machine. A new route is placed by speed, in that order, and you can
reorder routes at any time.

While connected through Alstead Connect or a paired address, Workshop also learns the
machine's current LAN and Tailscale addresses and adds them as routes, so
pairing once through Alstead Connect is enough to use the LAN at home. When the
machine's LAN address changes, for example after it joins another Wi-Fi network,
the learned route follows it. The machine must allow network access for its LAN
address to be learned. You can reorder a learned route, but not remove it; it
goes away with the route it was learned through, or when the machine stops
reporting that address.

Workshop connects over the first route that answers. Away from home, a LAN
address that does not answer is checked briefly and skipped. It is only tried
again, after the other routes, if none of them connect. While connected over a
later route, Workshop checks the earlier ones when your network changes, when you
return to the app, and every minute, and moves back as soon as one works.

On web and desktop, select the route count under the machine's name in
**Settings → Connections** to see its routes. Drag a route to change the order,
or remove it. On mobile, open the machine under **Settings → Computers** and
choose **Edit**. Signing out of Alstead removes only that route; a machine
you can still reach another way stays saved.

Open **Permissions** next to **Routes** in web or desktop, or **Your permissions**
in the mobile route details, to see what your current connection can do on that
computer. For a remote computer, this is in its route details. Permissions
shown there apply only to the route marked **In use**; other routes are not
checked. Direct pairing and Alstead Connect have separate sessions and may grant
different permissions.

### Balance new threads across machines

Auto balance is off by default. On web and desktop, enable it in
**Settings → Connections → Load balancing** to automatically choose a machine for
new threads in projects grouped across connected computers. The section
appears once two or more machines are switched on.
Each machine starts at **Normal**. Choose **Prefer** to favor it when it has CPU and
memory available, **Less often** to reduce its share, or **Manual only** to exclude
it from automatic selection. These are preferences, not fixed traffic percentages.
Preferences are saved separately in each client.

The composer checks eligible machines when choosing a draft's computer, then keeps
that choice stable. Choose **Auto balance** again to check current resources, or choose
a specific machine to override it. Choosing a branch or worktree also keeps the draft
on that machine. Existing threads stay where they started. If resource checks are
unavailable or all eligible machines are full, choose a machine manually to continue.
Mobile keeps its manual computer selection.

### Tailscale HTTPS

Join both devices to the same tailnet. In the desktop app, enable **Tailscale
HTTPS** in **Settings → Connections**. Turn it off there to remove that route.

To start a command-line server with Tailscale HTTPS:

```bash
alstead serve --tailscale-serve
```

For an already-running server:

```bash
alstead pair --tailscale
```

The pairing code's link uses an address such as `https://machine.tailnet.ts.net/`.
The mapping created by `pair --tailscale` persists across restarts. Remove its
default-port mapping with:

```bash
tailscale serve --https=443 off
```

If that port is already in use, choose another with
`--tailscale-serve-port`. See `alstead pair --help` for other pairing options.

### Web app over HTTP or HTTPS

The server serves its own web app. For a plain HTTP LAN endpoint, open the direct pairing URL in a
browser that can open it, or pair from the desktop app. On mobile, an IP address entered without a
scheme uses HTTP, so include `https://` when your server uses HTTPS.

## Desktop-managed SSH

In the desktop app, open **Settings → Connections → Add computer**, choose
**SSH**, and enter a host or SSH alias such as `user@example.com`. Workshop starts
or reuses a server there and opens the port forward for you. Projects, provider
credentials, and agent work stay on the remote machine.

The remote host must be Linux (x64 or arm64) or an Apple Silicon Mac with
[provider setup](./install.md#providers). Workshop launches the server from an Alstead Workshop
runtime of the same version as the desktop app, under
`~/.alstead/workshop/runtime/versions/<version>` on the host. The desktop app from an Alstead
download installs that runtime on first launch, and again after each desktop update: the host
downloads it over HTTPS from Alstead and runs it only if it matches the checksum built into your
app, so it needs `curl` (or `wget`) and `sha256sum` (or `shasum`). A desktop app you built yourself
does not download one; deploy that version of Workshop to the host first, or the launch stops with
an error naming the folder it expected.
Provider CLIs must be on the `PATH` of a non-interactive login shell there;
check with:

```bash
ssh user@example.com 'sh -lc "command -v claude codex"'
```

If SSH reconnecting fails after an app update, retry the launch once. Removing
the connection stops a server that Workshop launched; a server that was already
running is left alone.

For Antigravity's Google callback on a remote host, see
[remote sign-in](./providers-antigravity.md#sign-in-from-a-remote-device).

To reach a server you run yourself without desktop-managed SSH, start `alstead serve` on the host,
forward its port (`ssh -L 3773:localhost:3773 user@example.com`), and open a fresh `alstead pair`
link with its host and port replaced by the forwarded local address.

## Browser on a remote computer

Browser tabs belong to the computer, so you and your agents see the same
tabs from any device. The desktop app shows its own computer's tabs
directly. Every other device, and the desktop app for other computers,
streams them from the host. Agents keep using them while no device is
connected, and `localhost` addresses reach servers on the host.

The first tab downloads a headless Chrome, about 120 MB, into the Workshop home. It
is the same browser [HTML renders](html-renders.md) use, so a host downloads it
only once. Some Linux hosts need [setup](#browser-host-setup) before it can
start.

Agent tabs have separate storage and share a Chromium process. Take control before
typing into an agent's tab, then release control when you want the agent to
continue. Read-only connections can watch without changing the page.

While you have control, the tab works with your device: text the page copies or
cuts goes to your clipboard, a file picker on the page opens your device's
picker, and a finished download is offered for you to save. Popups such as
sign-in windows open as their own tabs. Downloads stay on the host until the
tab closes. Audio does not play on your device.

On a phone, tap the floating preview's corner dot to show its controls, then
**Pop into separate window** to keep watching in picture-in-picture over other
apps.

### Browser host setup

macOS, Windows, and Linux desktops run the browser as is. Some Linux hosts need
one-time setup: Ubuntu 23.10 and later block the sandbox the browser runs in,
and minimal images and containers lack libraries it loads. When that happens,
the server says so at startup, and browser tabs and HTML previews show the
command to run on the host:

```sh
sudo alstead browser setup
```

The server shows the exact line for how you started it, such as
`sudo alstead browser setup`, and keeps your `PATH` when Node is installed only
for your user. Where `alstead` is not on your `PATH`, such as with only the
desktop app installed, it names the full path of the app's own `alstead` instead. It allows Chrome's sandbox with an AppArmor profile and installs
any missing libraries with apt. It is safe to run again. Without `sudo`, it
only reports what it would change.

The browser always runs in Chrome's sandbox. Where you cannot change the host,
set `T3CODE_SERVER_BROWSER_SANDBOX=0` for the computer to run without it.

## Connect an outside agent

Claude Code, Codex, ChatGPT and other agents Workshop did not start can drive
threads on a computer through its MCP server. See
[outside agents](./outside-agents.md) for setup.

## Manage or revoke access

On the host, **Settings → Connections** lets authorized administrators create
pairing codes and revoke client sessions. Revoking an unused code prevents new
pairings; revoke a device's session to remove its existing access. Command-line
management is available through `alstead auth --help`.

A session with an open connection stays listed after its access credential
expires.

To choose a token's permissions, pass `--scope` once for each scope you want:

```sh
alstead pair --scope orchestration:read --scope relay:read
```

The selected scopes replace the default permissions. The same option works with
`alstead auth pairing create` and `alstead auth session issue`; each command's
`--help` lists the available scopes. Without `--scope`, pairing tokens retain
standard client permissions and issued bearer sessions retain administrative
permissions.

To change an existing client's permissions, create a fresh pairing code with the
scopes it needs. In a browser opened directly on the computer, open that link
to replace the browser's current grant. For mobile or a saved remote computer
in web or desktop, use **Add computer** with the fresh link or code; pairing
the same computer replaces its saved grant. Reconnecting alone does not change
permissions.

Grouping checkouts does not combine their permissions. Shared project settings
require `orchestration:operate` on every member computer; actions on one
checkout use that checkout's permissions.

`source-control:write` covers direct Git and pull request changes made from the
client: pushing, switching or creating branches, cloning, and removing
worktrees. It does not restrict what a task does. Starting a task in a new
worktree still creates that branch and worktree with `orchestration:operate`,
and the agent it runs can use Git however the computer allows.

Settings changes, provider management, and computer maintenance can be granted
separately from access administration. New standard pairings include these
permissions. Existing clients can stay connected after an update, but newly separated
features may require pairing again with the permissions they need. Older clients
may show controls that the server denies. Create a fresh pairing code to change
a client's permissions.

`filesystem:read` allows browsing host files, opening workspace files, and viewing
local changes. Add `filesystem:write` to allow editing files or saving plans to
the workspace. These scopes control direct file access from the client.

To remove a computer from Alstead Connect, choose **Computers and mobile clients** in
the Alstead account menu at the bottom of the Settings sidebar and choose **Deregister** (on
mobile, open **Settings → Alstead account** and choose **Remove from account**). This
revokes its cloud access and frees its host space even when the computer is
offline or has been wiped. Removing a computer from a device's connection
settings only forgets it on that device; it stays registered to your account.

When idle tunnel cleanup is enabled, Alstead Connect removes a linked computer's
tunnel after it stays offline for several minutes. The computer stays linked
and keeps the same address. When the host starts again or wakes, Alstead Connect
creates a replacement tunnel on its own. You do not need to pair again. Cleanup
usually runs five to ten minutes after the tunnel goes down.

On a command-line host, `alstead connect unlink` disables exposure while retaining
your login; `alstead connect logout` also clears that login. Background-service
[removal](./background-service.md#manage-the-service) is separate.

Treat pairing URLs and authorization codes as passwords. Do not include them in
screenshots, logs, or bug reports.

## Use from your phone

**Use from your phone** links the computer running the desktop app to your Alstead account
through Alstead Connect, so the Alstead Workshop phone app can reach it from any network without
router forwarding, Tailscale, or SSH. Projects, provider credentials, and agent work stay on the
computer.

1. In the desktop app, sign in with Alstead.
2. Open **Settings → Connections** (or **Use from your phone** in the Alstead account menu, or
   search for it in the command palette) and turn on **Use from your phone**.
3. On your phone, get the Alstead Workshop app, sign in with the same Alstead account, and choose
   the computer. When the build includes a download link, the setting shows it as a QR code.

The setting shows **Reachable from your phone** while the computer's connection for the phone is
up, and **Connecting…** while it starts or recovers from a dropped network. If linking fails or the
connection can't come up, it shows **Problem** with the reason, such as reaching your account's
computer limit; see
[troubleshooting](#alstead-connect-troubleshooting). It does not appear in builds without Alstead
Connect.

The setting turns itself off only when the computer is removed from your account, and then says so.
If your plan doesn't include phone access, it shows **Paused** and the computer stays linked; it
reconnects on its own once your plan includes it, and doesn't keep the computer awake meanwhile.
**Problem: Check this computer's date and time** means Alstead Connect rejected the computer's
signed request. Correct the clock and it reconnects without turning the setting off and on.

The computer is reachable only while Workshop is running and the computer is awake. While Use from
your phone is on, **Keeps this Mac awake while plugged in** (on by default) stops the computer from
going to sleep on its own while it is on power. On battery it sleeps as usual. Closing a laptop's
lid still puts it to sleep unless it is in clamshell mode: plugged in with an external display
connected. For a computer you want to reach at any time, use a desktop or a laptop that stays open
and plugged in.

Turn **Use from your phone** off in the same place to stop the phone route. Signing out of Alstead
does not turn it off. To remove the computer from your account entirely, use
**Computers and mobile clients** (see [Manage or revoke access](#manage-or-revoke-access)).

### An always-on computer

A Mac mini, Linux box or VPS that stays on can run your agents while your laptop sleeps, and show
up on your phone like any other computer. With the desktop app from an Alstead download:

1. Add it in **Settings → Connections → Add computer → SSH** ([Desktop-managed SSH](#desktop-managed-ssh)).
   This installs the matching Workshop on it.
2. On that machine, run the installed Workshop's sign-in and accept the background service it
   offers, so it keeps running after you log out and after restarts:

   ```bash
   alias alstead="$HOME/.alstead/workshop/runtime/versions/<version>/t3"
   alstead connect
   ```

   Use the version shown in your desktop app's **Settings → General → About**. On a host with an
   older `~/.haven` folder, the runtime is under `~/.haven/runtime/versions/<version>` instead.

3. Keep it updated: when the desktop app updates, its next SSH connection installs the new version
   on the host. For the background service, use **Update server** in **Settings → Connections**, or
   run `alstead update <version>` on the machine. See [Updating Workshop](./updating.md).

On a Mac, keep it logged in and awake ([platform support](./background-service.md#platform-support)).

### Command-line hosts

A server you run with `alstead serve` has no desktop switch. Run:

```bash
alstead connect
```

Follow the sign-in instructions. Setup offers a
[background service](./background-service.md); if you decline it, start the
server with `alstead serve`. Saving your sign-in alone does not make the machine
reachable.

On the phone, sign in under **Settings → Alstead account**; your computers appear in
**Settings → Computers** as **Online**, **Asleep** (with when it was last seen) or **Offline**. An
asleep computer reconnects on its own when it wakes, with nothing to pair again; a computer
shows **Offline** when it has not been reached for a week.

Over SSH, the CLI prints a browser link and a short code. Open the
link on any device, confirm the code matches, and approve. The CLI continues on
its own, so you do not need to forward an OAuth callback port.

Alstead Connect renews access credentials when needed without disconnecting a healthy
connection. Pull request diffs and provider settings keep working after the
previous credential expires. A failed renewal affects that request; it does not
disconnect an otherwise healthy conversation.

To run Alstead Connect on a build of your own, you need a relay and sign-in service that you
deploy yourself ([setup](../operations/connect-setup.md)).

## Alstead Connect troubleshooting

Run `alstead connect status` on the host to inspect saved authorization and link
configuration. It is not a live reachability check. If the computer appears
offline, run `alstead service status` and read the displayed log. If it disappears
when SSH closes, see [background-service troubleshooting](./background-service.md#troubleshooting).

| Error                                                     | Recovery                                                                                                                                                   |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment_link_limit_exceeded` or managed tunnel limit | Deregister an unused computer, then restart Workshop on the host.                                                                                          |
| `auth_invalid` or `invalid_bearer`                        | Run `alstead connect login`. If credentials were revoked, run `alstead connect logout`, then `alstead connect` again. Restart the server after signing in. |
| Expired or invalid link proof                             | Check the host's date and time, update Workshop, then restart it.                                                                                          |
| HTTP 403 without a recognized error                       | Check relay access, proxies, and firewall rules. Keep any Cloudflare Ray ID for a bug report.                                                              |
| HTTP 408, 429, or 5xx                                     | Check network and relay availability. Startup retries temporary failures for up to ten minutes.                                                            |

After fixing a permanent rejection, restart the host's server. On Linux, use
`systemctl --user restart haven.service` for the background service. For a
foreground server, stop it and run `alstead serve` again with your usual options.
Include the diagnostic message and trace ID when reporting a persistent failure.

For a connection that still fails after linking, check the date and time on both
devices. For server version warnings, follow [Updating Workshop](./updating.md).

## Using the Desktop App as a Remote Only

If a computer should only drive work running elsewhere, stop running agents on it. In the
desktop app, open **Settings → Connections** and switch off **Run agents on this
computer**. Workshop restarts without a local server: no local agents or terminals run, WSL
backends stay off, and other devices can no longer connect to this computer. Your projects,
history, and saved connections are kept, and you keep working through pairing, Alstead Connect, or SSH.

Switch **Run agents on this computer** back on in the same place to restart with your previous local
settings.
