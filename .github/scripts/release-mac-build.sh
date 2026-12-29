#!/usr/bin/env bash
# Build the arm64 and then the x64 dmg and zip with the repo's dist:desktop:dmg:<arch> scripts.
# Signing variables are taken from this step, then the signing namespace is
# cleared and only the selected set is put back. A self-hosted runner's login
# environment cannot contribute a certificate, a notarization profile, or a
# provisioning profile.
#
# UPDATE_FEED_URL is the update feed baked into both apps (electron-builder's generic provider).
# It must be set; an empty value builds without a feed, which no release gate accepts today.
# A GitHub-releases feed is never baked: the repository is private, so installs could not update.
#
# RUNTIME_RELEASE_URL is where an SSH host (the always-on Mac mini, Linux box or VPS) downloads
# this version's server, and RUNTIME_SHA256SUMS the absolute path of the SHA256SUMS written from
# the archives that will be published there. Both are baked into the apps (and the server inside
# them) together, or neither is: a source without digests could only refuse every download, and
# digests without a source are meaningless. Staging passes neither. RUNTIME_SIGNING_PUBLIC_KEY is
# the release signing key (base64 DER Ed25519) the server inside the apps checks SHA256SUMS.sig
# with before it uses any downloaded digest; it is required whenever a runtime source is baked.
#
# Each architecture builds into its own release/<arch>/ folder, so the second build cannot touch
# the first one's files. Afterwards the dmg, zip and blockmaps move up into release/, and each
# build's latest-mac.yml becomes release/latest-mac-<arch>.yml for release-mac-merge-feed.py.
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
signed=${SIGNED:?}
notarize=${NOTARIZE:?}
version=${ALSTEAD_DESKTOP_VERSION:?}
feed_url=${UPDATE_FEED_URL?UPDATE_FEED_URL must be set (empty means no update feed)}
runtime_url=${RUNTIME_RELEASE_URL-}
runtime_sums=${RUNTIME_SHA256SUMS-}
runtime_signing_key=${RUNTIME_SIGNING_PUBLIC_KEY-}
arches=(arm64 x64)
release_dir="$(pwd)/release"

stash_csc_link=${CSC_LINK-}
stash_csc_password=${CSC_KEY_PASSWORD-}
stash_keychain=${CSC_KEYCHAIN-}
stash_csc_name=${CSC_NAME-}
stash_api_key=${APPLE_API_KEY-}
stash_api_key_id=${APPLE_API_KEY_ID-}
stash_api_issuer=${APPLE_API_ISSUER-}
stash_apple_id=${APPLE_ID-}
stash_apple_password=${APPLE_APP_SPECIFIC_PASSWORD-}
stash_team=${APPLE_TEAM_ID-}

unset CSC_LINK CSC_KEY_PASSWORD CSC_NAME CSC_KEYCHAIN \
  CSC_INSTALLER_LINK CSC_INSTALLER_KEY_PASSWORD CSC_IDENTITY_AUTO_DISCOVERY \
  WIN_CSC_LINK WIN_CSC_KEY_PASSWORD \
  APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID \
  APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER \
  APPLE_KEYCHAIN APPLE_KEYCHAIN_PROFILE \
  ALSTEAD_DESKTOP_SIGNED ALSTEAD_DESKTOP_ARCH ALSTEAD_DESKTOP_OUTPUT_DIR \
  ALSTEAD_DESKTOP_UPDATE_URL ALSTEAD_DESKTOP_UPDATE_REPOSITORY \
  ALSTEAD_RELEASE_BASE_URL ALSTEAD_RELEASE_SHA256SUMS_FILE ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY \
  ALSTEAD_MACOS_PROVISIONING_PROFILE ALSTEAD_APPLE_TEAM_ID

export ALSTEAD_DESKTOP_VERSION="$version"
if [ -n "$feed_url" ]; then
  export ALSTEAD_DESKTOP_UPDATE_URL="$feed_url"
  echo "desktop build: update feed $feed_url"
else
  echo "desktop build: no update feed"
fi

