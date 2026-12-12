#!/usr/bin/env python3
"""Write CSC_LINK to a certificate file. Does not print the secret.

CSC_LINK may be base64, an https URL, a file:// URL, or a local path, which
is what electron-builder accepts.
"""

import base64
import os
import shutil
import sys

try:
    from urllib.request import urlopen
except ImportError:  # pragma: no cover
    urlopen = None


def fail(message):
    print(message, file=sys.stderr)
    return 1


def looks_like_pkcs12(payload):
    return len(payload) > 128 and payload[:1] == b"\x30"


def main():
    if len(sys.argv) != 2:
        return fail("usage: release-mac-materialize-p12.py <destination>")
    destination = sys.argv[1]
    link = os.environ.get("CSC_LINK", "").strip()
    if not link:
        return fail("CSC_LINK is empty")

    payload = None
    if link.startswith("https://"):
        if urlopen is None:
            return fail("https CSC_LINK requires urllib")
        try:
            response = urlopen(link, timeout=60)
            try:
                payload = response.read()
            finally:
                response.close()
        except Exception as error:
            return fail("could not download CSC_LINK (%s)" % (error.__class__.__name__,))
    elif link.startswith("file://"):
        source = link[len("file://") :]
        if not os.path.isfile(source):
            return fail("CSC_LINK file URL does not point at a file")
        with open(source, "rb") as handle:
            payload = handle.read()
    else:
        source = os.path.expanduser(link)
        if os.path.isfile(source):
            with open(source, "rb") as handle:
                payload = handle.read()
        else:
            compact = "".join(link.split())
            try:
                decoded = base64.b64decode(compact)
            except Exception:
                decoded = b""
            if looks_like_pkcs12(decoded):
                payload = decoded

    if not payload:
        return fail("CSC_LINK is not a base64 certificate, https URL, or existing file")
    if not looks_like_pkcs12(payload):
        return fail("CSC_LINK did not produce a PKCS#12 certificate")

    fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(payload)
    os.chmod(destination, 0o600)
    return 0


if __name__ == "__main__":
    sys.exit(main())
