<!--
Use a conventional commit title in plain language, such as:
  fix(web): new threads no longer spike CPU
  feat(server): add VRAM pressure guard to JEV router
See CONTRIBUTING.md and AGENTS.md. Solve one underlying problem per PR.
-->

## Problem

<!-- Explain the problem in a sentence or two. Link any related issue and include
expected behavior, reproduction steps, or affected surfaces where relevant. -->

## Change

<!-- Explain how this change solves the problem. If it spans multiple surfaces
(web, desktop, mobile, watch, server, relay), note why each part is required. -->

## Verification

<!-- List the exact commands you ran (for example: `vp test run ...`,
`pnpm typecheck`, `pnpm build`, `vp fmt`) and their observed results.
State anything you could not verify. For UI changes, attach before/after
screenshots or short recordings to GitHub — never commit PR-only assets. -->

## Checklist

- [ ] Focused on one underlying problem with automated tests (including regression/negative cases)
- [ ] `pnpm typecheck`, `pnpm build`, and targeted `vp test run` pass with exit code `0`
- [ ] Formatted and linted (`vp fmt` / `pnpm lint`)
- [ ] Preserves zero-telemetry, zero-mandatory-account, and `approval-required` security defaults
- [ ] Contains no secrets, tokens, `.env` files, private IPs, or personal machine paths

<!-- If you used a coding agent, optionally note the model and harness used. -->
