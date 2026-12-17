"""Generate the WIM3 known-answer fixture. Public test keys only. Requires cryptography."""
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF, HKDFExpand


def private(n):
    return X25519PrivateKey.from_private_bytes(bytes([n]) * 32)


def public(n):
    return private(n).public_key().public_bytes_raw()


def hello(start):
    return b"WIM3" + b"".join(public(i) for i in range(start, start + 4))


def kdf(secret, salt, info, length=32):
    return HKDF(SHA256(), length, salt, info).derive(secret)


# Host 1..4, guest 5..8, first fresh control ratchet key 9.
shared = private(1).exchange(private(5).public_key())
salt = hello(1) + hello(5)
root = kdf(shared, salt, b"wi\x03\x02\x00")
dh = private(9).exchange(private(6).public_key())
chain = kdf(dh, root, b"webim v3 dh chain")
step = HKDFExpand(SHA256(), 64, b"webim symmetric ratchet v3").derive(chain)
frame = public(9) + AESGCM(step[:32]).encrypt((1).to_bytes(12, "big"), b"ready", public(9))
print(kdf(shared, salt, b"webim verification v3", 8).hex(" ", 2).upper())
print(frame.hex())
print(kdf(dh, root, b"webim v3 dh root").hex())
