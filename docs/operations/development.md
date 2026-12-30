# Development

## First checkout

Install `vp` using the [root README](../../README.md#prerequisites). The checkout requires Node 24;
Bun is optional. From the repository root:

```sh
vp i
vp run dev
```

Open the pairing URL printed by the dev runner. The bare origin does not authenticate
a new browser.

Prefer a container? See [Dev container](../internals/devcontainer.md) for VS Code and Codespaces setup.

## Choosing a dev process

Use `vp run dev` for server and web, or `vp run dev:desktop` for the Electron client.
`dev:server` and `dev:web` start those processes separately.
See the [mobile README](../../apps/mobile/README.md) for native builds and Metro.

Flags go directly after the task name, for example `vp run dev --home-dir /tmp/alstead-dev`.
Add `--browser` to open a browser automatically.

### State and ports

Linked worktrees default to their own gitignored `.haven/userdata`, even when
`ALSTEAD_WORKSHOP_HOME`, `HAVEN_HOME` or the legacy `T3CODE_HOME` is set. The main checkout
defaults to `dev` under the default home: `~/.haven/dev` where `~/.haven` exists (the owner's
machines), otherwise `~/.alstead/workshop/dev`. An explicit `--home-dir` wins in both cases.
Never run a development server against the live `userdata` of either home.
See [testing rules](../../AGENTS.md#testing-rules) for test isolation and snapshot conventions.

Read ports from the `[dev-runner]` output. Worktrees derive stable preferences from their paths,
but occupied ports can shift them. `T3CODE_PORT_OFFSET` or `T3CODE_DEV_INSTANCE` can select a
different preference when needed.

### Sharing and remote debugging

`vp run dev --share` publishes the web port over the machine's tailnet and prints a pairing URL
for that origin. Give the tester the complete URL, including its token. The dev runner removes
its mapping on exit.

Leave `VITE_HTTP_URL` and `VITE_WS_URL` unset. Vite proxies the backend through the browser's
origin so the same build works over localhost and remote connections.

Shared runs enable bundled dev to avoid a network round trip for each import level.
`T3CODE_BUNDLED_DEV=0` opts out when debugging bundler differences. Two reload traps matter
when changing this setup:

- The web entry must dynamically import the app so React refresh initializes before application
  chunks. Static imports can work on first load and fail after a route split.
- Bundled dev rebuilds Tailwind through watched files. Its ordinary Vite hot-update hook expects
  a server/module graph that Rolldown does not provide.

The workarounds live in the [web entry](../../apps/web/src/bootstrap.ts) and
[Tailwind plugin](../../apps/web/vite/tailwind.ts).

#### Reusable dev credential

Use this only on a hostname where you trust every service. Browsers send cookies to all ports
on that hostname. Any service you visit there can receive the reusable admin credential,
including services unrelated to Alstead Workshop. If you run untrusted services on that hostname, keep
normal per-environment pairing instead.

To use one browser profile across web dev worktrees on the same hostname, generate one fixed
value once:

```sh
openssl rand -hex 32
```

Put that value in the main checkout's gitignored `.env`:

```dotenv
T3CODE_DEV_AUTH_TOKEN=<the value generated above>
```

The `t3.json` Setup Worktree action links that file to each worktree's `.env`. The dev runner reads repository env files at startup. `.env.local` and inherited process
environment values override `.env`, so no per-worktree export is needed after setup.

For a manual worktree or launcher without that link, export the same fixed value instead:

```sh
export T3CODE_DEV_AUTH_TOKEN="<the value generated above>"
```

Do not generate a new value at startup. Start or restart `vp run dev --share` after configuration,
then open its printed startup pairing URL once per browser profile on that hostname. Later web dev
servers on the same hostname accept the shared cookie across ports. The cookie expires after 30
days. Reload an old tab if its URL now serves a replacement environment.

The token and startup pairing URLs are reusable administrative secrets. Never put them in a
commit, pull request, or public output. Every server still seeds its own auth database record at
startup and keeps its own SQLite data, signing key, and revocation state. Desktop and non-dev
servers ignore the value. See [environment authentication](../internals/environment-auth.md#reusable-dev-credential)
for the security model.

## Checks

Run checks for the files and packages you changed:

```sh
vp test run <files>
vp lint <files>
vp run --filter <package> typecheck
```

TypeScript workspaces typecheck with tsc-rs, which has Effect diagnostics built in.
Keep `typescript`, `@effect/tsgo`, and the `effect-tsgo patch` prepare step: editors
still use them for Effect quick fixes and refactors. Keep `@effect/tsgo` on the
effect-tsgo version that tsc-rs ports (see the tsc-rs README), or the two disagree
on rule names.

Use `vp run lint:mobile` for native mobile changes. CI owns the full suite; see
[ci.yml](../../.github/workflows/ci.yml) for its current jobs.
The [manual Windows lane](../../.github/workflows/windows-tests.yml) is available for focused
Windows investigation while that suite is not a required gate.

### Unused code

`vp run knip:check` checks unused files and dependencies across the repo, then
unused runtime exports in `apps/server`, `apps/desktop`, `apps/web`, and every internal package under
`packages/`. CI enforces both checks.
Exported types and Effect schemas are allowed without consumers. The schema preprocessor
recognizes schema types, including aliases and schema classes; functions that create or decode
schemas remain checked. Canonical Effect service construction APIs stay exported with an explicit
`@public` annotation, which Knip recognizes. Completely unused files remain checked too.
Named exports in web UI component modules are kept as complete component sets. Knip ignores
unused exports in `apps/web/src/components/ui/*.tsx`, while still reporting an entire unused file.
Use `vp run knip --workspace apps/web` to audit one workspace, including exports,
or `vp run knip:production --workspace apps/web` to find code kept alive only by tests.
The full export audit still has findings and is not a repo-wide CI gate. Extend the
export check's workspace selectors as more workspaces become clean. Review callers before
deleting code; production mode can also report development scripts and test fixtures.
Runtime-discovered entrypoints and dependency exceptions belong in [knip.jsonc](../../knip.jsonc).

## Desktop artifacts

Local artifact builds are unsigned by default and write to `release/`:

```sh
vp run dist:desktop:dmg
vp run dist:desktop:linux
vp run dist:desktop:win
```

DMGs default to the host architecture. Use `--arch` to choose another target and `--keep-stage`
to retain packaging files for inspection. Run `vp run dist:desktop:artifact --help` for other
options.

### Homebrew Cask

The macOS Homebrew Cask manifest template lives at `release/homebrew/alstead-workshop.rb` and
is rendered/validated by `scripts/generate-homebrew-cask.ts` using the desktop package version
and `arm64`/`x64` `.dmg` SHA-256 digests:

```sh
node scripts/generate-homebrew-cask.ts \
  --arm64-dmg release/Alstead-Workshop-<version>-arm64.dmg \
  --x64-dmg release/Alstead-Workshop-<version>-x64.dmg
```

Pass `--check` to verify `release/homebrew/alstead-workshop.rb` matches the expected output
before publishing a release tap update.

### In-app updates

A build checks for updates only if it was built with a feed. Without one, the desktop app's
updater stays off, and that is the default. To give a build a feed, set one of these when you
build it:

- `T3CODE_DESKTOP_UPDATE_URL`: an https folder you host. It holds `latest-mac.yml` and the zips
  and blockmaps it names. This takes precedence over the repository setting.
- `T3CODE_DESKTOP_UPDATE_REPOSITORY`: `owner/repo` for GitHub releases. The repository must be
  public, because the app downloads without a token.

On macOS, arm64 and x64 are built separately, and each build writes its own `latest-mac.yml`.
Publish one file that lists both zips; the updater picks the zip whose name matches the Mac's
architecture. An installed build without a feed can't update itself, so its next version has to be
installed by hand once.

The tag-triggered **Release macOS** workflow (`.github/workflows/release-mac.yml`) does this for a
`workshop-v<version>` tag. It builds both architectures with the Alstead feed
(`UPDATE_FEED_URL` at the top of the workflow), merges their manifests with
`.github/scripts/release-mac-merge-feed.py`, and fails unless every app's `app-update.yml` names
that feed. The release notes come from the annotated tag's message, or the `release_notes` input
on a manual run. The workflow only drafts a GitHub release. Publishing to the feed stays manual:
copy the zips and blockmaps first and `latest-mac.yml` last, so no Mac is offered a zip that isn't
there yet.

### Server runtime archives

A production **Release macOS** run also builds the server runtime that desktop-managed SSH hosts
run: `t3-<version>-darwin-arm64.tar.gz` on the Mac runner, and `linux-x64` and `linux-arm64` on
GitHub-hosted Ubuntu runners (`ubuntu-24.04`, `ubuntu-24.04-arm`). It writes `SHA256SUMS` from
those exact files before building the apps, and bakes two values into the apps and the server:

- `T3CODE_RELEASE_BASE_URL`: the workflow's `RUNTIME_RELEASE_URL`,
  `https://alstead.asv-labs.com/workshop-runtime/` unless the `WORKSHOP_RUNTIME_RELEASE_URL`
  repository variable overrides it.
- `T3CODE_RELEASE_SHA256SUMS_FILE`: that `SHA256SUMS`. The desktop app passes this version's
  digests to the host, which refuses to unpack a download that does not match.
- `T3CODE_RELEASE_SIGNING_PUBLIC_KEY`: the public half of the `WORKSHOP_RUNTIME_SIGNING_KEY`
  repository secret, derived from it by the `runtime_config` job. A server that downloads a
  runtime itself (`alstead update`, `alstead service install`, service self-update) uses no digest
  from `SHA256SUMS` until `SHA256SUMS.sig` verifies with this key, and a build that bakes a source
  without a key downloads nothing from it.

After writing `SHA256SUMS`, the run signs its exact bytes with that secret into `SHA256SUMS.sig`
(`.github/scripts/release-mac-runtime-signing.py`), refusing if the secret's public key is not the
one the servers baked. A production run fails without the secret.

The secret is an Ed25519 private key in PKCS#8 PEM. Create it once, offline, and store only the
private key as the secret; never commit it:

```sh
openssl genpkey -algorithm ed25519 -out workshop-runtime-signing.pem
gh secret set WORKSHOP_RUNTIME_SIGNING_KEY --repo <owner>/<private-release-repo> < workshop-runtime-signing.pem
openssl pkey -in workshop-runtime-signing.pem -pubout -outform DER | base64   # the public key
```

Keep an offline copy: losing it means the next release must ship a new key, and servers already
installed keep trusting only the old one until they are updated by other means. To rotate, bake
both keys first (`T3CODE_RELEASE_SIGNING_PUBLIC_KEY` accepts a comma separated list) for at least
one release, then switch the secret.

The archives, `SHA256SUMS` and `SHA256SUMS.sig` are attached to the draft release next to the
DMGs. Staging runs build none, sign nothing and bake none of these values; local builds bake them
only if you set them yourself (the sums file as an absolute path).

Publish them before the update feed, so no updated app reaches for a runtime that isn't there yet.
On the VPS, as a user with sudo, for version `<version>`:

```sh
VERSION=<version>
mkdir -p "/tmp/workshop-runtime-$VERSION" && cd "/tmp/workshop-runtime-$VERSION"
gh release download "workshop-v$VERSION" --repo <owner>/<private-release-repo> \
  --pattern "t3-$VERSION-*.tar.gz" --pattern SHA256SUMS --pattern SHA256SUMS.sig
sha256sum -c SHA256SUMS
sudo install -d -m 755 "/opt/alstead-workshop-runtime/v$VERSION"
sudo install -m 644 "t3-$VERSION-"*.tar.gz SHA256SUMS SHA256SUMS.sig \
  "/opt/alstead-workshop-runtime/v$VERSION/"
curl -fsSI "https://alstead.asv-labs.com/workshop-runtime/v$VERSION/t3-$VERSION-linux-x64.tar.gz"
```

The folder is `v<version>`, because hosts request `<source>/v<version>/<archive>`. Copy the files
unchanged (the apps carry their digests, and servers refuse a `SHA256SUMS` that no longer matches
its signature) and keep earlier versions: a host is installed with the
version of the app that connects to it. The Nginx location, once, in the `alstead.asv-labs.com`
server block:

```nginx
location /workshop-runtime/ {
    alias /opt/alstead-workshop-runtime/;
    autoindex off;
    default_type application/octet-stream;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
    add_header X-Content-Type-Options nosniff always;
}
```

Hosts follow no redirects, so serve the files at exactly that path over HTTPS.

### Linux AppImage prerequisites

Build on Linux because the browser-secret helper links against the host's libsecret. Install
Rust, C/C++ build tools, libsecret development headers, pkg-config, and ImageMagick.

Ubuntu and Debian:

```sh
sudo apt-get update
sudo apt-get install cargo rustc build-essential libsecret-1-dev pkg-config imagemagick
```

Fedora:

```sh
sudo dnf install rust cargo gcc gcc-c++ make libsecret-devel pkgconf-pkg-config ImageMagick
```

Arch Linux:

```sh
sudo pacman -S rust base-devel libsecret pkgconf imagemagick
```

The C toolchain, pkg-config, and libsecret headers are also needed for Linux desktop development.

### macOS DMG prerequisites

Install the Xcode Command Line Tools with `xcode-select --install` and install Rust.
For a cross-architecture or universal build, add the requested Rust targets:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

### Windows installer prerequisites

Install Rust, Python 3, and Visual Studio Build Tools with **Desktop development with C++**.
Include the Windows SDK and the MSVC build tools and Spectre-mitigated libraries for the target
architecture. Add its Rust target:

```powershell
rustup target add x86_64-pc-windows-msvc
# For an ARM64 installer:
rustup target add aarch64-pc-windows-msvc
```

NSIS is downloaded by electron-builder. WSL support additionally needs the Linux CLI archive
passed as `--wsl-runtime`; see [Windows payload](#windows-payload).

### Windows payload

Windows packages the bundled server and only its runtime-external and native dependency closure
in `resources/server.asar`. Native modules and helper executables the archive declares as unpacked
must be present at the matching paths below `resources/server.asar.unpacked`. Packaged builds with
`--wsl-runtime` also ship `resources/wsl-runtime.tar.gz` and its SHA-256 sidecar, copied in
verbatim so WSL runs the same bytes a Linux CLI archive carries.

Keep JavaScript and package metadata inside `app.asar` and unpack only native libraries and
helper executables. Whole-package smart unpacking adds loose files that slow NSIS installation
and count against the payload limit.

`scripts/build-desktop-artifact.ts` rejects a Windows package when `server.asar` or its server
entry is missing, a declared unpacked file is absent, the WSL archive or its digest sidecar is
missing or invalid, the resource monitor is absent, or the unpacked application exceeds 80 files.
Cross-architecture builds keep the structural checks but cannot execute the target Electron
binary, so run a same-architecture build to exercise the native-load probe.

### Signing and passkeys

Local artifact builds are unsigned. Add `--signed` only with signing credentials for the platform:
see [macOS signing and notarization](#macos-signing-and-notarization) below, or the
`AZURE_TRUSTED_SIGNING_*` variables on Windows (see `scripts/build-desktop-artifact.ts` for the
exact set). In-app browser passkeys on macOS need a signed, provisioned app; follow the
[Connect setup](./connect-setup.md#desktop-passkeys) for local signing and renderer HMR.

### macOS signing and notarization

A signed macOS build signs with a **Developer ID Application** certificate and the hardened
runtime. Its entitlements are Electron's standard exceptions: `allow-jit`,
`allow-unsigned-executable-memory` and `disable-library-validation`. Whether it also carries
passkey entitlements depends on `T3CODE_MACOS_PROVISIONING_PROFILE`:

- **Unset** (the default for tester builds): plain Developer ID. No provisioning profile or Team
  ID is needed, and in-app browser passkeys stay off.
- **Set**: the passkey build. It also needs `T3CODE_APPLE_TEAM_ID`, and the profile must be for
  the app ID `com.asaltyvet.alstead.workshop`.

The certificate comes from the login keychain: electron-builder picks the Developer ID
Application identity it finds there. To choose one explicitly, set `CSC_NAME` to its name
without the `Developer ID Application:` prefix, or point `CSC_LINK` at an exported `.p12` and set
`CSC_KEY_PASSWORD`.

electron-builder notarizes with `notarytool` when one set of these is in the shell environment
(not `.env`), and the build log names the one it found:

- an App Store Connect API key: `APPLE_API_KEY` (path to the `.p8`), `APPLE_API_KEY_ID`,
  `APPLE_API_ISSUER`;
- an Apple ID: `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`;
- a stored profile from `xcrun notarytool store-credentials`: `APPLE_KEYCHAIN_PROFILE`, and
  `APPLE_KEYCHAIN` when it is not in the default keychain.

With none set, the build is signed but not notarized, and Gatekeeper blocks it on other Macs.

A signed and notarized DMG for each architecture, using an API key:

```sh
export APPLE_API_KEY="$HOME/.appstoreconnect/AuthKey_ABC123DEFG.p8"
export APPLE_API_KEY_ID=ABC123DEFG
export APPLE_API_ISSUER=00000000-0000-0000-0000-000000000000
T3CODE_DESKTOP_SIGNED=true vp run dist:desktop:dmg:arm64
T3CODE_DESKTOP_SIGNED=true vp run dist:desktop:dmg:x64
```

`T3CODE_DESKTOP_SIGNED=true` is the environment form of the build script's `--signed` flag
(`node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --signed`).
The DMGs land in `release/` as `Alstead-Workshop-<version>-arm64.dmg` and
`Alstead-Workshop-<version>-x64.dmg`. To check one, mount it and run:

```sh
spctl -a -vvv -t install release/Alstead-Workshop-<version>-arm64.dmg
spctl -a -vvv "/Volumes/Alstead Workshop <version> Installer/Alstead Workshop.app"
```

Both should report `source=Notarized Developer ID`.
