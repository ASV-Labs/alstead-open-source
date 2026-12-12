#!/usr/bin/env python3
"""Fail unless a packaged macOS app contains the licence files.

Accepts a .app bundle or a zip that contains one. Nested helper apps are ignored.
"""

import os
import sys
import tempfile
import zipfile

REQUIRED = (
    "LICENSE.txt",
    "THIRD-PARTY-NOTICES.txt",
    "third-party-licenses.json",
)


def fail(message):
    print(message, file=sys.stderr)
    return 1


def outer_apps(root):
    found = []
    for current, dirnames, _filenames in os.walk(root):
        apps = [name for name in dirnames if name.endswith(".app")]
        for name in apps:
            found.append(os.path.join(current, name))
        dirnames[:] = [name for name in dirnames if not name.endswith(".app")]
    return found


def check_app(app_path):
    resources = os.path.join(app_path, "Contents", "Resources")
    missing = []
    for name in REQUIRED:
        path = os.path.join(resources, name)
        if not os.path.isfile(path) or os.path.getsize(path) == 0:
            missing.append(name)
    if missing:
        return fail("%s is missing non-empty %s" % (app_path, ", ".join(missing)))
    print("licence files present in %s" % app_path)
    return 0


def check_root(root):
    apps = outer_apps(root)
    if not apps:
        return fail("no .app bundle found under %s" % root)
    status = 0
    for app_path in apps:
        status = check_app(app_path) or status
    return status


def main():
    if len(sys.argv) != 2:
        return fail("usage: release-mac-licence-check.py <app-or-zip>")
    target = sys.argv[1]
    if not os.path.exists(target):
        return fail("licence check target does not exist: %s" % target)
    if target.endswith(".app") and os.path.isdir(target):
        return check_app(target)
    if target.endswith(".zip") and os.path.isfile(target):
        try:
            archive = zipfile.ZipFile(target)
        except zipfile.BadZipFile as error:
            return fail("not a zip file: %s (%s)" % (target, error))
        with archive, tempfile.TemporaryDirectory(prefix="workshop-licence-") as temporary:
            archive.extractall(temporary)
            return check_root(temporary)
    if os.path.isdir(target):
        return check_root(target)
    return fail("expected a .app directory or a .zip file, got %s" % target)


if __name__ == "__main__":
    sys.exit(main())
