# Alstead Workshop docs

## Start here

- [**Complete End-to-End User Manual**](./USER-MANUAL.md)
- [**Frequently Asked Questions (FAQ)**](./FAQ.md)
- [**`v1.6.8` Screenshot Matrix by Device**](./images/v1.6.8/MANIFEST.md)

## Using Workshop

- [Install Workshop](./user/install.md)
- [Welcome wizard](./user/welcome-wizard.md)
- [Messages, Persistent Mode & Voice](./user/composer.md)
- [Working with threads](./user/thread-sidebar.md)
- [Permission modes](./user/permission-modes.md)
- [Terminal history](./user/terminal.md)
- [Source control](./user/source-control.md)
- [Project settings](./user/project-settings.md)
- [Appearance, themes & background scenes](./user/appearance.md)
- [Keyboard shortcuts](./user/keybindings.md)
- [SnapShots](./user/snap-shot.md)
- [Visual replies](./user/html-renders.md)
- [Import browser sessions](./user/browser-import.md)
- [Use Workshop as your default browser](./user/default-browser.md)
- [Devices](./user/devices.md)
- [Usage and limits](./user/usage.md)
- [Product usage data](./user/telemetry.md)
- [Alstead Online (optional hosted companion)](./user/alstead-online.md)
- [Board sync with Alstead Online](./user/board-sync.md)
- [Remote access](./user/remote-access.md)
- [Outside agents (MCP)](./user/outside-agents.md)
- [Running in the background](./user/background-service.md)
- [Updating Workshop](./user/updating.md)
- [Local models & `$0` benchmark](./user/local-models.md)
- Provider guides: [Codex](./user/providers-codex.md) · [Claude](./user/providers-claude.md) · [ACP (`hermes-acp` & Registry)](./user/providers-acp.md) · [OpenCode](./user/providers-opencode.md) · [Antigravity / Gemini](./user/providers-antigravity.md) · [Pi](./user/providers-pi.md) · [Muse Code](./user/providers-muse.md)

---

## Working on Workshop

Start with the [development runbook](./operations/development.md) and
[contribution policy](../CONTRIBUTING.md).

Internal notes preserve architectural decisions, constraints, and implementation traps that the
source alone does not explain. Most code changes do not need an internal documentation update. Follow the
[documentation rules](../AGENTS.md#git--workflow-hygiene) before adding one.

- [Architecture overview](./internals/overview.md)
- [Glossary](./internals/glossary.md)
- [Connection runtime](./internals/connection-runtime.md)
- [Providers](./internals/providers.md)
- [Inference gateway](./internals/inference-gateway.md)
- [Adding a provider](./internals/adding-a-provider.md)
- [Pull request file revisions](./internals/pull-request-file-revisions.md)
- [Model classification](./internals/model-manifest.md)
- [Remote environments](./internals/remote.md)
- [Server updates](./internals/server-updates.md)
- [Resource telemetry](./internals/resource-telemetry.md)
- [Environment auth](./internals/environment-auth.md)
- [Alstead Connect](./internals/haven-connect.md)
- [Assistant citations](./internals/assistant-citations.md)
- [Mobile navigation](./internals/mobile-navigation.md)
- [Mobile development lifecycle](./internals/mobile-development.md)
- [Terminal runtime](./internals/terminal-runtime.md)
- [Devices](./internals/devices.md)
- [Voice input](./internals/voice-input.md)

### Runbooks

- [Development and local builds](./operations/development.md)
- [Running Workshop on a VPS](./operations/vps.md)
- [Managed remote access setup](./operations/connect-setup.md)
- [Observability](./operations/observability.md)
- [Relay observability](./operations/relay-observability.md)
