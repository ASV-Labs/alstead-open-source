# Install Alstead Workshop

Workshop runs local models and frontier agents on your computer and lets you control them from its
desktop, web, or mobile app. Set up the machine where the agents will work first.

**Prebuilt installers:** Signed and notarized macOS desktop builds (`.dmg` for Apple Silicon `arm64` and Intel `x64`) are published through the Alstead release feed with in-app self-updates, and server runtime archives are published for macOS (`darwin-arm64`) and Linux (`linux-x64`, `linux-arm64`). Windows, Linux desktop, and custom setups can be built and run directly from source using the steps below.

## Requirements

You need Node.js 24, Git, and the `vp` command-line tool
([Vite+](https://viteplus.dev/guide/)). You also need an installed, authenticated provider
before starting a thread. You can launch Workshop and configure providers afterwards.

## Build and run the server

```bash
git clone <your Workshop repository URL> workshop
cd workshop
vp i
vp run build
node apps/server/dist/bin.mjs
```

This starts the server and opens the web app. The examples below write `alstead` for the
server command. Make that work by aliasing it to the built entry point, for example
`alias alstead="node $PWD/apps/server/dist/bin.mjs"`.

| Task                                                  | Command                                                        |
| ----------------------------------------------------- | -------------------------------------------------------------- |
| Start the server and open the web app                 | `alstead`                                                      |
| Start the server without a browser                    | `alstead serve`                                                |
| Keep it running in the background (macOS, Linux)      | `alstead service install` ([details](./background-service.md)) |
| Remove the service, launcher, and downloaded runtimes | `alstead uninstall`                                            |

Run `alstead help` or `alstead --help` for the full reference. To start in a new working
directory, use an explicit path such as `alstead ./my-project`. A bare directory name
is accepted only if it already exists.

If `alstead` or `alstead start` reports an already running server, connect to that server
instead. Stop it before starting a replacement, or use a different `--base-dir`
for an independent server.

Workshop keeps its data (threads, settings, and the `userdata` database) in `~/.alstead/workshop`.
If a `~/.haven` folder exists from an earlier version, it keeps using that folder instead and
never moves it. To choose another folder, pass `--base-dir <path>` or set `ALSTEAD_WORKSHOP_HOME`.

To update, pull the new source and rebuild. See [updating](./updating.md).

### Bring your T3 Code data

If you used T3 Code before, copy its conversations and settings into a fresh Workshop home once:

```bash
alstead import-t3-state
```

It reads `~/.t3` (pass `--from <dir>` for another location) and writes `~/.alstead/workshop`. It refuses to
run when Workshop already has data, never changes T3 Code's files, and does not copy signing keys or
the environment ID, so pair your devices with Workshop again afterwards.

## Desktop app

Build the desktop app from the same checkout. See the
[development runbook](../operations/development.md#desktop-artifacts) for the `vp run dist:desktop:*`
commands and each platform's prerequisites. Local builds are unsigned.

### The `alstead` command

The desktop app includes the `alstead` command-line tool. To run it from any
terminal, open **Settings → General → About** and choose **Install** next to
**alstead command**. On macOS and Linux it adds an `alstead` link to a folder on your
`PATH`; on Windows it adds the app's command folder to your `PATH`. Open a new
terminal afterwards. **Remove** takes it off again.

### Windows Subsystem for Linux

Workshop runs natively on Windows 11 (including NTFS Git worktrees, ConPTY terminals, and DPAPI keyring storage) and also supports **WSL2 Dual-Mode**. Choose a WSL distro (such as `Ubuntu-24.04`) in **Settings → Connections** to run agents and projects inside WSL alongside Windows projects, or toggle **WSL only** to use the WSL backend exclusively. Install the provider CLIs inside that distro; Workshop installs its own server runtime there automatically, and the first launch after an app update can take longer. On non-macOS hosts, macOS-only HALO desktop control and Kokoro-82M neural TTS stay disabled with explicit platform notices.

### Open a project from a terminal

With the desktop app already running on the same machine:

```bash
alstead app
```

This opens a new thread for the current directory, adding the project if needed.
Pass a path, such as `alstead app ../my-project`, to open another directory. It requires
the desktop app, so a standalone server or an SSH session is not enough. If the
command cannot reach the app, start or update the desktop app and try again.

## Mobile app

The Alstead mobile app is built from source with Xcode or Android Studio; see
[`apps/mobile/README.md`](../../apps/mobile/README.md). The phone connects to a server on
another machine. Follow [remote access](./remote-access.md) to pair it with a pairing URL.

If the app crashes during launch, open Settings → Diagnostics on the next launch
that succeeds. It lists startup crashes from the last 7 days with the error and
component stack that platform crash reports leave out. Copy the report before
sharing it. Error messages can quote values from the app, so read it over first.

## Providers

Open **Settings → Providers** in the web or desktop app, select the computer,
and enable the provider you want. Installation, login, and configuration belong
to that computer, even when you connect from a phone or another
computer.

| Provider    | Install and authenticate                                                                                                                                  |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | [Connect with ChatGPT](./providers-codex.md#connect-with-chatgpt), or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. |
| Claude      | Install [Claude Code](https://claude.com/product/claude-code), then [sign in from provider settings](./providers-claude.md#sign-in).                      |
| Cursor      | Install [Cursor CLI](https://cursor.com/cli), then run `agent login`.                                                                                     |
| Grok Build  | Install [Grok Build CLI](https://x.ai/cli), then run `grok login`.                                                                                        |
| OpenCode    | Install [OpenCode](https://opencode.ai), then run `opencode auth login`.                                                                                  |
| Antigravity | Install and sign in with Google from Workshop's provider settings.                                                                                        |
| Pi          | Install [Pi](./providers-pi.md#set-up-pi) with Node.js 22.19 or newer, then run `pi` and `/login`.                                                        |
| Hermes      | Configure `hermes-acp` via **Settings → Providers → Add provider → Local ACP command** ([guide](./providers-acp.md#add-a-local-command)).                 |
| Muse Code   | Install [Muse Code](https://dev.meta.ai/docs/muse-code) on the server, run `muse login`, then enable it in Settings → Providers.                          |

Provider CLIs must be on the server's `PATH`. If Workshop cannot find one, set its
**Binary path** in provider settings, especially when using a version manager.
Cursor's executable is `cursor-agent`, although its login command is
`agent login`. Codex connected through ChatGPT and Antigravity can use their
managed runtimes without a `PATH` entry.

Workshop warns when a provider version has known compatibility problems with your
release. Check **Settings → Providers** on that computer for the recommended
version or range. When its package manager supports installing a specific version,
you can install the recommendation there. Otherwise use the provider's installer
on the computer. An unlisted version is unverified.

When a provider CLI is behind its latest release, its provider card shows the
available version. **Update now** runs the installer that owns the CLI
(Homebrew, or a global npm, pnpm, Yarn, Bun, Volta, or Vite+ install), or the
CLI's own update command when Workshop cannot tell. Update a CLI installed with
mise through mise. Cursor and Antigravity update with Workshop. Homebrew installs
compare against the version Homebrew offers, which can trail the npm release by
a few hours.

Add another provider instance for a separate account or configuration. Each
instance can have its own environment variables, such as API keys or a custom
base URL. Mark secret values as sensitive; after saving, Workshop does not display
their original values.

For provider-specific setup and accounts, see [Codex](./providers-codex.md),
[Claude](./providers-claude.md), [OpenCode](./providers-opencode.md),
[Antigravity](./providers-antigravity.md), [Pi](./providers-pi.md), and
[Muse Code](./providers-muse.md).

## Next steps

- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): choose when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Running in the background](./background-service.md): keep a Linux or macOS host available.
- [Updating Workshop](./updating.md): update the app and connected servers.
