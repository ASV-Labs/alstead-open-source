# Cutting a staging Workshop build

A **staging build** is Alstead Workshop compiled against staging Alstead instead
of production. Use it to exercise `staging.alstead.asv-labs.com` end to end
without any risk to the release channel or testers' update feed.

## How to cut one

Actions → **Release (macOS)** → **Run workflow** → set **channel** to `staging`
(leave **runner** on `self-hosted`), then run it from the branch you want to
test. No tag and no release notes are required; the version comes from
`apps/desktop/package.json`. The draft release is named after that version, so
a second staging run of the same version replaces the first draft's files.

The run signs and notarizes exactly like production, so the app opens normally.
It differs only in that it:

- builds against `staging.alstead.asv-labs.com` with the `workshop-desktop`,
  `workshop-cli` and `workshop-web` client ids (set via the `T3CODE_ALSTEAD_*`
  build flags; production builds pin the same ids against `alstead.asv-labs.com`);
  everything else public (the relay URL, telemetry) comes from the runner,
  exactly as for a release. Sign in with Alstead (in the app, and
  `alstead connect login` in the CLI) needs only the Alstead URL and client
  ids; managed remote access also needs a relay URL;
- appends `-staging` to every artifact name and names the draft release
  `workshop-staging-v<version>` (outside the `workshop-v*` tags that start a
  production release);
- produces a **draft prerelease** only, whose body names the commit and warns
  it is not for the update feed;
- builds both arm64 and x64 with no update feed baked in (`UPDATE_FEED_URL` is
  empty), so no `latest-mac.yml` is written and the app has no
  `app-update.yml`; the run fails if either app carries a feed;
- builds no server runtime archives and bakes no runtime source, so SSH hosts
  it connects to need that version deployed by hand, and nothing from a
  staging run can reach the production runtime path.

## How to tell a staging build apart

A staging build badges itself `(staging)` in the window title and the
About panel (for example `Alstead Workshop (staging)`), and its auto-updater is
disabled so it can never replace itself with a production release. Install a
newer staging build by hand.

Tag pushes (`workshop-v*`) are always production; only a manual run can select
the staging channel.

## Before you install one

A staging build has the same app name, bundle id and data folder as the
release. Installing it **replaces** the Workshop already on that Mac, and
signing in to staging replaces the saved Alstead sign-in there. Use a Mac (or a
macOS user account) that isn't a tester's, and reinstall the release DMG when
you're done. A production sign-in is never sent to staging: the app checks the
issuer before it uses a saved token.
