#!/usr/bin/env python3
"""Fail unless a workshop-v tag matches apps/desktop/package.json.

Prints the version on stdout. Diagnostics go to stderr.
"""

import argparse
import json
import sys

PREFIX = "workshop-v"


def fail(message):
    print(message, file=sys.stderr)
    return 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--tag", required=True)
    parser.add_argument("--ref-type", required=True)
    parser.add_argument("--channel", default="production")
    parser.add_argument("--package", required=True)
    args = parser.parse_args()

    # A staging build is cut by a manual run off any ref, so there is no
    # workshop-v tag to match. Take the version straight from package.json.
    if args.channel == "staging":
        with open(args.package, "r", encoding="utf-8") as handle:
            package_json = json.load(handle)
        package_version = package_json.get("version")
        if not isinstance(package_version, str) or not package_version.strip():
            return fail("%s version must be a non-empty string" % (args.package,))
        print(package_version.strip())
        return 0

    tag = args.tag.strip()
    if args.ref_type != "tag":
        return fail("ref type is %r; a workshop release must be built from a tag" % (args.ref_type,))
    if not tag.startswith(PREFIX) or tag == PREFIX:
        return fail("tag %r does not match workshop-v*" % (tag,))
    tag_version = tag[len(PREFIX) :]
    if not tag_version or any(character.isspace() for character in tag_version):
        return fail("tag %r has an empty or whitespace version" % (tag,))
    if "/" in tag_version or ".." in tag_version:
        return fail("tag %r is not a single version" % (tag,))

    with open(args.package, "r", encoding="utf-8") as handle:
        package_json = json.load(handle)
    package_version = package_json.get("version")
    if not isinstance(package_version, str) or not package_version.strip():
        return fail("%s version must be a non-empty string" % (args.package,))
    if tag_version != package_version:
        return fail(
            "tag version %r does not equal %s version %r"
            % (tag_version, args.package, package_version)
        )

    print(package_version)
    return 0


if __name__ == "__main__":
    sys.exit(main())
