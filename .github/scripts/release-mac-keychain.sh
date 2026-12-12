#!/usr/bin/env bash
# Create or delete the temporary signing keychain used on the self-hosted runner.
# The login keychain file is never imported into. The user search list and the
# default keychain are snapshotted and restored, because create-keychain changes
# both. codesign still needs this keychain on the search list to resolve the
# certificate chain (electron-builder 26.15.6 documents that).
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

keychain_path() {
  printf '%s/workshop-release.keychain-db' "${RUNNER_TEMP:?}"
}

list_file() {
  printf '%s/workshop-keychain-search-list-before.txt' "${RUNNER_TEMP:?}"
}

default_file() {
  printf '%s/workshop-default-keychain-before.txt' "${RUNNER_TEMP:?}"
}

password_file() {
  printf '%s/workshop-keychain.password' "${RUNNER_TEMP:?}"
}

strip_keychain_line() {
  sed -e 's/^[[:space:]]*//' -e 's/^"//' -e 's/"$//'
}

# A dedicated runner user that never logs in (alstead-ci) has no login keychain, so its search
# list and default keychain are legitimately empty. Record that state instead of refusing; the
# "snapshot taken" marker distinguishes "was empty" from "never snapshotted".
taken_file() {
  printf '%s/workshop-keychain-snapshot.taken' "${RUNNER_TEMP:?}"
}

save_list() {
  security list-keychains -d user | strip_keychain_line > "$(list_file)"
  : > "$(taken_file)"
}

save_default() {
  { security default-keychain -d user 2>/dev/null || true; } | strip_keychain_line > "$(default_file)"
}

restore_list() {
  local file="$1"
  local line
  local args=()
  if [ ! -e "$(taken_file)" ] || [ ! -e "$file" ]; then
    echo "keychain search list snapshot is missing; leaving the current list unchanged" >&2
    return 0
  fi
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    args+=("$line")
  done < "$file"
  # An empty snapshot is restored as an empty list (the isolated runner user's normal state).
  security list-keychains -d user -s ${args[@]+"${args[@]}"}
}

restore_default() {
  local file="$1"
  local saved
  if [ ! -s "$file" ]; then
    # No default keychain before the job (isolated runner user): nothing to restore.
    return 0
  fi
  saved=$(head -n 1 "$file")
  security default-keychain -d user -s "$saved"
}

install_search_list() {
  local keychain="$1"
  local line
  local args=("$keychain")
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    if [ "$line" = "$keychain" ]; then
      continue
    fi
    args+=("$line")
  done < "$(list_file)"
  security list-keychains -d user -s "${args[@]}"
  restore_default "$(default_file)"
}

