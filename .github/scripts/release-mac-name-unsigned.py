#!/usr/bin/env python3
"""Rename an unsigned macOS build so the file names end in -UNSIGNED.

Both architectures are renamed. latest-mac.yml and the per-architecture manifests are rewritten
to the new names. Longer suffixes are replaced first so a .zip name is not rewritten inside a
.zip.blockmap name.
"""

import os
import sys

ARCHES = ("arm64", "x64")


def rename_pairs(version):
    pairs = []
    for arch in ARCHES:
        base = "Alstead-Workshop-%s-%s" % (version, arch)
        pairs += [
            (base + ".dmg.blockmap", base + "-UNSIGNED.dmg.blockmap"),
            (base + ".zip.blockmap", base + "-UNSIGNED.zip.blockmap"),
            (base + ".dmg", base + "-UNSIGNED.dmg"),
            (base + ".zip", base + "-UNSIGNED.zip"),
        ]
    return pairs


def rewrite(text, pairs):
    for old, new in pairs:
        text = text.replace(old, new)
    return text


def main():
    if len(sys.argv) != 3:
        print("usage: release-mac-name-unsigned.py <release-dir> <version>", file=sys.stderr)
        return 1
    release_dir = sys.argv[1]
    version = sys.argv[2]
    pairs = rename_pairs(version)
    manifest_path = os.path.join(release_dir, "latest-mac.yml")
    if not os.path.isfile(manifest_path):
        print("latest-mac.yml is missing from %s" % release_dir, file=sys.stderr)
        return 1

    manifests = {}
    for name in ["latest-mac.yml"] + ["latest-mac-%s.yml" % arch for arch in ARCHES]:
        path = os.path.join(release_dir, name)
        if os.path.isfile(path):
            with open(path, "r", encoding="utf-8") as handle:
                manifests[path] = rewrite(handle.read(), pairs)

    merged = manifests[manifest_path]
    for arch in ARCHES:
        base = "Alstead-Workshop-%s-%s" % (version, arch)
        unsigned_zip = base + "-UNSIGNED.zip"
        if unsigned_zip not in merged or (base + ".zip") in merged.replace(unsigned_zip, ""):
            print("latest-mac.yml was not rewritten to unsigned %s file names" % arch, file=sys.stderr)
            return 1

    for path, text in manifests.items():
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
    for old, new in pairs:
        source = os.path.join(release_dir, old)
        if os.path.exists(source):
            os.rename(source, os.path.join(release_dir, new))
    for arch in ARCHES:
        base = os.path.join(release_dir, "Alstead-Workshop-%s-%s-UNSIGNED" % (version, arch))
        if not os.path.isfile(base + ".zip") or not os.path.isfile(base + ".dmg"):
            print("unsigned %s dmg or zip is missing after rename" % arch, file=sys.stderr)
            return 1
    print("named unsigned artifacts with -UNSIGNED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
