# Welcome wizard

Alstead Workshop shows a setup flow when you open a new installation or open the
web app from a server for the first time. Existing workspaces skip this flow.

## Connect your computers

Select one or more computers to set up. If you opened Workshop directly from a
server or the desktop app, that computer is already connected and selected.
It is identified by its name, which may differ from the device running your
browser.

You can add more computers before continuing:

- **Managed remote access** connects computers that are signed in to your account. It appears only
  when you [run your own](../operations/connect-setup.md). Run `alstead connect` on each
  computer you want to add, then start Workshop or run `alstead serve` so the
  computer stays available.
- **Add a computer** connects directly to a server on your network or tailnet.
  Start the server with `alstead serve`, then run `alstead pair --tailscale` and paste
  the pairing code. You can also run `alstead serve --host <address>` and use
  `alstead pair` when the server is already reachable on your network.

Saved computers and computers discovered through managed remote access are selected by
default. Uncheck any you do not want to set up; this does not disconnect them.
Continue when your selected computers are connected. Setup checks
agents across the selected computers, then offers project import grouped by computer.

If Workshop cannot confirm the workspace during startup, the setup flow shows
**Still connecting** instead of opening the app. Select **Reload** to try again.

If Workshop cannot read your saved settings, it shows **Could not read settings**.
Select **Retry** after storage becomes available. Setup does not replace
unreadable settings with defaults.

## Connect your providers

Workshop populates four primary providers directly in initial setup for each selected computer:

- **Codex (ChatGPT):** Connect through managed ChatGPT sign-in or switch to **Use existing CLI** to install or run `codex login`.
- **Claude Code:** Sign in through Claude's in-app flow when installed, or open the inline setup terminal to install Claude Code.
- **Grok:** Disabled by default on fresh installs; select **Enable** to probe Grok on the computer, then **Install** (`irm https://x.ai/cli/install.ps1 | iex` on Windows / `curl -fsSL https://x.ai/cli/install.sh | bash` on macOS & Linux) or **Sign in** (`grok login`) in the inline terminal.
- **Gemini (Antigravity):** Disabled by default on fresh installs; select **Enable** to expand the managed Antigravity runtime installer and Google / Gemini API key sign-in right inside the wizard.

Install uses each vendor's own installer or managed runtime, which keeps **Update now** working in Settings. Additional providers (Cursor, OpenCode, Hermes `hermes-acp`, Pi, Muse, and ACP Registry agents) can be enabled anytime in **Settings → Providers**.

The setup terminal uses the home directory and environment configured for the
selected provider instance. Sensitive values remain redacted in Settings and
terminal metadata while the terminal process can use them.

## Import your projects

Workshop finds directories that Claude Code or Codex has used. Git repositories
are listed first, newest activity on top. When the remote is on GitHub, the
group shows the repository as `owner/name`. Clones with the same remote share
one group. Directories that are not git repositories sit under "Other folders".

The default selection includes git repositories active within the last 30 days
with at least three conversations. Use the checkboxes, or "Select all" and
"Select none", to change the selection. Linked git worktrees, Codex scratch
directories under `Documents/Codex`, and anything under `Downloads` are not
offered.

A large or malformed history can reach the scan limit. Workshop keeps the
projects it found and warns when projects or conversations may be missing.

Imported projects include Codex and Claude conversations active within the last
30 days. You can continue those conversations in Workshop.

Conversation import is best effort. Workshop keeps the first user prompt and the
newest remaining visible user and assistant messages, with 200 messages total.
It omits tool activity and attachments. For Codex, it omits generated setup
context only when a canonical user event and a valid shared turn ID identify the
same user turn. Ambiguous legacy or response-only context stays in the imported
conversation so Workshop does not remove user text. It reads one conversation at
a time and skips files larger than 16 MiB. It ignores malformed records and skips
unreadable or unparseable conversations.

Each import attempt reads up to 100 conversation files and 64 MiB per project,
with up to 100,000 input records. Run import again to continue a large batch.
Completed conversations are not imported again. You can continue without the
remaining history.

You can continue without configuring agents or importing projects, or return to an earlier step
using the setup progress bar. Navigation pauses while an import is running.
