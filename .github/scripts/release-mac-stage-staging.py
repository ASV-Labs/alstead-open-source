#!/usr/bin/env python3
"""Mark a staging macOS build so it can never be mistaken for a release.

A staging build is made with an empty UPDATE_FEED_URL, so electron-builder bakes no
app-update.yml into the apps and writes no latest-mac.yml beside them. This refuses to go on if
any latest-mac manifest is in the release folder, then appends -staging to every arm64 and x64
dmg, zip and blockmap (-UNSIGNED-staging when SIGNED is not "true"). Longer suffixes are renamed
first so a .zip name is not rewritten inside a .zip.blockmap name.
"""

import os
import sys

ARCHES = ("arm64", "x64")
SUFFIXES = (".dmg.blockmap", ".zip.blockmap", ".dmg", ".zip")


def rename_pairs(version, signed):
    marker = "-staging" if signed else "-UNSIGNED-staging"
    pairs = []
    for arch in ARCHES:
        base = "Alstead-Workshop-%s-%s" % (version, arch)
        pairs += [(base + suffix, base + marker + suffix) for suffix in SUFFIXES]
    return pairs


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 2:
        print("usage: release-mac-stage-staging.py <release-dir> <version>", file=sys.stderr)
        return 1
    release_dir, version = argv
    signed = os.environ.get("SIGNED", "").strip() == "true"

    manifests = sorted(name for name in os.listdir(release_dir) if name.startswith("latest-mac"))
    if manifests:
        print(
            "a staging build must carry no update feed, but found %s" % ", ".join(manifests),
            file=sys.stderr,
        )
        return 1

    pairs = rename_pairs(version, signed)
    for old, new in pairs:
        source = os.path.join(release_dir, old)
        if os.path.exists(source):
            os.rename(source, os.path.join(release_dir, new))

    missing = [
        new
        for old, new in pairs
        if not new.endswith(".dmg.blockmap") and not os.path.isfile(os.path.join(release_dir, new))
    ]
    if missing:
        print("staging files are missing after rename: %s" % ", ".join(missing), file=sys.stderr)
        return 1
    print("marked staging artifacts for %s" % ", ".join(ARCHES))
    return 0


if __name__ == "__main__":
    sys.exit(main())
