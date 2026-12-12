#!/usr/bin/env python3
"""Choose signing and notarization from secret presence. Never prints values.

Writes signed=true|false and notarize=apple-id|api-key|off. Apple ID is
preferred when both notarization sets are complete, which is the order
electron-builder 26.15.6 uses.
"""

import os
import sys


def set_name(name):
    return bool(os.environ.get(name, "").strip())


def warn(message):
    print(message, file=sys.stderr)


def main():
    csc_parts = set_name("CSC_LINK"), set_name("CSC_KEY_PASSWORD")
    apple_parts = (
        set_name("APPLE_ID"),
        set_name("APPLE_APP_SPECIFIC_PASSWORD"),
        set_name("APPLE_TEAM_ID"),
    )
    api_parts = (
        set_name("APPLE_API_KEY"),
        set_name("APPLE_API_KEY_ID"),
        set_name("APPLE_API_ISSUER"),
    )
    signed = all(csc_parts)
    apple = all(apple_parts)
    api = all(api_parts)

    if any(csc_parts) and not signed:
        warn("CSC_LINK and CSC_KEY_PASSWORD must both be set; the build will be unsigned")
    if any(apple_parts) and not apple:
        warn("APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, and APPLE_TEAM_ID must all be set")
    if any(api_parts) and not api:
        warn("APPLE_API_KEY, APPLE_API_KEY_ID, and APPLE_API_ISSUER must all be set")

    if not signed:
        notarize = "off"
    elif apple:
        notarize = "apple-id"
        if api:
            warn("both notarization sets are present; using Apple ID, which electron-builder checks first")
    elif api:
        notarize = "api-key"
    else:
        notarize = "off"
        warn("signing secrets are present and notarization secrets are not; the build will be signed and not notarized")

    sys.stdout.write("signed=%s\nnotarize=%s\n" % ("true" if signed else "false", notarize))
    return 0


if __name__ == "__main__":
    sys.exit(main())
