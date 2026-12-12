# Security Policy

Security and user privacy are foundational to **Alstead Open Source** (**Alstead Workshop**, `ASV-Labs/alstead-open-source`). Because Workshop runs local AI models, coding agents, and terminal tools directly on developer machines, we take every vulnerability report seriously.

## Supported Versions

Security fixes and advisories are actively maintained for the current flagship release line:

| Version   | Supported |
| --------- | --------- |
| `1.3.x`   | Yes       |
| `< 1.3.0` | No        |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests, or discussions.**

Report vulnerabilities privately using **GitHub Security Advisories** on this repository:

- **Private disclosure link:** <https://github.com/ASV-Labs/alstead-open-source/security/advisories/new>

To help us triage and remediate the issue quickly, please include:

- The affected component(s) and version or commit SHA.
- Clear step-by-step reproduction instructions or a minimal proof of concept.
- A summary of the security impact (for example: sandbox escape, command execution bypass, auth bypass, secret exposure, or privilege escalation).
- Any suggested fix or mitigation, if you have one.

## Security Scope

Reports are in scope across all Alstead Workshop runtime surfaces, including:

- **Electron Desktop Shell (`apps/desktop`):** IPC handlers, preload bridges, `contextIsolation` and `nodeIntegration` enforcement, webview and Self-Healing Live Preview Error Bridge sandboxing, OS keychain integration, and signed update / Ed25519 `SHA256SUMS` verification.
- **MCP Tool Confinement & Workspace Boundaries (`apps/server`):** Workspace-root path confinement (`WorkspacePaths`), `approval-required` default command gating, `CLIENT_GUARDED_RPC_SCOPES`, Git/worktree execution isolation, and secret redaction.
- **Local Inference Gateway & JEV Router (`apps/server`):** Local HTTP/WebSocket authentication, pairing link and token lifecycle, JEV task routing and 6-domain Stakes Guard enforcement, gateway watchdog bounds, and SQLite state / backup handling.
- **Cloudflare & Self-Hosted Relay (`infra/relay` and optional Alstead Anywhere):** End-to-end transport security, device pairing, relay authentication, push notification routing, and cross-device discovery.
- **Mobile & Wear OS Companions (`apps/mobile`):** React Native foldable clients (`Z Fold` / `iPhone Duo`), Wear OS / Galaxy Watch companion pairing, local credential storage, and remote session control.

### Out of Scope

- Vulnerabilities exclusively inside third-party upstream coding CLIs or model runtimes (report those directly to the respective upstream vendor unless Workshop's wrapper amplifies or introduces the flaw).
- Denial-of-service findings that require physical access or administrative privileges already held by the local machine owner.
- Automated scanner output without a concrete, reproducible exploit path.

## Response Timeline & Coordinated Disclosure

We commit to the following response targets for private reports submitted via GitHub Security Advisories:

- **Initial acknowledgment:** Within **72 hours** of submission.
- **Triage & severity assessment:** Within **7 days**, including confirmation of reproducibility and an estimated remediation plan.
- **Remediation & coordinated disclosure:** We target shipping fixes and publishing a coordinated GitHub Security Advisory within **30 days** for Critical/High findings and **90 days** for Medium/Low findings, depending on complexity.

We ask that you give maintainers reasonable time to investigate, patch, and notify users before public disclosure. With your permission, we will credit you in the published GitHub Security Advisory and release notes.

## Safe Harbor

We support good-faith security research conducted against your own local Alstead Workshop installations and self-hosted `infra/relay` instances. Do not test against third-party users, live production relay infrastructure you do not own, or accounts without authorization.
