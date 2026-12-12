#!/usr/bin/env python3
"""Write APPLE_API_KEY to a .p8 file and print that path.

The repo's docs name APPLE_API_KEY as a path. A GitHub secret may instead
hold the PEM text. Either form is written to the destination. The secret
value is not printed.
"""

import os
import shutil
import sys


def fail(message):
    print(message, file=sys.stderr)
    return 1


def write_bytes(destination, payload):
    fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(payload)
    os.chmod(destination, 0o600)


def main():
    if len(sys.argv) != 2:
        return fail("usage: release-mac-materialize-api-key.py <destination>")
    destination = sys.argv[1]
    value = os.environ.get("APPLE_API_KEY", "").strip()
    if not value:
        return fail("APPLE_API_KEY is empty")

    source = os.path.expanduser(value)
    if os.path.isfile(source):
        shutil.copyfile(source, destination)
        os.chmod(destination, 0o600)
    elif "PRIVATE KEY" in value:
        write_bytes(destination, (value + "\n").encode("utf-8"))
    else:
        return fail("APPLE_API_KEY is neither an existing file path nor a PEM private key")

    if not os.path.isfile(destination) or os.path.getsize(destination) == 0:
        return fail("APPLE_API_KEY file was not written")
    print(destination)
    return 0


if __name__ == "__main__":
    sys.exit(main())
