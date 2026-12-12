# Running Alstead Workshop in the background

On Linux and macOS, Workshop can run as a service for your user so you do not need
to keep a terminal open.

## Manage the service

Run these commands on the machine that will host it. The service runs a packaged Workshop runtime,
not a source checkout, so `alstead service install` needs a release source. A Workshop installed by
the Alstead desktop app over SSH already has one (see
[An always-on computer](./remote-access.md#an-always-on-computer)). A build of your own has none
unless you set `T3CODE_RELEASE_BASE_URL` to an https source that holds `v<version>/` archives and a
`SHA256SUMS` file (signed, when the build carries a release key), as described in
[updating](./updating.md); without one, install fails and you
can run `alstead serve` under your own supervisor instead.

| Task                            | Command                     |
| ------------------------------- | --------------------------- |
| Install and start               | `alstead service install`   |
| Inspect status and log location | `alstead service status`    |
| Restart                         | `alstead service restart`   |
| Stop and remove from startup    | `alstead service uninstall` |

Uninstalling the service leaves your projects, threads, and settings intact.
Running `alstead service install` again repairs a service that `alstead service status`
reports as broken.

To move to a newer version, run `alstead update <version>`, or build it and run
`alstead service install` again from that build with the release source set. Restarting interrupts running agent turns, terminals,
and remote clients, so `alstead service restart` is a separate step you take when ready. A
server you started by hand is left running; stop and start it again to pick up the
new build. See [Updating Workshop](./updating.md).

`alstead uninstall` removes the background service, the `alstead` launcher, and any
downloaded versions after showing you the list and asking once. Your projects,
threads, and settings under `~/.alstead/workshop/userdata` are kept. Pass `--yes` from a
script.

## Platform support

Linux needs systemd user services. Setup enables lingering so Workshop starts at
boot and keeps running after logout. If this needs administrator permission,
setup prints a recovery command before changing the service.

macOS starts the service when you log in and stops it when you log out. Keep the
Mac logged in and awake for unattended remote access. Installing over SSH while
nobody is logged in at the Mac's screen can fail at the final start step; the
service is still installed and will start at the next login.

Windows background services are not supported.

Managed remote access can offer service installation during setup, but the two are managed
separately. Signing out of Alstead does not stop or uninstall the service.

## Troubleshooting

Start with `alstead service status` on the host. It prints the log path and, on Linux,
checks whether the installed service is running, enabled, and allowed to survive
logout.

If it stops when your SSH session closes, check for `linger-disabled`. An
administrator can enable lingering with:

```sh
sudo loginctl enable-linger "$(id -un)"
```

Over SSH, allow sudo to prompt:

```sh
ssh -t your-server 'sudo loginctl enable-linger "$(id -un)"'
```

Then retry service setup as your normal user. Run only the `loginctl` command
with sudo; running Workshop as root creates a separate installation and Connect
identity. Without administrator access, run `alstead serve` in a terminal and keep
that session open.

| Status problem                          | Next step                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `linger-unavailable`                    | Run `loginctl show-user "$(id -un)" --property=Linger` and check that systemd-logind is available.                             |
| `user-manager-unavailable`              | Run `systemctl --user status` in a login session for the service user; check your distribution's systemd user-session support. |
| `service-disabled` or `service-stopped` | Read the log and `systemctl --user status haven.service`, then use the repair command printed by Workshop.                     |
| `restart-pending`                       | A newer version is installed but the service still runs the previous one. Run `alstead service restart`.                       |

On macOS, check **System Settings → General → Login Items** if the service no
longer starts at login. If agent work cannot access Desktop, Documents, or
Downloads, it may need Full Disk Access for the executable listed in
`ProgramArguments` in
`~/Library/LaunchAgents/com.asaltyvet.haven.service.plist`.

For failures after signing in with Alstead, see
[connection troubleshooting](./remote-access.md#alstead-connect-troubleshooting).
