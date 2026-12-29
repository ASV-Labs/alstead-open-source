"""Tests for the macOS release feed scripts.

Run with: python3 -m unittest discover -s .github/scripts -p 'test_release_mac_*.py'
"""

import base64
import hashlib
import importlib.util
import io
import os
import sys
import tempfile
import unittest
import zipfile
from contextlib import redirect_stderr, redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import release_mac_feed  # noqa: E402


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), os.path.join(HERE, name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


merge_feed = load("release-mac-merge-feed")
app_update_check = load("release-mac-app-update-check")
assert_artifacts = load("release-mac-assert-artifacts")
name_unsigned = load("release-mac-name-unsigned")

VERSION = "1.1.10"
FEED = "https://alstead.asv-labs.com/workshop-updates/"


def sha512(data):
    return base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")


def quiet(function, *args, **kwargs):
    with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
        return function(*args, **kwargs)


class Release:
    """A fake release folder laid out the way release-mac-build.sh leaves it."""

    def __init__(self, root, version=VERSION):
        self.root = root
        self.version = version
        self.contents = {}
        for arch in ("arm64", "x64"):
            base = "Alstead-Workshop-%s-%s" % (version, arch)
            for suffix in (".zip", ".dmg", ".zip.blockmap", ".dmg.blockmap"):
                self.write(base + suffix, ("%s%s" % (arch, suffix)).encode() * 64)
            self.write_manifest(arch)

    def write(self, name, data):
        self.contents[name] = data
        with open(os.path.join(self.root, name), "wb") as handle:
            handle.write(data)

    def entry(self, name, blockmap_size=None):
        data = self.contents[name]
        lines = "  - url: %s\n    sha512: %s\n    size: %d\n" % (name, sha512(data), len(data))
        if blockmap_size is not None:
            lines += "    blockMapSize: %d\n" % blockmap_size
        return lines

    def write_manifest(self, arch, version=None, files=None, release_date="2026-11-07T10:00:00.000Z"):
        base = "Alstead-Workshop-%s-%s" % (self.version, arch)
        zip_name = base + ".zip"
        body = files if files is not None else self.entry(zip_name, 123) + self.entry(base + ".dmg")
        # The exact shape js-yaml 4 dumps for electron-builder (lineWidth 8000).
        text = "version: %s\nfiles:\n%spath: %s\nsha512: %s\nreleaseDate: '%s'\n" % (
            version or self.version,
            body,
            zip_name,
            sha512(self.contents[zip_name]),
            release_date,
        )
        with open(os.path.join(self.root, "latest-mac-%s.yml" % arch), "w", encoding="utf-8") as handle:
            handle.write(text)


class FeedYamlTest(unittest.TestCase):
    def test_reads_electron_builder_output(self):
        document = release_mac_feed.parse(
            "version: 1.1.10\nfiles:\n  - url: a.zip\n    sha512: +ab/c==\n    size: 12\n"
            "    blockMapSize: 3\n  - url: a.dmg\n    sha512: Zm9v\n    size: 4\n"
            "path: a.zip\nsha512: +ab/c==\nreleaseDate: '2026-11-07T21:28:25.085Z'\n"
        )
        self.assertEqual(document["version"], "1.1.10")
        self.assertEqual(document["files"][0], {"url": "a.zip", "sha512": "+ab/c==", "size": 12, "blockMapSize": 3})
        self.assertEqual(document["releaseDate"], "2026-11-07T21:28:25.085Z")

    def test_refuses_unexpected_yaml(self):
        for text in (
            "releaseNotes: |\n  multi\n",
            "version: 1\nversion: 2\n",
            "files:\n  - url: a\n      deep: x\n",
            "files:\n",
            "size: '12'\n",
            "a: b: c\n",
        ):
            with self.subTest(text=text):
                with self.assertRaises(release_mac_feed.FeedFormatError):
                    release_mac_feed.parse(text)

    def test_round_trips_awkward_notes(self):
        document = {
            "version": "1.1.10",
            "files": [{"url": "a.zip", "sha512": "x", "size": 1}],
            "releaseNotes": "Line one: with colon\n- 'quoted' \"double\" # hash\né \x85\ttab",
        }
        text = release_mac_feed.dump(document)
        self.assertEqual(release_mac_feed.parse(text), document)
        try:
            import yaml
        except ImportError:  # the runner has no PyYAML; the round trip above still holds
            return
        self.assertEqual(yaml.safe_load(text), document)


    def test_writes_plain_only_where_the_type_cannot_change(self):
        values = ["1.1.10", "1.10", "123", "1e5", "yes", "Off", "null", "2026-11-07", "0x1f", ".inf",
                  "+abc/def==", "abc/def==", "Alstead-Workshop-1.1.10-arm64.zip", "", "a b"]
        document = {"k%d" % index: value for index, value in enumerate(values)}
        text = release_mac_feed.dump(document)
        self.assertIn("k0: 1.1.10\n", text)
        self.assertIn("k12: Alstead-Workshop-1.1.10-arm64.zip\n", text)
        self.assertEqual(release_mac_feed.parse(text), document)
        try:
            import yaml
        except ImportError:
            return
        self.assertEqual(yaml.safe_load(text), document)


class MergeFeedTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = self.temporary.name
        self.release = Release(self.root)

    def tearDown(self):
        self.temporary.cleanup()

    def merge(self, notes="Two arches.\n\nThe feed is generic."):
        return quiet(merge_feed.merge, self.root, VERSION, notes)

    def test_merges_both_arches_onto_the_arm64_zip(self):
        self.release.write_manifest("x64", release_date="2026-11-07T11:00:00.000Z")
        merged = self.merge()
        written = release_mac_feed.parse_file(os.path.join(self.root, "latest-mac.yml"))
        self.assertEqual(written, merged)
        self.assertEqual(list(written), ["version", "files", "path", "sha512", "releaseDate", "releaseNotes"])
        self.assertEqual(
            [entry["url"] for entry in written["files"]],
            [
                "Alstead-Workshop-1.1.10-arm64.zip",
                "Alstead-Workshop-1.1.10-arm64.dmg",
                "Alstead-Workshop-1.1.10-x64.zip",
                "Alstead-Workshop-1.1.10-x64.dmg",
            ],
        )
        self.assertEqual(written["path"], "Alstead-Workshop-1.1.10-arm64.zip")
        self.assertEqual(written["sha512"], sha512(self.release.contents["Alstead-Workshop-1.1.10-arm64.zip"]))
        self.assertEqual(written["files"][0]["blockMapSize"], 123)
        self.assertEqual(written["releaseDate"], "2026-11-07T11:00:00.000Z")
        self.assertEqual(written["releaseNotes"], "Two arches.\n\nThe feed is generic.")
        self.assertEqual(quiet(assert_artifacts.check, self.root, VERSION), [])

    def assertRefuses(self, fragment, notes="Notes"):
        with self.assertRaises(merge_feed.MergeError) as raised:
            self.merge(notes)
        self.assertIn(fragment, str(raised.exception))
        self.assertFalse(os.path.exists(os.path.join(self.root, "latest-mac.yml")))

    def test_refuses_a_changed_zip(self):
        self.release.write("Alstead-Workshop-1.1.10-x64.zip", b"rebuilt" * 64)
        self.assertRefuses("mismatch for Alstead-Workshop-1.1.10-x64.zip")

    def test_refuses_a_changed_dmg(self):
        # CI does not re-sign DMGs after electron-builder hashes them, so their hash must hold too.
        dmg = "Alstead-Workshop-1.1.10-arm64.dmg"
        self.release.write(dmg, self.release.contents[dmg][:-1] + b"!")
        self.assertRefuses("sha512 mismatch for %s" % dmg)

    def test_refuses_a_wrong_version(self):
        self.release.write_manifest("x64", version="1.1.9")
        self.assertRefuses("version '1.1.9'")

    def test_refuses_a_missing_x64_manifest(self):
        os.remove(os.path.join(self.root, "latest-mac-x64.yml"))
        self.assertRefuses("latest-mac-x64.yml is missing")

    def test_refuses_a_missing_blockmap(self):
        os.remove(os.path.join(self.root, "Alstead-Workshop-1.1.10-x64.zip.blockmap"))
        self.assertRefuses("blockmap for Alstead-Workshop-1.1.10-x64.zip")

    def test_refuses_a_manifest_without_its_zip(self):
        self.release.write_manifest("x64", files=self.release.entry("Alstead-Workshop-1.1.10-x64.dmg"))
        self.assertRefuses("exactly one zip")

    def test_refuses_another_arch_in_a_manifest(self):
        self.release.write_manifest(
            "x64",
            files=self.release.entry("Alstead-Workshop-1.1.10-x64.zip")
            + self.release.entry("Alstead-Workshop-1.1.10-arm64.dmg"),
        )
        self.assertRefuses("not a 1.1.10 x64 file")

    def test_refuses_empty_notes_and_an_existing_manifest(self):
        self.assertRefuses("release notes are empty", notes=" \n")
        with open(os.path.join(self.root, "latest-mac.yml"), "w") as handle:
            handle.write("version: 1.1.10\n")
        with self.assertRaises(merge_feed.MergeError):
            self.merge()

    def test_cli_reads_the_notes_file(self):
        notes = os.path.join(self.root, "notes.txt")
        with open(notes, "w", encoding="utf-8") as handle:
            handle.write("From the tag.\n")
        status = quiet(merge_feed.main, ["--release-dir", self.root, "--version", VERSION, "--notes-file", notes])
        self.assertEqual(status, 0)
        self.assertEqual(
            release_mac_feed.parse_file(os.path.join(self.root, "latest-mac.yml"))["releaseNotes"], "From the tag."
        )
        os.remove(os.path.join(self.root, "latest-mac.yml"))
        status = quiet(merge_feed.main, ["--release-dir", self.root, "--version", "1.1.11", "--notes-file", notes])
        self.assertEqual(status, 1)

    def test_assert_artifacts_requires_both_zips_and_the_tag_version(self):
        self.merge()
        self.assertTrue(quiet(assert_artifacts.check, self.root, "1.1.11")[0].startswith("release artifacts missing"))
        manifest = os.path.join(self.root, "latest-mac.yml")
        with open(manifest, encoding="utf-8") as handle:
            text = handle.read()
        with open(manifest, "w", encoding="utf-8") as handle:
            handle.write(text.replace("url: Alstead-Workshop-1.1.10-x64.zip\n", "url: Alstead-Workshop-1.1.10-x64.dmg\n"))
        problems = quiet(assert_artifacts.check, self.root, VERSION)
        self.assertIn("latest-mac.yml does not list Alstead-Workshop-1.1.10-x64.zip exactly once", problems)

    def test_unsigned_names_cover_both_arches(self):
        self.merge()
        self.assertEqual(self.run_unsigned(), 0)
        written = release_mac_feed.parse_file(os.path.join(self.root, "latest-mac.yml"))
        self.assertEqual(written["path"], "Alstead-Workshop-1.1.10-arm64-UNSIGNED.zip")
        for entry in written["files"]:
            self.assertIn("-UNSIGNED.", entry["url"])
            self.assertTrue(os.path.isfile(os.path.join(self.root, entry["url"])))
        x64 = release_mac_feed.parse_file(os.path.join(self.root, "latest-mac-x64.yml"))
        self.assertEqual(x64["path"], "Alstead-Workshop-1.1.10-x64-UNSIGNED.zip")
        self.assertTrue(os.path.isfile(os.path.join(self.root, "Alstead-Workshop-1.1.10-x64-UNSIGNED.zip.blockmap")))

    def run_unsigned(self):
        argv = sys.argv
        sys.argv = ["release-mac-name-unsigned.py", self.root, VERSION]
        try:
            return quiet(name_unsigned.main)
        finally:
            sys.argv = argv


def app_zip(path, app_update, app="Alstead Workshop.app", extra=()):
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(app + "/Contents/Info.plist", "<plist/>")
        if app_update is not None:
            archive.writestr(app + "/Contents/Resources/app-update.yml", app_update)
        archive.writestr(app + "/Contents/Frameworks/Helper.app/Contents/Resources/app-update.yml", "provider: github\n")
        archive.writestr("__MACOSX/" + app + "/Contents/Resources/._app-update.yml", "\x00")
        for name, data in extra:
            archive.writestr(name, data)


class AppUpdateCheckTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.zip = os.path.join(self.temporary.name, "Alstead-Workshop-1.1.10-x64.zip")

    def tearDown(self):
        self.temporary.cleanup()

    def run_check(self, *zips, expect=FEED):
        return quiet(app_update_check.main, ["--expect-url", expect] + list(zips or [self.zip]))

    def test_accepts_the_generic_alstead_feed(self):
        app_zip(self.zip, "provider: generic\nurl: %s\nupdaterCacheDirName: alstead-workshop-desktop-updater\n" % FEED)
        self.assertEqual(self.run_check(), 0)

    def test_refuses_the_github_provider(self):
        # What workshop-v1.1.9's CI build shipped.
        app_zip(self.zip, "owner: ASV-Labs\nrepo: alstead-workshop\nprovider: github\nreleaseType: release\n")
        self.assertEqual(self.run_check(), 1)

    def test_refuses_another_url_or_channel(self):
        for text in (
            "provider: generic\nurl: https://alstead.asv-labs.com/workshop-staging/\n",
            "provider: generic\nurl: https://alstead.asv-labs.com/workshop-updates\n",
            "provider: generic\nurl: %s\nchannel: nightly\n" % FEED,
        ):
            with self.subTest(text=text):
                app_zip(self.zip, text)
                self.assertEqual(self.run_check(), 1)

    def test_refuses_a_missing_or_doubled_app_update(self):
        app_zip(self.zip, None)
        self.assertEqual(self.run_check(), 1)
        app_zip(
            self.zip,
            "provider: generic\nurl: %s\n" % FEED,
            extra=[("Other.app/Contents/Resources/app-update.yml", "provider: generic\nurl: %s\n" % FEED)],
        )
        self.assertEqual(self.run_check(), 1)

    def test_checks_every_zip(self):
        good = os.path.join(self.temporary.name, "good.zip")
        app_zip(good, "provider: generic\nurl: %s\n" % FEED)
        app_zip(self.zip, "provider: github\nowner: ASV-Labs\nrepo: alstead-workshop\n")
        self.assertEqual(self.run_check(good, self.zip), 1)
        self.assertEqual(self.run_check(good, good), 0)

    def test_refuses_an_unusable_expected_url(self):
        app_zip(self.zip, "provider: generic\nurl: %s\n" % FEED)
        self.assertEqual(self.run_check(expect=""), 1)
        self.assertEqual(self.run_check(expect="http://alstead.asv-labs.com/workshop-updates/"), 1)


if __name__ == "__main__":
    unittest.main()