if [ -n "$runtime_url" ] || [ -n "$runtime_sums" ]; then
  if [ -z "$runtime_url" ] || [ -z "$runtime_sums" ]; then
    echo "RUNTIME_RELEASE_URL and RUNTIME_SHA256SUMS are set together or not at all" >&2
    exit 1
  fi
  case "$runtime_sums" in
    /*) ;;
    *)
      echo "RUNTIME_SHA256SUMS must be an absolute path" >&2
      exit 1
      ;;
  esac
  if [ ! -s "$runtime_sums" ]; then
    echo "RUNTIME_SHA256SUMS ($runtime_sums) is missing or empty" >&2
    exit 1
  fi
  if [ -z "$runtime_signing_key" ]; then
    echo "RUNTIME_SIGNING_PUBLIC_KEY must be set with a runtime source; servers refuse unsigned downloads" >&2
    exit 1
  fi
  export ALSTEAD_RELEASE_BASE_URL="$runtime_url"
  export ALSTEAD_RELEASE_SHA256SUMS_FILE="$runtime_sums"
  export ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY="$runtime_signing_key"
  echo "desktop build: server runtime source $runtime_url"
else
  echo "desktop build: no server runtime source"
fi

# The x64 resource monitor is cross-compiled. Fail now rather than after the arm64 build.
if [ "${ALSTEAD_DESKTOP_REUSE_RESOURCE_MONITOR-}" != "true" ] && command -v rustup >/dev/null 2>&1; then
  if ! rustup target list --installed | grep -qx 'x86_64-apple-darwin'; then
    echo "the x64 build needs the x86_64-apple-darwin Rust target; run" >&2
    echo "  rustup target add x86_64-apple-darwin" >&2
    echo "as the runner user" >&2
    exit 1
  fi
fi

if [ "$signed" != "true" ]; then
  export CSC_IDENTITY_AUTO_DISCOVERY=false
  echo "desktop build: unsigned"
else
  case "$notarize" in
    api-key)
      [ -n "$stash_api_key" ] && [ -n "$stash_api_key_id" ] && [ -n "$stash_api_issuer" ] || {
        echo "notarize=api-key but the API key set is incomplete" >&2
        exit 1
      }
      export APPLE_API_KEY="$stash_api_key"
      export APPLE_API_KEY_ID="$stash_api_key_id"
      export APPLE_API_ISSUER="$stash_api_issuer"
      ;;
    apple-id)
      [ -n "$stash_apple_id" ] && [ -n "$stash_apple_password" ] && [ -n "$stash_team" ] || {
        echo "notarize=apple-id but the Apple ID set is incomplete" >&2
        exit 1
      }
      export APPLE_ID="$stash_apple_id"
      export APPLE_APP_SPECIFIC_PASSWORD="$stash_apple_password"
      export APPLE_TEAM_ID="$stash_team"
      ;;
    off) ;;
    *)
      echo "unknown notarize mode" >&2
      exit 1
      ;;
  esac
  if [ -n "$stash_keychain" ]; then
    [ -n "$stash_csc_name" ] || {
      echo "temporary keychain is set but CSC_NAME is empty" >&2
      exit 1
    }
    export CSC_KEYCHAIN="$stash_keychain"
    export CSC_NAME="$stash_csc_name"
  elif [ -n "$stash_csc_link" ] && [ -n "$stash_csc_password" ]; then
    export CSC_LINK="$stash_csc_link"
    export CSC_KEY_PASSWORD="$stash_csc_password"
  else
    echo "signed build has neither a temporary keychain nor CSC_LINK" >&2
    exit 1
  fi
  export ALSTEAD_DESKTOP_SIGNED=true
  echo "desktop build: signed; notarization=${notarize}"
fi

rm -rf -- "$release_dir"
mkdir -p -- "$release_dir"
for arch in "${arches[@]}"; do
  arch_dir="$release_dir/$arch"
  # Unlocked before each build: the keychain has no sleep lock, but this costs nothing.
  if [ -n "${CSC_KEYCHAIN-}" ]; then
    bash "$script_dir/release-mac-keychain.sh" unlock
  fi
  echo "desktop build: $arch into $arch_dir"
  ALSTEAD_DESKTOP_OUTPUT_DIR="$arch_dir" vp run "dist:desktop:dmg:$arch"

  base="Alstead-Workshop-${version}-${arch}"
  for name in "$base.dmg" "$base.zip" "$base.zip.blockmap"; do
    if [ ! -s "$arch_dir/$name" ]; then
      echo "the $arch build did not write $name" >&2
      exit 1
    fi
    mv -- "$arch_dir/$name" "$release_dir/$name"
  done
  if [ -e "$arch_dir/$base.dmg.blockmap" ]; then
    mv -- "$arch_dir/$base.dmg.blockmap" "$release_dir/$base.dmg.blockmap"
  fi
  if [ -n "$feed_url" ]; then
    if [ ! -s "$arch_dir/latest-mac.yml" ]; then
      echo "the $arch build did not write latest-mac.yml" >&2
      exit 1
    fi
    mv -- "$arch_dir/latest-mac.yml" "$release_dir/latest-mac-$arch.yml"
  fi
done
echo "desktop build: ${arches[*]} done"