prepare() {
  local keychain p12 passfile kc_pass identity csc_name
  umask 077
  keychain=$(keychain_path)
  p12="${RUNNER_TEMP}/workshop-release.p12"
  passfile=$(password_file)
  save_list
  save_default
  if [ -e "$keychain" ]; then
    security delete-keychain "$keychain" || rm -f "$keychain"
    restore_list "$(list_file)"
    restore_default "$(default_file)"
  fi
  openssl rand -base64 32 | tr -d '\n' > "$passfile"
  chmod 600 "$passfile"
  kc_pass=$(cat "$passfile")
  security create-keychain -p "$kc_pass" "$keychain"
  install_search_list "$keychain"
  # No sleep lock. The 6 hour timeout covers the whole job (timeout-minutes in release-mac.yml).
  security set-keychain-settings -u -t 21600 "$keychain"
  security unlock-keychain -p "$kc_pass" "$keychain"
  python3 "$script_dir/release-mac-materialize-p12.py" "$p12"
  # Keep security's own output off the log. A failed import can repeat arguments.
  if ! security import "$p12" -k "$keychain" -P "$CSC_KEY_PASSWORD" -T /usr/bin/codesign -T /usr/bin/productbuild -T /usr/bin/security >/dev/null 2>"${RUNNER_TEMP}/workshop-security.err"; then
    rm -f "${RUNNER_TEMP}/workshop-security.err"
    echo "security import into the temporary keychain failed" >&2
    exit 1
  fi
  # Use the keychain password. electron-builder 26.15.6 passes the .p12
  # password to set-key-partition-list, which macOS 27 rejects.
  if ! security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$kc_pass" "$keychain" >/dev/null 2>"${RUNNER_TEMP}/workshop-security.err"; then
    rm -f "${RUNNER_TEMP}/workshop-security.err"
    echo "set-key-partition-list on the temporary keychain failed" >&2
    exit 1
  fi
  rm -f "${RUNNER_TEMP}/workshop-security.err"
  rm -f "$p12"
  # codesign needs the whole chain: leaf -> Developer ID G2 intermediate -> Apple Root CA (the root
  # ships with macOS). The .p12 holds only the leaf, and a fresh runner user's keychains don't hold
  # the intermediate, so codesign fails with "unable to build chain to self-signed root" and
  # errSecInternalComponent. Import Apple's public intermediate (sha256 F16CD3C5…43D2DF3A, from
  # apple.com/certificateauthority) into the temporary keychain.
  intermediate="$script_dir/../certs/apple-developer-id-g2-ca.cer"
  intermediate_sha=$(/usr/bin/shasum -a 256 "$intermediate" | cut -d' ' -f1)
  if [ "$intermediate_sha" != "f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a" ]; then
    echo "the bundled Developer ID G2 intermediate is not Apple's (sha256 $intermediate_sha)" >&2
    exit 1
  fi
  if ! security import "$intermediate" -k "$keychain" >/dev/null 2>"${RUNNER_TEMP}/workshop-security.err"; then
    if ! grep -q "already exists" "${RUNNER_TEMP}/workshop-security.err"; then
      rm -f "${RUNNER_TEMP}/workshop-security.err"
      echo "importing the Developer ID G2 intermediate into the temporary keychain failed" >&2
      exit 1
    fi
  fi
  rm -f "${RUNNER_TEMP}/workshop-security.err"
  security find-identity -v -p codesigning "$keychain" > "${RUNNER_TEMP}/workshop-identities.txt"
  identity=$(sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' "${RUNNER_TEMP}/workshop-identities.txt")
  rm -f "${RUNNER_TEMP}/workshop-identities.txt"
  if [ -z "$identity" ]; then
    # Not listed as *valid*. Print why (certificate names and trust results are public).
    echo "no identity listed as valid; diagnostics:" >&2
    security find-identity -p codesigning "$keychain" | sed -E 's/^( *[0-9]+\)) [0-9A-F]{40}/\1/' >&2 || true
    echo "certificates in the temporary keychain: $(security find-certificate -a -p "$keychain" | grep -c 'BEGIN CERTIFICATE')" >&2
    security find-certificate -a -c "Developer ID" "$keychain" 2>/dev/null | sed -n 's/^ *"labl"<blob>=/  label: /p' >&2 || true
    security find-certificate -c "Developer ID Application" -p "$keychain" > "${RUNNER_TEMP}/workshop-leaf.pem" 2>/dev/null || true
    if [ -s "${RUNNER_TEMP}/workshop-leaf.pem" ]; then
      security verify-cert -c "${RUNNER_TEMP}/workshop-leaf.pem" -p codeSign -k "$keychain" >&2 2>&1 || true
    fi
    rm -f "${RUNNER_TEMP}/workshop-leaf.pem"
    # electron-builder only signs with an identity that find-identity -v lists as valid; with
    # none it silently skips signing and notarization (seen on 1.1.5). Fail here instead.
    echo "electron-builder would skip signing. On a launchd runner, set SessionCreate=true in the" >&2
    echo "runner's LaunchDaemon plist so keychain trust works without a login session." >&2
    exit 1
  fi
  identity=${identity%%$'\n'*}
  if [ -z "$identity" ]; then
    echo "temporary keychain has no Developer ID Application identity" >&2
    exit 1
  fi
  csc_name=${identity#"Developer ID Application: "}
  case "$csc_name" in
    *$'\n'* | "")
      echo "Developer ID identity name is empty or multi-line" >&2
      exit 1
      ;;
  esac
  security unlock-keychain -p "$kc_pass" "$keychain"
  preflight_sign "$keychain" "$identity"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'keychain=%s\n' "$keychain" >> "$GITHUB_OUTPUT"
    printf 'csc_name=%s\n' "$csc_name" >> "$GITHUB_OUTPUT"
  fi
  echo "prepared temporary keychain; login keychain was not imported into"
}

# Sign a throwaway copy of /usr/bin/true the way electron-builder does, before the 10-minute build.
# A failure prints only public facts (session type, keychain names, codesign's own message).
preflight_sign() {
  local keychain=$1 identity=$2 work out status
  work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/workshop-preflight.XXXXXX")
  cp /usr/bin/true "$work/probe"
  out="$work/out.txt"
  if /usr/bin/codesign --force --sign "$identity" --keychain "$keychain" --timestamp --options runtime "$work/probe" >"$out" 2>&1; then
    rm -rf "$work"
    echo "preflight: codesign with the temporary keychain works"
    return 0
  fi
  status=1
  echo "preflight: codesign failed before the build; diagnostics:" >&2
  sed 's/^/  codesign: /' "$out" >&2
  echo "  user: $(id -un) uid $(id -u); session: $(launchctl managername 2>&1)" >&2
  echo "  search list: $(security list-keychains -d user | tr -d '\n' | tr -s ' ')" >&2
  echo "  default keychain: $(security default-keychain -d user 2>&1 | tr -d ' ')" >&2
  security show-keychain-info "$keychain" >&2 2>&1 || true
  # The same signature without the explicit --keychain, and without a timestamp, to tell a keychain
  # restriction from a network or session problem.
  if /usr/bin/codesign --force --sign "$identity" --timestamp=none "$work/probe" >"$out" 2>&1; then
    echo "  without --keychain and timestamp: works" >&2
  else
    sed 's/^/  without --keychain and timestamp: /' "$out" >&2
  fi
  if /usr/bin/codesign --force --sign "$identity" --keychain "$keychain" --timestamp=none "$work/probe" >"$out" 2>&1; then
    echo "  with --keychain, no timestamp: works" >&2
  else
    sed 's/^/  with --keychain, no timestamp: /' "$out" >&2
  fi
  security find-certificate -c "Developer ID Application" -p "$keychain" > "$work/leaf.pem" 2>/dev/null || true
  if [ -s "$work/leaf.pem" ]; then
    security verify-cert -c "$work/leaf.pem" -p codeSign >&2 2>&1 || true
  fi
  rm -rf "$work"
  return "$status"
}

unlock() {
  local keychain passfile
  keychain=$(keychain_path)
  passfile=$(password_file)
  if [ ! -f "$keychain" ] || [ ! -s "$passfile" ]; then
    echo "temporary keychain or its password file is missing" >&2
    exit 1
  fi
  security unlock-keychain -p "$(cat "$passfile")" "$keychain"
}

cleanup() {
  local keychain status
  status=0
  keychain=$(keychain_path)
  if [ -e "$keychain" ]; then
    security delete-keychain "$keychain" || rm -f "$keychain" || status=1
  fi
  if [ -f "$(default_file)" ]; then
    restore_default "$(default_file)" || status=1
    rm -f "$(default_file)"
  fi
  if [ -f "$(list_file)" ]; then
    restore_list "$(list_file)" || status=1
    rm -f "$(list_file)" "$(taken_file)"
  fi
  rm -f "$(password_file)" \
    "${RUNNER_TEMP}/workshop-release.p12" \
    "${RUNNER_TEMP}/AuthKey.p8" \
    "${RUNNER_TEMP}/workshop-identities.txt" \
    "${RUNNER_TEMP}/workshop-leaf.pem" \
    "${RUNNER_TEMP}/workshop-security.err" || status=1
  if [ "$status" -ne 0 ]; then
    echo "temporary keychain cleanup did not fully restore the previous keychain settings" >&2
  fi
  return "$status"
}

case "${1:-}" in
  prepare) prepare ;;
  unlock) unlock ;;
  cleanup) cleanup ;;
  *)
    echo "usage: release-mac-keychain.sh prepare|unlock|cleanup" >&2
    exit 1
    ;;
esac
