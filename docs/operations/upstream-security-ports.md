# Porting upstream security fixes

Alstead Workshop is a hard fork of [T3 Code](https://github.com/pingdotgg/t3code) (MIT). Features are
not ported. Security fixes are, on a fixed cadence, so that the fork never falls behind on a
vulnerability upstream has already fixed. The fork point is the tag `maven-fork-point`. The
provider compatibility catalog is pinned to upstream `UPSTREAM_T3_CODE_VERSION` in
`apps/server/src/provider/providerCompatibility.ts`.

## Cadence

- **Monthly**, in the first week of the month.
- **Out of cycle, within two working days**, when upstream publishes a GitHub security advisory or
  a release note mentions a security fix.

## What counts as a security fix

Port a fix when it changes behaviour in any of these:

- authentication, pairing, session tokens, or Connect/relay admission
- origin, CORS, CSP, or frame checks
- desktop preload, IPC, or `contextBridge` exposure
- auto-update and feed verification
- shell, process, or path handling reachable from a client
- secret storage
- a dependency bump made for a CVE

Anything else stays upstream, even when it is a good change.

## Procedure

1. **Find the last reviewed point.** It is the newest `upstream-reviewed-*` tag, or `maven-fork-point`
   if there is none yet:

   ```bash
   git fetch upstream --tags
   BASE=$(git tag --list 'upstream-reviewed-*' --sort=-creatordate | head -1); BASE=${BASE:-maven-fork-point}
   ```

2. **List the candidates.** Upstream's advisories are at
   `https://github.com/pingdotgg/t3code/security/advisories` and its release notes are on the releases
   page. Then list the commits that touch the risky paths:

   ```bash
   git log --oneline "$BASE"..upstream/main -- apps/server/src/auth apps/server/src/ws.ts \
     apps/desktop/src apps/web/src/cloud infra/relay packages/contracts pnpm-lock.yaml
   git log --oneline -i --grep='secur\|cve\|xss\|csrf\|token\|auth\|sanitiz\|escape' "$BASE"..upstream/main
   ```

   Our own lockfile needs checking too, whatever upstream did: `pnpm audit --prod`.

3. **Port each fix** on `claude/upstream-security-YYYYMM`, branched from the default branch:
   - Use `git cherry-pick -x <sha>` so each commit records its upstream source.
   - Where Workshop has diverged, re-implement the fix and cite the upstream sha in the message.
   - Keep the code-internal upstream names (`@t3tools/*`, `T3CODE_*`).
   - Add or port the test that proves the fix.
   - Bump `UPSTREAM_T3_CODE_VERSION` only when a whole upstream release is ported, not for single fixes.

4. **Verify:**
   - Run the touched packages' tests, typecheck and lint.
   - Get an independent review, by a reviewer who did not do the port.
   - Ship as a Workshop patch version through the `workshop-v*` tag, which runs `release-mac.yml`.

5. **Record:**
   - Tag the upstream commit you reviewed up to as `upstream-reviewed-YYYYMMDD`, even when nothing
     needed porting.
   - Add one line to the Notion Decisions log: the reviewed range, what was ported, and what was
     deliberately skipped and why.

Never push to upstream, open pull requests there, or file issues there. The `upstream` remote is
fetch-only.
