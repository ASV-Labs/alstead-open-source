# Running Alstead Workshop on a VPS

Alstead Workshop's always-on environment runs on a Linux VPS, built from source and reachable only inside the tailnet. This page is the setup and upkeep procedure.

`alstead service install` is not used here: it installs a downloaded release runtime, and self-hosted source builds publish none. The server runs from the checkout under a plain systemd user unit instead.

## Layout

| What             | Where                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Account          | `alstead`, a normal user with no sudo. Agents on this box run as it, so their reach is one account.                      |
| Source and build | `~alstead/src/alstead-workshop`, cloned with a read-only GitHub deploy key (`~alstead/.ssh/alstead_deploy`).             |
| Toolchain        | Vite+ (`vp`) in `~alstead/.local/share/vite-plus`, managed Node from `engines.node`.                                     |
| Workshop home    | `~alstead/.alstead/workshop` (`ALSTEAD_WORKSHOP_HOME`).                                                                  |
| CLI              | `~alstead/.local/bin/alstead`, a wrapper that runs `apps/server/dist/bin.mjs`.                                           |
| Service          | `~alstead/.config/systemd/user/alstead.service`, bound to `127.0.0.1:3773`. Lingering is on, so it runs without a login. |
| Backups          | `~alstead/backups/statev2-<date>.sqlite`, daily, seven kept.                                                             |
| Network          | `tailscale serve --https=7443 http://127.0.0.1:3773`, tailnet only. Nothing listens publicly.                            |
| Android download | `~alstead/downloads/alstead.apk`, if present, is served at `/alstead.apk` after every redeploy.                          |

## First-time setup

As root:

```bash
useradd --create-home --shell /bin/bash alstead
loginctl enable-linger alstead
```

As `alstead`:

1. Create a deploy key (`ssh-keygen -t ed25519 -f ~/.ssh/alstead_deploy`), add the public half to the repository as a read-only deploy key, and point `github.com` at it in `~/.ssh/config`.
2. Install Vite+ (`curl -fsSL https://vite.plus | bash`), then run `vp env on` so `node` resolves to the repository's Node version.
3. `git clone git@github.com:ASV-Labs/alstead-open-source.git ~/src/alstead-workshop`.
4. Build the web client and server and restart the service once the units below exist.

The CLI wrapper, `~/.local/bin/alstead`:

```sh
#!/bin/sh
export ALSTEAD_WORKSHOP_HOME="${ALSTEAD_WORKSHOP_HOME:-$HOME/.alstead/workshop}"
exec "$HOME/.local/share/vite-plus/bin/node" "$HOME/src/alstead-workshop/apps/server/dist/bin.mjs" "$@"
```

The service, `~/.config/systemd/user/alstead.service`:

```ini
[Unit]
Description=Alstead Workshop server (source build in ~/src/alstead-workshop)
After=network-online.target

[Service]
Environment=ALSTEAD_WORKSHOP_HOME=%h/.alstead/workshop
Environment=PATH=%h/.local/bin:%h/.local/share/vite-plus/bin:/usr/local/bin:/usr/bin:/bin
WorkingDirectory=%h
ExecStart=%h/.local/share/vite-plus/bin/node %h/src/alstead-workshop/apps/server/dist/bin.mjs serve --host 127.0.0.1 --port 3773 --no-browser
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=90

[Install]
WantedBy=default.target
```

Then `systemctl --user enable --now alstead.service`. As root, publish it on the tailnet with `tailscale serve --bg --https=7443 http://127.0.0.1:3773`. Use a port of its own: other services on the host already own 443 and 8443. Don't give `alstead` Tailscale operator rights, because that would let agents rewrite the host's other Serve entries.

## Backups

`~/.config/systemd/user/alstead-backup.service` and `alstead-backup.timer` take a daily SQLite online backup of `statev2.sqlite` and keep seven:

```ini
# alstead-backup.service
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'mkdir -p %h/backups && sqlite3 %h/.alstead/workshop/userdata/statev2.sqlite ".backup %h/backups/statev2-$(date +%%F).sqlite" && ls -1t %h/backups/statev2-*.sqlite | tail -n +8 | xargs -r rm --'

# alstead-backup.timer
[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
```

Enable it with `systemctl --user enable --now alstead-backup.timer`. To restore, stop the service, copy a backup over `~/.alstead/workshop/userdata/statev2.sqlite`, remove the `-wal` and `-shm` files beside it, and start the service.

## Access

- **People.** As `alstead`, run `alstead pair --label "<device>"` and open the printed link on the new device, or scan its QR code. Desktop and mobile add the server as a remote environment from the same link. Revoke devices under Settings → Connections.
- **Agents.** Every agent on the tailnet uses `https://<host>:7443/mcp` and gets its own `mcp-client` session, revocable with `alstead auth session revoke <id>` and accepted only on `/mcp` (see [environment auth](../internals/environment-auth.md#mcp-clients-are-a-separate-audience)). An interactive Claude Code or Codex signs in through OAuth (`claude mcp login alstead --no-browser`, `codex mcp login alstead --no-browser` on a headless box); approve the page with a one-time code from `alstead auth pairing create --label "<agent>"`, because devices paired with standard scopes lack `access:write` and get no one-click approval. A bot that runs unattended gets a token instead: `alstead auth mcp-client issue --label "<agent>" --access <mode> --ttl 365d --token-only`, sent as `Authorization: Bearer`. The setup lines per client are in [outside agents](../user/outside-agents.md). Avoid `alstead auth session issue` for agents: by default it mints administrative scopes.
- **Providers.** Each provider CLI (Codex, Claude Code, and so on) must be installed and signed in as `alstead` on this host, because agents run here.

## Upkeep

- **Deploy:** push to `main`, then pull, rebuild, and run `systemctl --user restart alstead.service` as `alstead`.
- **Logs:** `journalctl --user -u alstead.service -f`, as `alstead`.
- **Disk:** the host is shared and close to full. Check `df -h /` before a deploy, and prune `~/.local/share/pnpm` with `pnpm store prune` when it grows.
