"""Tests for the staging channel of the macOS release scripts.

Run with: python3 -m unittest discover -s .github/scripts -p 'test_release_mac_*.py'
"""

import io
import json
import os
from contextlib import redirect_stderr, redirect_stdout
import tempfile
import unittest
from unittest import mock

from test_release_mac_feed import VERSION, app_zip, load, quiet
from test_release_mac_runtime import (
    OTHER_PUBLIC_KEY,
    SIGNING_PUBLIC_KEY,
    runtime_build,
    runtime_sums,
    sign_runtime,
)

app_update_check = load("release-mac-app-update-check")
stage_staging = load("release-mac-stage-staging")
draft_release = load("release-mac-draft-release")
version_guard = load("release-mac-version-guard")

ARCHES = ("arm64", "x64")
SUFFIXES = (".zip", ".dmg", ".zip.blockmap", ".dmg.blockmap")


def staging_build(root, version=VERSION, manifests=False):
    """A release folder as release-mac-build.sh leaves it when UPDATE_FEED_URL is empty."""
    for arch in ARCHES:
        base = "Alstead-Workshop-%s-%s" % (version, arch)
        for suffix in SUFFIXES:
            with open(os.path.join(root, base + suffix), "wb") as handle:
                handle.write(b"x" * 16)
        if manifests:
            with open(os.path.join(root, "latest-mac-%s.yml" % arch), "w", encoding="utf-8") as handle:
                handle.write("version: %s\n" % version)


class ExpectNoFeedTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.zip = os.path.join(self.temporary.name, "Alstead-Workshop-%s-arm64.zip" % VERSION)

    def tearDown(self):
        self.temporary.cleanup()

    def run_check(self, *zips):
        return quiet(app_update_check.main, ["--expect-none"] + list(zips or [self.zip]))

    def test_accepts_an_app_without_a_feed(self):
        # app_zip always adds a nested helper's app-update.yml; only the outer app counts.
        app_zip(self.zip, None)
        self.assertEqual(self.run_check(), 0)

    def test_refuses_any_baked_feed(self):
        for text in (
            "provider: generic\nurl: https://alstead.asv-labs.com/workshop-updates/\n",
            "provider: github\nowner: ASV-Labs\nrepo: alstead-workshop\n",
        ):
            with self.subTest(text=text):
                app_zip(self.zip, text)
                self.assertEqual(self.run_check(), 1)

    def test_refuses_a_zip_without_an_app(self):
        import zipfile

        with zipfile.ZipFile(self.zip, "w") as archive:
            archive.writestr("README.txt", "not an app")
        self.assertEqual(self.run_check(), 1)

    def test_needs_exactly_one_expectation(self):
        app_zip(self.zip, None)
        with self.assertRaises(SystemExit):
            quiet(app_update_check.main, [self.zip])
        with self.assertRaises(SystemExit):
            quiet(
                app_update_check.main,
                ["--expect-none", "--expect-url", "https://alstead.asv-labs.com/workshop-updates/", self.zip],
            )


class StageStagingTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = self.temporary.name

    def tearDown(self):
        self.temporary.cleanup()

    def stage(self, signed="true"):
        with mock.patch.dict(os.environ, {"SIGNED": signed}):
            return quiet(stage_staging.main, [self.root, VERSION])

    def test_marks_every_file_of_both_arches(self):
        staging_build(self.root)
        self.assertEqual(self.stage(), 0)
        expected = sorted(
            "Alstead-Workshop-%s-%s-staging%s" % (VERSION, arch, suffix) for arch in ARCHES for suffix in SUFFIXES
        )
        self.assertEqual(sorted(os.listdir(self.root)), expected)

    def test_unsigned_staging_says_so(self):
        staging_build(self.root)
        self.assertEqual(self.stage(signed="false"), 0)
        self.assertTrue(all("-UNSIGNED-staging." in name for name in os.listdir(self.root)))

    def test_refuses_a_build_that_made_a_feed(self):
        staging_build(self.root, manifests=True)
        self.assertEqual(self.stage(), 1)
        # Nothing was renamed, so the evidence is left as the build wrote it.
        self.assertIn("Alstead-Workshop-%s-arm64.zip" % VERSION, os.listdir(self.root))

    def test_refuses_a_missing_arch(self):
        staging_build(self.root)
        os.remove(os.path.join(self.root, "Alstead-Workshop-%s-x64.zip" % VERSION))
        self.assertEqual(self.stage(), 1)


class DraftReleaseChannelTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = self.temporary.name

    def tearDown(self):
        self.temporary.cleanup()

    def draft(self, runtime_dir=None, **env):
        base = {
            "RELEASE_MAC_DRY_RUN": "1",
            "GITHUB_SHA": "57d28ba96626099971aa32c7b778ed6046ed15de",
            "GITHUB_REPOSITORY": "ASV-Labs/alstead-workshop",
        }
        base.update(env)
        out = io.StringIO()
        with mock.patch.dict(os.environ, base, clear=False):
            argv = ["release-mac-draft-release.py", self.root] + ([runtime_dir] if runtime_dir else [])
            with mock.patch("sys.argv", argv):
                with redirect_stdout(out), redirect_stderr(io.StringIO()):
                    status = draft_release.main()
        self.output = out.getvalue()
        return status

    def staging_env(self):
        return {
            "RELEASE_MAC_CHANNEL": "staging",
            "RELEASE_VERSION": VERSION,
            "GITHUB_REF_TYPE": "branch",
            "GITHUB_REF": "refs/heads/claude/x2-staging-build-20261107",
            "GITHUB_REF_NAME": "claude/x2-staging-build-20261107",
        }

    def test_staging_drafts_off_a_branch_once_marked(self):
        staging_build(self.root)
        self.assertEqual(self.draft(**self.staging_env()), 1)  # not marked yet
        with mock.patch.dict(os.environ, {"SIGNED": "true"}):
            quiet(stage_staging.main, [self.root, VERSION])
        self.assertEqual(self.draft(**self.staging_env()), 0)
        # 2 arches x dmg, zip and both blockmaps, under a tag no workshop-v* push trigger matches.
        self.assertEqual(self.output.strip(), "dry run would draft workshop-staging-v%s with 8 files" % VERSION)
        self.assertFalse(draft_release.STAGING_TAG.startswith("workshop-v"))

    def test_staging_refuses_any_feed_manifest(self):
        staging_build(self.root)
        with mock.patch.dict(os.environ, {"SIGNED": "true"}):
            quiet(stage_staging.main, [self.root, VERSION])
        with open(os.path.join(self.root, "latest-mac.yml"), "w", encoding="utf-8") as handle:
            handle.write("version: %s\n" % VERSION)
        self.assertEqual(self.draft(**self.staging_env()), 1)

    def production_release(self):
        staging_build(self.root)
        with open(os.path.join(self.root, "latest-mac.yml"), "w", encoding="utf-8") as handle:
            handle.write("version: %s\n" % VERSION)
        self.runtime = self.runtime_folder()

    def runtime_folder(self):
        runtime = tempfile.TemporaryDirectory()
        self.addCleanup(runtime.cleanup)
        runtime_build(runtime.name)
        quiet(runtime_sums.main, [runtime.name, VERSION])
        sign_runtime(runtime.name)
        return runtime.name

    def test_production_drafts_from_a_workshop_tag(self):
        self.production_release()
        env = {
            "RELEASE_MAC_CHANNEL": "production",
            "RELEASE_VERSION": VERSION,
            "GITHUB_REF_TYPE": "tag",
            "GITHUB_REF": "refs/tags/workshop-v%s" % VERSION,
            "GITHUB_REF_NAME": "workshop-v%s" % VERSION,
            "ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY": SIGNING_PUBLIC_KEY,
        }
        # A production draft without the server runtime archives is refused.
        self.assertEqual(self.draft(**env), 1)
        # 9 app files, then three runtime archives, their SHA256SUMS and its signature.
        self.assertEqual(self.draft(runtime_dir=self.runtime, **env), 0)
        self.assertIn("workshop-v%s with 14 files" % VERSION, self.output)

    def test_production_refuses_sums_not_signed_by_the_baked_key(self):
        self.production_release()
        env = {
            "RELEASE_MAC_CHANNEL": "production",
            "RELEASE_VERSION": VERSION,
            "GITHUB_REF_TYPE": "tag",
            "GITHUB_REF": "refs/tags/workshop-v%s" % VERSION,
            "GITHUB_REF_NAME": "workshop-v%s" % VERSION,
        }
        # No key to check the signature with.
        self.assertEqual(self.draft(runtime_dir=self.runtime, **env), 1)
        env["ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY"] = OTHER_PUBLIC_KEY
        self.assertEqual(self.draft(runtime_dir=self.runtime, **env), 1)
        env["ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY"] = SIGNING_PUBLIC_KEY
        os.remove(os.path.join(self.runtime, "SHA256SUMS.sig"))
        self.assertEqual(self.draft(runtime_dir=self.runtime, **env), 1)

    def test_production_still_needs_a_workshop_tag(self):
        # A complete production release folder, so only the ref check can refuse it.
        self.production_release()
        env = self.staging_env()
        env["RELEASE_MAC_CHANNEL"] = "production"
        self.assertEqual(self.draft(runtime_dir=self.runtime, **env), 1)

    def test_staging_never_attaches_runtime_archives(self):
        staging_build(self.root)
        with mock.patch.dict(os.environ, {"SIGNED": "true"}):
            quiet(stage_staging.main, [self.root, VERSION])
        runtime = self.runtime_folder()
        self.assertEqual(self.draft(runtime_dir=runtime, **self.staging_env()), 1)
        # Nor may a runtime archive ride along inside the app folder.
        os.rename(os.path.join(runtime, "SHA256SUMS"), os.path.join(self.root, "SHA256SUMS"))
        self.assertEqual(self.draft(**self.staging_env()), 1)


class VersionGuardChannelTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.package = os.path.join(self.temporary.name, "package.json")
        with open(self.package, "w", encoding="utf-8") as handle:
            json.dump({"version": VERSION}, handle)

    def tearDown(self):
        self.temporary.cleanup()

    def guard(self, *args):
        with mock.patch("sys.argv", ["release-mac-version-guard.py", "--package", self.package] + list(args)):
            return quiet(version_guard.main)

    def test_staging_takes_the_package_version_off_a_branch(self):
        self.assertEqual(self.guard("--tag", "claude/x2", "--ref-type", "branch", "--channel", "staging"), 0)

    def test_production_refuses_a_branch(self):
        self.assertEqual(self.guard("--tag", "claude/x2", "--ref-type", "branch"), 1)


if __name__ == "__main__":
    unittest.main()
