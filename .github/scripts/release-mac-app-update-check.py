#!/usr/bin/env python3
"""Fail unless each shipped zip's app polls the expected self-hosted update feed.

With --expect-none (staging builds) it fails instead if any app carries an update feed at all.

electron-builder writes Contents/Resources/app-update.yml into the app from the build's publish
config. An install reads only that file to find updates, so a build baked with the wrong provider
(for example the private GitHub repository) can never update. This reads the file straight out
of each zip and requires `provider: generic` and the exact feed URL.
"""

import argparse
import re
import sys
import zipfile

import release_mac_feed

# Only the outer app: nested helper apps live below Contents/ and never carry app-update.yml.
APP_UPDATE_MEMBER = re.compile(r"^([^/]+\.app)/Contents/Resources/app-update\.yml$")
APP_INFO_PLIST = re.compile(r"^[^/]+\.app/Contents/Info\.plist$")


class CheckError(Exception):
    pass


def read_app_update(zip_path):
    try:
        archive = zipfile.ZipFile(zip_path)
    except (OSError, zipfile.BadZipFile) as error:
        raise CheckError("cannot open %s: %s" % (zip_path, error))
    with archive:
        members = [name for name in archive.namelist() if APP_UPDATE_MEMBER.match(name)]
        if not members:
            raise CheckError("%s has no <app>/Contents/Resources/app-update.yml" % zip_path)
        if len(members) > 1:
            raise CheckError("%s has more than one app-update.yml: %s" % (zip_path, ", ".join(members)))
        text = archive.read(members[0]).decode("utf-8")
    try:
        return members[0], release_mac_feed.parse(text)
    except release_mac_feed.FeedFormatError as error:
        raise CheckError("%s %s: %s" % (zip_path, members[0], error))


def check(zip_path, expected_url):
    member, config = read_app_update(zip_path)
    provider = config.get("provider")
    url = config.get("url")
    if provider != "generic":
        raise CheckError("%s: %s has provider %r, not 'generic'" % (zip_path, member, provider))
    if url != expected_url:
        raise CheckError("%s: %s has url %r, not %r" % (zip_path, member, url, expected_url))
    channel = config.get("channel")
    if channel not in (None, "latest"):
        raise CheckError("%s: %s follows channel %r, not latest" % (zip_path, member, channel))
    print("%s: %s polls %s" % (zip_path, member, url))


def check_none(zip_path):
    try:
        archive = zipfile.ZipFile(zip_path)
    except (OSError, zipfile.BadZipFile) as error:
        raise CheckError("cannot open %s: %s" % (zip_path, error))
    with archive:
        names = archive.namelist()
    if not any(APP_INFO_PLIST.match(name) for name in names):
        raise CheckError("%s holds no <app>/Contents/Info.plist, so it is not an app" % zip_path)
    members = [name for name in names if APP_UPDATE_MEMBER.match(name)]
    if members:
        raise CheckError("%s: %s bakes in an update feed; this build must have none" % (zip_path, members[0]))
    print("%s: no update feed" % zip_path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    expectation = parser.add_mutually_exclusive_group(required=True)
    expectation.add_argument("--expect-url")
    expectation.add_argument("--expect-none", action="store_true")
    parser.add_argument("zips", nargs="+")
    args = parser.parse_args(argv)
    if args.expect_none:
        status = 0
        for zip_path in args.zips:
            try:
                check_none(zip_path)
            except CheckError as error:
                print(str(error), file=sys.stderr)
                status = 1
        return status
    expected = args.expect_url.strip()
    if not expected.startswith("https://") or not expected.endswith("/"):
        print("--expect-url must be an https URL ending in /, got %r" % expected, file=sys.stderr)
        return 1
    status = 0
    for zip_path in args.zips:
        try:
            check(zip_path, expected)
        except (CheckError, UnicodeDecodeError) as error:
            print(str(error), file=sys.stderr)
            status = 1
    return status


if __name__ == "__main__":
    sys.exit(main())
