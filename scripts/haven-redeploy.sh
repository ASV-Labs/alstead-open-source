#!/bin/sh
# Legacy compatibility deploy script (retains existing haven.service, haven.apk,
# and assets/prod/t3-black-* filenames for deployed VPS hosts).
# Rebuilds Alstead Workshop from origin/main and restarts the background server.
# Run as the `haven` user on a host set up per docs/operations/vps.md.
set -eu

cd "$(dirname "$0")/.."
. "$HOME/.config/vite-plus/env"

git fetch --quiet origin
git merge --ff-only origin/main

# The web build needs more heap than Node's default on a small host.
export NODE_OPTIONS="--max-old-space-size=3072"
# Only the server, the web client, and the root toolchain: the mobile and
# desktop dependency trees are gigabytes this host never uses.
vp i --filter @alstead/server... --filter @alstead/web... --filter @alstead/monorepo
vp run --filter @alstead/web build
# The web build ships development icons; this server is production
# (the same files scripts/apply-web-brand-assets.ts copies).
cp assets/prod/t3-black-web-favicon.ico apps/web/dist/favicon.ico
cp assets/prod/t3-black-web-favicon-16x16.png apps/web/dist/favicon-16x16.png
cp assets/prod/t3-black-web-favicon-32x32.png apps/web/dist/favicon-32x32.png
cp assets/prod/t3-black-web-apple-touch-180.png apps/web/dist/apple-touch-icon.png
# Sideloadable Android build, if one was uploaded (docs/operations/vps.md).
[ -f "$HOME/downloads/haven.apk" ] && cp "$HOME/downloads/haven.apk" apps/web/dist/haven.apk
vp run --filter @alstead/server build:bundle

systemctl --user restart haven.service
systemctl --user --no-pager --lines=0 status haven.service
pnpm store prune >/dev/null
git log --oneline -1
