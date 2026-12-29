"""Tests for the server runtime archives a production macOS release ships.

Run with: python3 -m unittest discover -s .github/scripts -p 'test_release_mac_*.py'
"""

import base64
import hashlib
import os
import tempfile
import unittest
from unittest import mock

from test_release_mac_feed import VERSION, load, quiet

import release_mac_runtime
import release_mac_signing

runtime_sums = load("release-mac-runtime-sums")
runtime_signing = load("release-mac-runtime-signing")

# RFC 8032 section 7.1, tests 1 to 3: (secret, public, message, signature), all hex.
RFC8032_VECTORS = (
    (
        "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
        "",
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    ),
    (
        "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
        "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
        "72",
        "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
    ),
    (
        "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
        "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
        "af82",
        "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
    ),
)


def private_key_pem(seed_hex):
    """A PKCS#8 PEM Ed25519 key, as `openssl genpkey -algorithm ed25519` writes one."""
    der = bytes.fromhex("302e020100300506032b657004220420" + seed_hex)
    return "-----BEGIN PRIVATE KEY-----\n%s\n-----END PRIVATE KEY-----\n" % base64.b64encode(der).decode()


SIGNING_KEY = private_key_pem(RFC8032_VECTORS[0][0])
SIGNING_PUBLIC_KEY = release_mac_signing.public_key_text(bytes.fromhex(RFC8032_VECTORS[0][1]))
OTHER_PUBLIC_KEY = release_mac_signing.public_key_text(bytes.fromhex(RFC8032_VECTORS[1][1]))


def sign_runtime(root, key=SIGNING_KEY, expected=SIGNING_PUBLIC_KEY):
    """Run the signing step the release workflow runs after SHA256SUMS is written."""
    with mock.patch.dict(os.environ, {"WORKSHOP_RUNTIME_SIGNING_KEY": key}):
        return quiet(runtime_signing.main, ["sign", root, expected])


def runtime_build(root, version=VERSION, platforms=release_mac_runtime.RUNTIME_PLATFORMS):
    """A runtime folder as the release workflow leaves it before SHA256SUMS is written."""
    for platform in platforms:
        with open(os.path.join(root, "alstead-%s-%s.tar.gz" % (version, platform)), "wb") as handle:
            handle.write(("archive for %s" % platform).encode("ascii"))


class RuntimeSumsTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = self.temporary.name

    def tearDown(self):
        self.temporary.cleanup()

    def sums(self):
        with open(os.path.join(self.root, "SHA256SUMS"), "r", encoding="ascii") as handle:
            return handle.read()

    def test_writes_one_sha256sum_line_per_platform(self):
        runtime_build(self.root)
        self.assertEqual(quiet(runtime_sums.main, [self.root, VERSION]), 0)
        expected = "".join(
            "%s  alstead-%s-%s.tar.gz\n"
            % (hashlib.sha256(("archive for %s" % platform).encode("ascii")).hexdigest(), VERSION, platform)
            for platform in sorted(release_mac_runtime.RUNTIME_PLATFORMS)
        )
        self.assertEqual(self.sums(), expected)
        sign_runtime(self.root)
        self.assertEqual(release_mac_runtime.verify_sums(self.root, VERSION, SIGNING_PUBLIC_KEY), [])

    def test_refuses_a_missing_platform_or_another_version(self):
        runtime_build(self.root, platforms=("darwin-arm64", "linux-x64"))
        self.assertEqual(quiet(runtime_sums.main, [self.root, VERSION]), 1)
        self.assertFalse(os.path.exists(os.path.join(self.root, "SHA256SUMS")))
        runtime_build(self.root, platforms=("linux-arm64",))
        runtime_build(self.root, version="1.1.9", platforms=("linux-x64",))
        self.assertEqual(quiet(runtime_sums.main, [self.root, VERSION]), 1)

    def test_verify_refuses_archives_changed_after_the_sums_were_written(self):
        runtime_build(self.root)
        quiet(runtime_sums.main, [self.root, VERSION])
        with open(os.path.join(self.root, "alstead-%s-linux-arm64.tar.gz" % VERSION), "ab") as handle:
            handle.write(b"tampered")
        problems = release_mac_runtime.verify_sums(self.root, VERSION)
        self.assertEqual(problems, ["alstead-%s-linux-arm64.tar.gz does not match its SHA256SUMS entry" % VERSION])

    def test_verify_refuses_missing_or_partial_sums(self):
        runtime_build(self.root)
        self.assertIn("SHA256SUMS is missing", release_mac_runtime.verify_sums(self.root, VERSION)[0])
        quiet(runtime_sums.main, [self.root, VERSION])
        lines = self.sums().splitlines(keepends=True)
        with open(os.path.join(self.root, "SHA256SUMS"), "w", encoding="ascii") as handle:
            handle.write("".join(lines[:-1]))
        self.assertIn("SHA256SUMS lists", release_mac_runtime.verify_sums(self.root, VERSION)[0])
        with open(os.path.join(self.root, "SHA256SUMS"), "w", encoding="ascii") as handle:
            handle.write("not a checksum\n")
        self.assertIn("is not '<sha256>  <file>'", release_mac_runtime.verify_sums(self.root, VERSION)[0])

    def test_publishes_the_archives_their_sums_and_its_signature(self):
        names = [os.path.basename(path) for path in release_mac_runtime.publish_paths(self.root, VERSION)]
        self.assertEqual(
            names,
            [
                "alstead-%s-darwin-arm64.tar.gz" % VERSION,
                "alstead-%s-linux-arm64.tar.gz" % VERSION,
                "alstead-%s-linux-x64.tar.gz" % VERSION,
                "SHA256SUMS",
                "SHA256SUMS.sig",
            ],
        )


