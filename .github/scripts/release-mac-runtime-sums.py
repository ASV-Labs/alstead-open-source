#!/usr/bin/env python3
"""Write SHA256SUMS for a release's server runtime archives.

usage: release-mac-runtime-sums.py <runtime-dir> <version>

Refuses unless the folder holds exactly this version's darwin-arm64, linux-arm64 and linux-x64
archives. The desktop build bakes the file it writes (ALSTEAD_RELEASE_SHA256SUMS_FILE), so run
it after every archive is final and before the apps are built.
"""

import sys

import release_mac_runtime


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 2:
        print("usage: release-mac-runtime-sums.py <runtime-dir> <version>", file=sys.stderr)
        return 1
    text, problems = release_mac_runtime.write_sums(args[0], args[1])
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems:
        return 1
    sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
