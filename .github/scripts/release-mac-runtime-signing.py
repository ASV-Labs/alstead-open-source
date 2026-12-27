#!/usr/bin/env python3
"""Sign the server runtime SHA256SUMS of a production release.

usage: release-mac-runtime-signing.py public-key
       release-mac-runtime-signing.py sign <runtime-dir> <signing-public-key>

Both read the Ed25519 private key (PKCS#8 PEM) from the WORKSHOP_RUNTIME_SIGNING_KEY environment
variable, never from an argument, and never print it.

public-key prints the base64 DER public key that builds bake as ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY.
sign writes <runtime-dir>/SHA256SUMS.sig, refusing unless the key is the given public key (the one
this release's servers bake). Run it after release-mac-runtime-sums.py.
"""

import os
import sys

import release_mac_runtime
import release_mac_signing


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    key_pem = os.environ.get(release_mac_signing.PRIVATE_KEY_ENV, "")
    if not key_pem.strip():
        print("%s is not set" % release_mac_signing.PRIVATE_KEY_ENV, file=sys.stderr)
        return 1
    if args == ["public-key"]:
        try:
            seed = release_mac_signing.private_key_from_pem(key_pem)
        except release_mac_signing.SigningError as error:
            print(error, file=sys.stderr)
            return 1
        print(release_mac_signing.public_key_text(release_mac_signing.public_key_of(seed)))
        return 0
    if len(args) == 3 and args[0] == "sign":
        problems = release_mac_runtime.sign_sums(args[1], key_pem, args[2])
        for problem in problems:
            print(problem, file=sys.stderr)
        if problems:
            return 1
        print("signed %s" % os.path.join(args[1], release_mac_runtime.SIGNATURE_FILE))
        return 0
    print(
        "usage: release-mac-runtime-signing.py public-key\n"
        "       release-mac-runtime-signing.py sign <runtime-dir> <signing-public-key>",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    sys.exit(main())
