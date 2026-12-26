"""Ed25519 signing of the server runtime SHA256SUMS a production release publishes.

Servers download a runtime's SHA256SUMS from the same place as the archive, so the sums prove
nothing on their own. Release CI signs the exact SHA256SUMS bytes with the WORKSHOP_RUNTIME_SIGNING_KEY
secret and publishes the signature beside it as SHA256SUMS.sig. Servers bake the matching public key
(ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY) and use no digest until the signature verifies.

Formats (also read by packages/shared/src/cliRelease.ts):
- private key: PKCS#8 PEM, as written by `openssl genpkey -algorithm ed25519`.
- public key: base64 of the DER SubjectPublicKeyInfo (`openssl pkey -pubout -outform DER | base64`),
  comma separated when more than one is trusted.
- SHA256SUMS.sig: base64 of the 64-byte signature, then a newline.

The Ed25519 arithmetic is the reference implementation from RFC 8032 section 6, so the release job
needs nothing beyond the Python standard library; the tests check it against the RFC's vectors.
"""

import base64
import binascii
import hashlib
import re

SIGNATURE_FILE = "SHA256SUMS.sig"
PRIVATE_KEY_ENV = "WORKSHOP_RUNTIME_SIGNING_KEY"

# DER prefixes of an Ed25519 PKCS#8 v1 private key and SubjectPublicKeyInfo; the key bytes follow.
_PKCS8_PREFIX = bytes.fromhex("302e020100300506032b657004220420")
_SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")
_PEM = re.compile(r"-----BEGIN PRIVATE KEY-----(.+?)-----END PRIVATE KEY-----", re.S)

# --- RFC 8032 section 6 -----------------------------------------------------------------------

_p = 2**255 - 19
_q = 2**252 + 27742317777372353535851937790883648493


def _inv(x):
    return pow(x, _p - 2, _p)


_d = -121665 * _inv(121666) % _p
_sqrt_m1 = pow(2, (_p - 1) // 4, _p)


def _sha512_modq(data):
    return int.from_bytes(hashlib.sha512(data).digest(), "little") % _q


def _add(P, Q):
    A, B = (P[1] - P[0]) * (Q[1] - Q[0]) % _p, (P[1] + P[0]) * (Q[1] + Q[0]) % _p
    C, D = 2 * P[3] * Q[3] * _d % _p, 2 * P[2] * Q[2] % _p
    E, F, G, H = B - A, D - C, D + C, B + A
    return (E * F, G * H, F * G, E * H)


def _mul(s, P):
    Q = (0, 1, 1, 0)
    while s > 0:
        if s & 1:
            Q = _add(Q, P)
        P = _add(P, P)
        s >>= 1
    return Q


def _equal(P, Q):
    return (P[0] * Q[2] - Q[0] * P[2]) % _p == 0 and (P[1] * Q[2] - Q[1] * P[2]) % _p == 0


def _recover_x(y, sign):
    if y >= _p:
        return None
    x2 = (y * y - 1) * _inv(_d * y * y + 1)
    if x2 == 0:
        return None if sign else 0
    x = pow(x2, (_p + 3) // 8, _p)
    if (x * x - x2) % _p != 0:
        x = x * _sqrt_m1 % _p
    if (x * x - x2) % _p != 0:
        return None
    if (x & 1) != sign:
        x = _p - x
    return x


_gy = 4 * _inv(5) % _p
_gx = _recover_x(_gy, 0)
_G = (_gx, _gy, 1, _gx * _gy % _p)


def _compress(P):
    zinv = _inv(P[2])
    x, y = P[0] * zinv % _p, P[1] * zinv % _p
    return int.to_bytes(y | ((x & 1) << 255), 32, "little")


def _decompress(data):
    if len(data) != 32:
        return None
    y = int.from_bytes(data, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    x = _recover_x(y, sign)
    return None if x is None else (x, y, 1, x * y % _p)


def _expand(seed):
    digest = hashlib.sha512(seed).digest()
    a = int.from_bytes(digest[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    return a, digest[32:]


def public_key_of(seed):
    """The 32-byte public key of a 32-byte Ed25519 private key."""
    a, _ = _expand(seed)
    return _compress(_mul(a, _G))


def sign(seed, message):
    a, prefix = _expand(seed)
    public = _compress(_mul(a, _G))
    r = _sha512_modq(prefix + message)
    R = _compress(_mul(r, _G))
    s = (r + _sha512_modq(R + public + message) * a) % _q
    return R + int.to_bytes(s, 32, "little")


def verify(public, message, signature):
    if len(public) != 32 or len(signature) != 64:
        return False
    A = _decompress(public)
    R = _decompress(signature[:32])
    if A is None or R is None:
        return False
    s = int.from_bytes(signature[32:], "little")
    if s >= _q:
        return False
    h = _sha512_modq(signature[:32] + public + message)
    return _equal(_mul(s, _G), _add(R, _mul(h, A)))


# --- formats -----------------------------------------------------------------------------------


class SigningError(ValueError):
    """A key or signature in the wrong format. The message never contains key material."""


def private_key_from_pem(text):
    """The 32-byte seed of a PKCS#8 PEM Ed25519 private key."""
    match = _PEM.search(text or "")
    if match is None:
        raise SigningError("%s is not a PKCS#8 PEM private key" % PRIVATE_KEY_ENV)
    try:
        der = base64.b64decode("".join(match.group(1).split()), validate=True)
    except (binascii.Error, ValueError):
        raise SigningError("%s is not valid base64 PEM" % PRIVATE_KEY_ENV) from None
    if len(der) != len(_PKCS8_PREFIX) + 32 or not der.startswith(_PKCS8_PREFIX):
        raise SigningError("%s is not an Ed25519 private key" % PRIVATE_KEY_ENV)
    return der[len(_PKCS8_PREFIX) :]


def public_key_text(public):
    """The base64 SubjectPublicKeyInfo form servers bake."""
    return base64.b64encode(_SPKI_PREFIX + public).decode("ascii")


def public_keys_from_text(text):
    """The raw 32-byte keys in a comma separated list of base64 SubjectPublicKeyInfo keys."""
    keys = []
    for entry in re.split(r"[\s,]+", text or ""):
        if not entry:
            continue
        try:
            der = base64.b64decode(entry, validate=True)
        except (binascii.Error, ValueError):
            raise SigningError("a signing public key is not valid base64") from None
        if len(der) != len(_SPKI_PREFIX) + 32 or not der.startswith(_SPKI_PREFIX):
            raise SigningError("a signing public key is not an Ed25519 public key")
        keys.append(der[len(_SPKI_PREFIX) :])
    return keys


def signature_text(signature):
    return base64.b64encode(signature).decode("ascii") + "\n"


def signature_from_text(text):
    try:
        signature = base64.b64decode((text or "").strip(), validate=True)
    except (binascii.Error, ValueError):
        return None
    return signature if len(signature) == 64 else None


def verifies(message, signature_file_text, public_keys):
    """Whether a SHA256SUMS.sig text is a signature over message by any of the raw public keys."""
    signature = signature_from_text(signature_file_text)
    return signature is not None and any(verify(key, message, signature) for key in public_keys)
