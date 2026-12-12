#!/usr/bin/env python3
"""Merge the arm64 and x64 update manifests into the one latest-mac.yml the feed serves.

Each architecture's build writes its own latest-mac.yml; the release build saves them as
latest-mac-arm64.yml and latest-mac-x64.yml beside the artifacts. The merged file lists every
file from both, points `path`/`sha512` at the arm64 zip (electron-updater picks the zip that
matches the Mac's architecture from `files`), and adds `releaseNotes`.

Every listed file is re-hashed and its size checked; any mismatch, a missing blockmap, a file
named for the wrong architecture or version, or a missing zip fails the merge. In CI the DMGs are
not re-signed after electron-builder hashes them, so they are checked as strictly as the zips.
"""

import argparse
import base64
import hashlib
import os
import sys

import release_mac_feed

ARCHES = ("arm64", "x64")
PRIMARY_ARCH = "arm64"
MANIFEST_KEYS = {"version", "files", "path", "sha512", "releaseDate"}
FILE_KEYS = {"url", "sha512", "size", "blockMapSize"}


class MergeError(Exception):
    pass


def sha512_b64(path):
    digest = hashlib.sha512()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return base64.b64encode(digest.digest()).decode("ascii")


def zip_name(version, arch):
    return "Alstead-Workshop-%s-%s.zip" % (version, arch)


def read_arch_manifest(release_dir, version, arch, seen_urls):
    name = "latest-mac-%s.yml" % arch
    path = os.path.join(release_dir, name)
    if not os.path.isfile(path):
        raise MergeError("%s is missing" % name)
    try:
        document = release_mac_feed.parse_file(path)
    except release_mac_feed.FeedFormatError as error:
        raise MergeError("%s: %s" % (name, error))
    keys = set(document)
    if keys != MANIFEST_KEYS:
        raise MergeError(
            "%s keys are %s; expected %s" % (name, sorted(keys), sorted(MANIFEST_KEYS))
        )
    if document["version"] != version:
        raise MergeError("%s is version %r, not %r" % (name, document["version"], version))
    if not isinstance(document["files"], list) or not isinstance(document["releaseDate"], str):
        raise MergeError("%s has an unexpected shape" % name)

    prefix = "Alstead-Workshop-%s-%s." % (version, arch)
    entries = []
    for entry in document["files"]:
        extra = set(entry) - FILE_KEYS
        if extra or not {"url", "sha512"} <= set(entry):
            raise MergeError("%s has a file entry with keys %s" % (name, sorted(entry)))
        url = entry["url"]
        if not isinstance(url, str) or not isinstance(entry["sha512"], str):
            raise MergeError("%s has a malformed file entry" % name)
        if os.path.basename(url) != url or url in (".", ".."):
            raise MergeError("%s names %r, which is not a file in the release folder" % (name, url))
        if not url.startswith(prefix):
            raise MergeError("%s lists %s, which is not a %s %s file" % (name, url, version, arch))
        if url in seen_urls:
            raise MergeError("%s is listed twice" % url)
        seen_urls.add(url)
        file_path = os.path.join(release_dir, url)
        if not os.path.isfile(file_path):
            raise MergeError("%s lists %s, which is missing" % (name, url))
        size = os.path.getsize(file_path)
        if "size" in entry and size != entry["size"]:
            raise MergeError("size mismatch for %s: manifest %d, file %d" % (url, entry["size"], size))
        if sha512_b64(file_path) != entry["sha512"]:
            raise MergeError("sha512 mismatch for %s" % url)
        if url.endswith(".zip"):
            blockmap = file_path + ".blockmap"
            if not os.path.isfile(blockmap) or os.path.getsize(blockmap) == 0:
                raise MergeError("missing or empty blockmap for %s" % url)
        entries.append(dict(entry))
        print("ok %s %d" % (url, size))

    expected_zip = zip_name(version, arch)
    zips = [entry for entry in entries if entry["url"].endswith(".zip")]
    if [entry["url"] for entry in zips] != [expected_zip]:
        raise MergeError("%s must list exactly one zip, %s" % (name, expected_zip))
    if document["path"] != expected_zip or document["sha512"] != zips[0]["sha512"]:
        raise MergeError("%s path/sha512 do not describe %s" % (name, expected_zip))
    return document, entries


def merge(release_dir, version, notes):
    notes = notes.strip()
    if not notes:
        raise MergeError("release notes are empty")
    output = os.path.join(release_dir, "latest-mac.yml")
    if os.path.exists(output):
        raise MergeError("%s already exists; refusing to overwrite it" % output)

    seen_urls = set()
    documents = {}
    files = []
    for arch in ARCHES:
        document, entries = read_arch_manifest(release_dir, version, arch, seen_urls)
        documents[arch] = document
        files.extend(entries)

    primary_zip = zip_name(version, PRIMARY_ARCH)
    merged = {
        "version": version,
        "files": files,
        "path": primary_zip,
        "sha512": documents[PRIMARY_ARCH]["sha512"],
        "releaseDate": max(document["releaseDate"] for document in documents.values()),
        "releaseNotes": notes,
    }
    text = release_mac_feed.dump(merged)
    if release_mac_feed.parse(text) != merged:
        raise MergeError("the merged manifest does not read back as written")
    temporary = output + ".tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.replace(temporary, output)
    print("wrote latest-mac.yml for %s with %d files" % (version, len(files)))
    return merged


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--release-dir", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--notes-file", required=True, help="UTF-8 file with the release notes")
    args = parser.parse_args(argv)
    try:
        with open(args.notes_file, "r", encoding="utf-8") as handle:
            notes = handle.read()
        merge(args.release_dir, args.version.strip(), notes)
    except (MergeError, OSError, UnicodeDecodeError) as error:
        print("merge failed: %s" % error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
