"""The Workshop server runtime archives a production release ships next to the apps.

A desktop-managed SSH host (an always-on Mac mini, Linux box or VPS) downloads the archive for
its platform from the release source baked into the app, and runs it only when its SHA-256
matches the digest baked into the same app. Those digests come from the SHA256SUMS written here,
so the file is written once, from the bytes that will be published, before the apps are built.
A server that downloads a runtime itself (`alstead update`, service install and self-update)
trusts SHA256SUMS only through SHA256SUMS.sig, the release key's signature over it
(release_mac_signing.py), so both are published together.

Names follow packages/shared/src/cliRelease.ts (`t3-<version>-<platform>.tar.gz`). Only the
platforms built by .github/workflows/release-mac.yml are listed; a host on any other platform
gets a plain "no checksum" error instead of a download.
"""

import hashlib
import os
import re

import release_mac_signing

RUNTIME_PLATFORMS = ("darwin-arm64", "linux-arm64", "linux-x64")
SUMS_FILE = "SHA256SUMS"
SIGNATURE_FILE = release_mac_signing.SIGNATURE_FILE
_ARCHIVE = re.compile(r"^alstead-.+\.(?:tar\.gz|zip)$")
_SUMS_LINE = re.compile(r"^([0-9a-f]{64})  (\S+)$")


def archive_name(version, platform):
    return "alstead-%s-%s.tar.gz" % (version, platform)


def required_archives(version):
    return [archive_name(version, platform) for platform in RUNTIME_PLATFORMS]


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _archive_problems(runtime_dir, version):
    present = sorted(name for name in os.listdir(runtime_dir) if _ARCHIVE.match(name))
    required = required_archives(version)
    problems = []
    missing = [
        name
        for name in required
        if not os.path.isfile(os.path.join(runtime_dir, name))
        or os.path.getsize(os.path.join(runtime_dir, name)) == 0
    ]
    if missing:
        problems.append("runtime archives missing or empty: %s" % ", ".join(missing))
    unexpected = [name for name in present if name not in required]
    if unexpected:
        problems.append("unexpected runtime archives: %s" % ", ".join(unexpected))
    return problems


def write_sums(runtime_dir, version):
    """Write SHA256SUMS for exactly this version's archives. Returns (text, problems)."""
    problems = _archive_problems(runtime_dir, version)
    if problems:
        return None, problems
    lines = [
        "%s  %s\n" % (sha256_of(os.path.join(runtime_dir, name)), name)
        for name in sorted(required_archives(version))
    ]
    text = "".join(lines)
    with open(os.path.join(runtime_dir, SUMS_FILE), "w", encoding="ascii") as handle:
        handle.write(text)
    return text, []


def sign_sums(runtime_dir, private_key_pem, expected_public_keys):
    """Write SHA256SUMS.sig for the folder's SHA256SUMS. Returns problems; empty when signed.

    Refuses unless the signing key is one of expected_public_keys (the key the servers of this
    release bake), so a rotated or mistyped secret fails here instead of on every host.
    """
    try:
        seed = release_mac_signing.private_key_from_pem(private_key_pem)
        expected = release_mac_signing.public_keys_from_text(expected_public_keys)
    except release_mac_signing.SigningError as error:
        return [str(error)]
    public = release_mac_signing.public_key_of(seed)
    if public not in expected:
        return ["the signing key is not the release signing public key the servers bake"]
    sums_path = os.path.join(runtime_dir, SUMS_FILE)
    if not os.path.isfile(sums_path):
        return ["%s is missing from %s" % (SUMS_FILE, runtime_dir)]
    with open(sums_path, "rb") as handle:
        sums = handle.read()
    text = release_mac_signing.signature_text(release_mac_signing.sign(seed, sums))
    if not release_mac_signing.verifies(sums, text, [public]):
        return ["the new %s does not verify" % SIGNATURE_FILE]
    with open(os.path.join(runtime_dir, SIGNATURE_FILE), "w", encoding="ascii") as handle:
        handle.write(text)
    return []


def verify_sums(runtime_dir, version, signing_public_keys=None):
    """Problems with a runtime folder about to be published; empty when it is consistent.

    SHA256SUMS.sig must be present and well formed, and, given the release's signing public keys,
    must verify with one of them.
    """
    problems = _archive_problems(runtime_dir, version)
    if problems:
        return problems
    sums_path = os.path.join(runtime_dir, SUMS_FILE)
    if not os.path.isfile(sums_path):
        return ["%s is missing from %s" % (SUMS_FILE, runtime_dir)]
    listed = {}
    with open(sums_path, "r", encoding="ascii") as handle:
        for number, line in enumerate(handle.read().splitlines(), start=1):
            match = _SUMS_LINE.match(line)
            if not match:
                return ["%s line %d is not '<sha256>  <file>'" % (SUMS_FILE, number)]
            listed[match.group(2)] = match.group(1)
    required = required_archives(version)
    if sorted(listed) != sorted(required):
        return ["%s lists %s, not %s" % (SUMS_FILE, ", ".join(sorted(listed)), ", ".join(sorted(required)))]
    for name in required:
        if sha256_of(os.path.join(runtime_dir, name)) != listed[name]:
            problems.append("%s does not match its %s entry" % (name, SUMS_FILE))
    if problems:
        return problems
    signature_path = os.path.join(runtime_dir, SIGNATURE_FILE)
    if not os.path.isfile(signature_path):
        return ["%s is missing from %s" % (SIGNATURE_FILE, runtime_dir)]
    with open(signature_path, "r", encoding="ascii", errors="replace") as handle:
        signature = handle.read()
    if release_mac_signing.signature_from_text(signature) is None:
        return ["%s is not a base64 Ed25519 signature" % SIGNATURE_FILE]
    if signing_public_keys is not None:
        try:
            keys = release_mac_signing.public_keys_from_text(signing_public_keys)
        except release_mac_signing.SigningError as error:
            return [str(error)]
        with open(sums_path, "rb") as handle:
            sums = handle.read()
        if not release_mac_signing.verifies(sums, signature, keys):
            return ["%s does not verify with the release signing public key" % SIGNATURE_FILE]
    return problems


def publish_paths(runtime_dir, version):
    names = sorted(required_archives(version)) + [SUMS_FILE, SIGNATURE_FILE]
    return [os.path.join(runtime_dir, name) for name in names]