class Ed25519Test(unittest.TestCase):
    def test_matches_the_rfc_8032_vectors(self):
        for secret, public, message, signature in RFC8032_VECTORS:
            seed, message = bytes.fromhex(secret), bytes.fromhex(message)
            self.assertEqual(release_mac_signing.public_key_of(seed).hex(), public)
            self.assertEqual(release_mac_signing.sign(seed, message).hex(), signature)
            self.assertTrue(release_mac_signing.verify(bytes.fromhex(public), message, bytes.fromhex(signature)))

    def test_rejects_a_changed_message_signature_or_key(self):
        secret, public, message, signature = RFC8032_VECTORS[2]
        public, message, signature = bytes.fromhex(public), bytes.fromhex(message), bytes.fromhex(signature)
        self.assertFalse(release_mac_signing.verify(public, message + b"x", signature))
        self.assertFalse(release_mac_signing.verify(public, message, signature[:-1] + bytes([signature[-1] ^ 1])))
        self.assertFalse(release_mac_signing.verify(bytes.fromhex(RFC8032_VECTORS[0][1]), message, signature))

    def test_reads_the_openssl_key_formats(self):
        self.assertEqual(release_mac_signing.private_key_from_pem(SIGNING_KEY).hex(), RFC8032_VECTORS[0][0])
        self.assertEqual(
            release_mac_signing.public_keys_from_text(" %s,%s " % (SIGNING_PUBLIC_KEY, OTHER_PUBLIC_KEY)),
            [bytes.fromhex(RFC8032_VECTORS[0][1]), bytes.fromhex(RFC8032_VECTORS[1][1])],
        )
        for bad in ("", "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n"):
            with self.assertRaises(release_mac_signing.SigningError):
                release_mac_signing.private_key_from_pem(bad)
        with self.assertRaises(release_mac_signing.SigningError):
            release_mac_signing.public_keys_from_text("not-base64!")


class RuntimeSigningTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = self.temporary.name
        runtime_build(self.root)
        quiet(runtime_sums.main, [self.root, VERSION])

    def tearDown(self):
        self.temporary.cleanup()

    def read(self, name, mode="r"):
        with open(os.path.join(self.root, name), mode) as handle:
            return handle.read()

    def test_prints_the_public_key_builds_bake(self):
        with mock.patch.dict(os.environ, {"WORKSHOP_RUNTIME_SIGNING_KEY": SIGNING_KEY}):
            with mock.patch("sys.stdout") as stdout:
                self.assertEqual(runtime_signing.main(["public-key"]), 0)
        printed = "".join(call.args[0] for call in stdout.write.call_args_list)
        self.assertEqual(printed.strip(), SIGNING_PUBLIC_KEY)
        self.assertNotIn(RFC8032_VECTORS[0][0], printed)

    def test_signs_the_exact_sums_and_publishing_checks_the_signature(self):
        self.assertIn("SHA256SUMS.sig is missing", release_mac_runtime.verify_sums(self.root, VERSION)[0])
        self.assertEqual(sign_runtime(self.root), 0)
        signature = self.read("SHA256SUMS.sig")
        self.assertTrue(signature.endswith("\n"))
        self.assertTrue(
            release_mac_signing.verify(
                bytes.fromhex(RFC8032_VECTORS[0][1]),
                self.read("SHA256SUMS", "rb"),
                base64.b64decode(signature),
            )
        )
        self.assertEqual(release_mac_runtime.verify_sums(self.root, VERSION, SIGNING_PUBLIC_KEY), [])
        self.assertEqual(
            release_mac_runtime.verify_sums(self.root, VERSION, OTHER_PUBLIC_KEY),
            ["SHA256SUMS.sig does not verify with the release signing public key"],
        )

    def test_refuses_a_key_the_servers_do_not_bake(self):
        self.assertEqual(sign_runtime(self.root, expected=OTHER_PUBLIC_KEY), 1)
        self.assertFalse(os.path.exists(os.path.join(self.root, "SHA256SUMS.sig")))

    def test_refuses_without_a_usable_key(self):
        self.assertEqual(sign_runtime(self.root, key=""), 1)
        self.assertEqual(sign_runtime(self.root, key="not a key"), 1)
        self.assertFalse(os.path.exists(os.path.join(self.root, "SHA256SUMS.sig")))

    def test_publishing_refuses_a_malformed_signature(self):
        with open(os.path.join(self.root, "SHA256SUMS.sig"), "w", encoding="ascii") as handle:
            handle.write("not a signature\n")
        self.assertEqual(
            release_mac_runtime.verify_sums(self.root, VERSION),
            ["SHA256SUMS.sig is not a base64 Ed25519 signature"],
        )


if __name__ == "__main__":
    unittest.main()
