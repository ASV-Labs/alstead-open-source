# Updating Alstead Workshop

The desktop app installed from an Alstead download updates itself. When a new version is out, a
notice appears in the app: choose **Update**, and Workshop downloads it and asks before restarting.
If you close the notice, that version stays on the update button at the bottom of the sidebar, and
the next version announces itself again.

The app you use and the server running your agents can be on different machines. When a server is
behind your web or desktop app, a notice appears in the conversation and **Settings → Connections**.
Update the machine named in that notice.

## Update from source

On the machine the notice names, pull the new source and rebuild:

```sh
git pull
vp i
vp run build
```

Then restart whatever runs Workshop there:

- A server you started by hand: stop it and start it again with your usual options, such as
  `--host` or `--tailscale-serve`.
- The [background service](./background-service.md): it runs a packaged runtime rather than your
  checkout. Run `alstead service install` from the new build, with a release source set, to update
  it, then `alstead service restart` when you are ready.
- The desktop app: rebuild it with the commands in the
  [development runbook](../operations/development.md#desktop-artifacts) and reinstall it.

A server whose notice says to rebuild and redeploy Workshop has no remote update action. A
background service installed from an Alstead release, such as an
[always-on computer](./remote-access.md#an-always-on-computer), downloads updates from Alstead; so
does one you point at your own https release source (`T3CODE_RELEASE_BASE_URL` with `v<version>/`
archives and a `SHA256SUMS` file). Alstead's builds install only releases whose `SHA256SUMS.sig`
verifies with the key built into them; for your own signed releases set
`T3CODE_RELEASE_SIGNING_PUBLIC_KEY` to your key, and a build with no key at all trusts the
source's `SHA256SUMS` as served. These servers offer **Update server** instead. Keep the client open while it
installs and reconnects; a failed service update rolls back to the previous version.

The update button at the bottom of the sidebar updates outdated providers, and any servers or
desktop app a release source or update feed reaches, in one step. Hover it to see what it will
update. Servers that need a manual update are not included; use the notice or
**Settings → Connections** for those.

## Before you update

Server updates restart the connection and can interrupt active agents and
terminal commands. Saved threads, settings, and project files remain.

**Settings → General → Continue threads after restarts** is on by default.
It resumes supported active threads after an update, crash, or machine
restart. Changes are saved to connected computers that support this setting;
update older servers first. If a supported computer was offline or has a
different value, use **Apply to all** in Settings after it connects.
Workshop must start again on that machine;
the setting does not enable automatic startup. Terminal commands may still be
interrupted, and threads without saved provider resume state need a new message.
A thread is not resumed while it waits for your approval, answer, or secret, or
while it is archived, snoozed, or settled. After three automatic resumes in a row,
the thread waits for your next message.

Updates from the previous orchestration system preserve conversation transcripts but cannot carry
every kind of runtime history forward. Read [Threads from older Workshop versions](./thread-migration.md)
before continuing an important older thread.

## When versions don't match

A client and server must speak the same orchestration protocol. If they do not, the connection is
refused rather than running half-upgraded:

- An app newer than the server is blocked before connecting, with a notice telling you to update
  Workshop on the machine named in the notice.
- A server newer than your app refuses the connection with an update message.

Update the side the notice names, then reconnect.

## If an update fails

If a rebuild fails or a server will not start:

1. Check that you updated the server's machine, not only the device you are using.
2. Rebuild from a clean install (`vp i`, then `vp run build`) and start the server again.
3. For a background service, run `alstead service status` and read the log it prints.

## Update providers

**Settings → Providers** shows provider updates for the selected computer.
**Update all** updates every outdated provider on every connected computer
at once. Hover it to see which providers it will update. Providers that only
offer a manual update command are not included.

## Mobile updates

To update a computer from your phone, open **Settings → Computers** and
select it. **Check for updates** looks for a newer release from the computer's release source. Keep the app open while the computer updates and
reconnects. Hosts that cannot update remotely show instructions for updating on
the machine instead.

The same page lets you refresh provider status and update supported providers.
These controls require a connected computer and permission to operate it.
Provider update checks and restart continuation preferences are in
**Settings → Maintenance**. If provider update checks are disabled, enable them
there before refreshing to find newer versions.

Rebuild and reinstall the Alstead mobile app from source to update the app itself. If you have configured an
over-the-air update source of your own, the app downloads updates in the background and applies
them when you next leave it, saving drafts and queued messages first. If you keep the app open for
a long time, it may ask to install immediately; choosing **Later** leaves the update queued for the
next suitable moment.
