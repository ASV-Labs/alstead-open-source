#!/usr/bin/env python3
"""Fail unless the macOS build wrote the release files the workflow uploads.

Both architectures need a dmg, a zip, and the zip's blockmap, and their per-architecture
manifests must be kept beside them. The merged latest-mac.yml must be for the tag's version,
list both zips, and point `path` at the arm64 zip.
"""

import os
import sys

import release_mac_feed

ARCHES = ("arm64", "x64")


def required_files(version):
    names = []
    for arch in ARCHES:
        base = "Alstead-Workshop-%s-%s" % (version, arch)
        names += [base + ".dmg", base + ".zip", base + ".zip.blockmap", "latest-mac-%s.yml" % arch]
    return names + ["latest-mac.yml"]


def check(release_dir, version):
    problems = []
    missing = [
        name
        for name in required_files(version)
        if not os.path.isfile(os.path.join(release_dir, name))
        or os.path.getsize(os.path.join(release_dir, name)) == 0
    ]
    if missing:
        return ["release artifacts missing or empty: %s" % ", ".join(missing)]
    try:
        manifest = release_mac_feed.parse_file(os.path.join(release_dir, "latest-mac.yml"))
    except release_mac_feed.FeedFormatError as error:
        return ["latest-mac.yml: %s" % error]
    if manifest.get("version") != version:
        problems.append("latest-mac.yml is version %r, not %r" % (manifest.get("version"), version))
    files = manifest.get("files")
    urls = [entry.get("url") for entry in files] if isinstance(files, list) else []
    for arch in ARCHES:
        zip_name = "Alstead-Workshop-%s-%s.zip" % (version, arch)
        if urls.count(zip_name) != 1:
            problems.append("latest-mac.yml does not list %s exactly once" % zip_name)
    primary = "Alstead-Workshop-%s-arm64.zip" % version
    if manifest.get("path") != primary:
        problems.append("latest-mac.yml path is %r, not %r" % (manifest.get("path"), primary))
    if not manifest.get("releaseNotes"):
        problems.append("latest-mac.yml has no releaseNotes")
    return problems


def main():
    if len(sys.argv) != 3:
        print("usage: release-mac-assert-artifacts.py <release-dir> <version>", file=sys.stderr)
        return 1
    problems = check(sys.argv[1], sys.argv[2])
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems:
        return 1
    print("release artifacts present for %s (%s)" % (sys.argv[2], ", ".join(ARCHES)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
