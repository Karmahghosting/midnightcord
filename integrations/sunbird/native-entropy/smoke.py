# SPDX-License-Identifier: GPL-3.0-or-later

import base64
import ctypes
from hashlib import pbkdf2_hmac, sha256
from pathlib import Path
import re
import subprocess
import sys


Reply = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t)


def load_library(path, include_key=True):
    dll = Path(path).resolve(strict=True)
    library = ctypes.CDLL(str(dll))
    library.sunbird_native_init.argtypes = [ctypes.POINTER(ctypes.c_uint32)]
    library.sunbird_native_init.restype = ctypes.c_int
    assert library.sunbird_native_init(ctypes.byref(ctypes.c_uint32(1))) == 0
    assert library.sunbird_native_init(ctypes.byref(ctypes.c_uint32(0))) != 0
    assert library.sunbird_native_init(ctypes.byref(ctypes.c_uint32(2))) != 0
    assert library.sunbird_native_init(None) != 0
    names = ("nonce", "protect", "unprotect") + (("key",) if include_key else ())
    for name in names:
        operation = getattr(library, f"midnightcord_cloud_{name}")
        operation.argtypes = [ctypes.c_void_p, ctypes.c_size_t, Reply, ctypes.c_void_p]
        operation.restype = None
    return library


dll = Path(sys.argv[1]).resolve(strict=True)
library = load_library(dll)
received = []


@Reply
def collect(slot, data, size):
    received.append((slot, size, ctypes.string_at(data, size)))


library.midnightcord_cloud_nonce(None, 1, collect, 123)
library.midnightcord_cloud_nonce(None, 0, Reply(), None)
assert not received


@Reply
def collect_once_during_reentry(slot, data, size):
    library.midnightcord_cloud_nonce(None, 0, collect, 456)
    collect(slot, data, size)


library.midnightcord_cloud_nonce(None, 0, collect_once_during_reentry, 123)
assert len(received) == 1
for _ in range(255):
    library.midnightcord_cloud_nonce(None, 0, collect, 123)

assert len(received) == 256
assert all(slot == 123 and size == 24 and re.fullmatch(rb"[0-9a-f]{24}", value) for slot, size, value in received)
assert len({value for _, _, value in received}) == len(received)
print("PASS: Windows x64 ABI, malformed and overlapping requests ignored, 256 unique 12-byte nonces")

received.clear()
library.midnightcord_cloud_key(None, 1, collect, 123)
library.midnightcord_cloud_key(None, 0, Reply(), None)
assert not received
for _ in range(128):
    library.midnightcord_cloud_key(None, 0, collect, 123)
assert len(received) == 128
assert len({value for _, _, value in received}) == len(received)
for slot, size, value in received:
    assert slot == 123 and size == 48 and re.fullmatch(rb"mcc1-[A-Za-z0-9_-]{43}", value)
    encoded = value[5:]
    decoded = base64.urlsafe_b64decode(encoded + b"=")
    assert len(decoded) == 32 and base64.urlsafe_b64encode(decoded).rstrip(b"=") == encoded
key = received[0][2]
print("PASS: 128 unique canonical 32-byte Cloud keys, malformed calls ignored")


def call(operation, data):
    received.clear()
    payload = ctypes.create_string_buffer(data)
    operation(payload, len(data), collect, 123)
    assert payload.raw[:len(data)] == data
    if not received:
        return None
    assert len(received) == 1
    slot, size, value = received[0]
    assert slot == 123 and size == len(value)
    return value


derive_bookmarks = library.midnightcord_bookmarks_derive
derive_bookmarks.argtypes = [ctypes.c_void_p, ctypes.c_size_t, Reply, ctypes.c_void_p]
derive_bookmarks.restype = None
test_salt = bytes(range(16))
test_password = "mot de passe fictif 🌙".encode("utf-8")
test_wire = test_salt.hex().encode("ascii") + b":" + test_password.hex().encode("ascii")
expected = pbkdf2_hmac("sha256", test_password, test_salt, 600_000, 32).hex().encode("ascii")
assert call(derive_bookmarks, test_wire) == expected
assert call(derive_bookmarks, test_wire.replace(b":", b"+")) is None
assert call(derive_bookmarks, test_wire + b"0") is None
assert call(derive_bookmarks, test_wire[:33]) is None
assert call(derive_bookmarks, test_wire[:33] + b"G0") is None
assert call(derive_bookmarks, test_wire[:33] + b"00" * 1025) is None

received.clear()
derive_payload = ctypes.create_string_buffer(test_wire)


@Reply
def receive_key_during_reentry(slot, data, size):
    derive_bookmarks(derive_payload, len(test_wire), collect, 456)
    collect(slot, data, size)


derive_bookmarks(derive_payload, len(test_wire), receive_key_during_reentry, 123)
assert received == [(123, 64, expected)]
print("PASS: native bookmark PBKDF2 matches an independent implementation; malformed and reentrant calls are ignored")


def native_bytes_export(name):
    operation = getattr(library, name)
    operation.argtypes = [ctypes.c_void_p, ctypes.c_size_t, Reply, ctypes.c_void_p]
    operation.restype = None
    return operation


derive_message = native_bytes_export("midnightcord_encrypted_message_derive")
generate_salt = native_bytes_export("midnightcord_encrypted_message_salt")
message_salt = bytes(range(32))
message_fields = message_salt.hex().encode("ascii") + b":" + test_password.hex().encode("ascii")
for iterations in (100_000, 200_000, 310_000, 600_000):
    message_wire = str(iterations).encode("ascii") + b":" + message_fields
    expected_message = pbkdf2_hmac("sha256", test_password, message_salt, iterations, 32).hex().encode("ascii")
    assert call(derive_message, message_wire) == expected_message

for iterations in (b"", b"0200000", b"20000", b"200001", b"999999", b"-20000", b"2x0000"):
    assert call(derive_message, iterations + b":" + message_fields) is None
for fields in (message_fields[:64], message_fields[:-1], message_fields[:65], message_fields.upper(),
               message_fields[:65] + b"00" * 1025, test_wire):
    assert call(derive_message, b"200000:" + fields) is None

salts = {call(generate_salt, b"") for _ in range(32)}
assert len(salts) == 32 and all(salt and re.fullmatch(rb"[0-9a-f]{64}", salt) for salt in salts)
assert call(generate_salt, b"32") is None


@Reply
def receive_message_during_reentry(slot, data, size):
    derive_bookmarks(derive_payload, len(test_wire), collect, 456)
    collect(slot, data, size)


received.clear()
message_payload = ctypes.create_string_buffer(message_wire)
derive_message(message_payload, len(message_wire), receive_message_during_reentry, 123)
assert received == [(123, 64, expected_message)]
print("PASS: four native message PBKDF2 presets, independent 32-byte salts, and strict input and reentry checks")


protect = library.midnightcord_cloud_protect
unprotect = library.midnightcord_cloud_unprotect
account = b"18446744073709551615"
other_account = b"987654321098765432"
legacy_modes = (b"receive", b"css", b"write", b"writeCss")
push_modes = (b"push", b"pushCss")
quickcss_write_modes = (b"writeCssOnly", b"pushCssOnly")
modes = legacy_modes + push_modes + (b"cssOnly",) + quickcss_write_modes

css_only = library.midnightcord_cloud_supports_quickcss_only
css_only.argtypes = [ctypes.c_void_p, ctypes.c_size_t, Reply, ctypes.c_void_p]
css_only.restype = None
assert call(css_only, b"") == b"1"
assert call(css_only, b"unexpected") is None
css_only_write = library.midnightcord_cloud_supports_quickcss_only_write
css_only_write.argtypes = css_only.argtypes
css_only_write.restype = None
assert call(css_only_write, b"") == b"1"
assert call(css_only_write, b"unexpected") is None


def wire(owner, mode, payload):
    return b":".join((owner, mode, payload))


blobs = {}
for mode in modes:
    protected = call(protect, wire(account, mode, key))
    assert protected and len(protected) <= 2048 and len(protected) % 2 == 0
    assert re.fullmatch(rb"[0-9a-f]+", protected)
    blobs[mode] = protected
    assert call(unprotect, wire(other_account, mode, protected)) is None
    for metadata_mode in modes:
        recovered = call(unprotect, wire(account, metadata_mode, protected))
        assert recovered == (key if metadata_mode == mode else None)

protected = blobs[b"receive"]
assert call(unprotect, wire(other_account, b"receive", protected)) is None
assert call(unprotect, wire(account, b"receive", protected.upper())) is None
assert call(unprotect, wire(account, b"receive", protected[:-1])) is None
assert call(unprotect, wire(account, b"receive", b"0" * 2050)) is None
assert call(protect, wire(account, b"receive", key[:-1] + b"B")) is None
assert call(protect, wire(account, b"receive", key + b"=")) is None
assert call(protect, wire(b"18446744073709551616", b"receive", key)) is None
assert call(protect, wire(b"01234567890123456", b"receive", key)) is None
assert call(protect, wire(b"1234", b"receive", key)) is None
assert call(protect, b"12345678901234567x" + key) is None
assert call(protect, account + b":" + key) is None
assert call(unprotect, account + b":" + protected) is None
for invalid_mode in (b"", b"READ", b"receive-extra", b"Write", b"writeCSS", b"manual", b"Push", b"pushCSS",
                     b"pushCss-extra", b"push:css", b"css\x00", b"css:write", b"cssonly", b"cssOnly\n", b"writeCssOnlyx", b"pushCssOnlY"):
    assert call(protect, wire(account, invalid_mode, key)) is None
    assert call(unprotect, wire(account, invalid_mode, protected)) is None

tampered = bytearray.fromhex(protected.decode("ascii"))
tampered[-1] ^= 0x80
assert call(unprotect, wire(account, b"receive", tampered.hex().encode("ascii"))) is None
assert call(unprotect, wire(account, b"receive", protected)) == key

if len(sys.argv) > 2:
    legacy = load_library(sys.argv[2], include_key=False)
    compatible = []
    for mode in legacy_modes + push_modes:
        legacy_blob = call(legacy.midnightcord_cloud_protect, wire(account, mode, key))
        if legacy_blob is None:
            assert mode in push_modes
            assert call(legacy.midnightcord_cloud_unprotect, wire(account, mode, blobs[mode])) is None
            continue
        assert call(unprotect, wire(account, mode, legacy_blob)) == key
        assert call(legacy.midnightcord_cloud_unprotect, wire(account, mode, blobs[mode])) == key
        compatible.append(mode)
    assert tuple(mode for mode in compatible if mode in push_modes) in ((), push_modes)
    if hasattr(legacy, "midnightcord_cloud_supports_quickcss_only"):
        legacy_blob = call(legacy.midnightcord_cloud_protect, wire(account, b"cssOnly", key))
        assert call(unprotect, wire(account, b"cssOnly", legacy_blob)) == key
        assert call(legacy.midnightcord_cloud_unprotect, wire(account, b"cssOnly", blobs[b"cssOnly"])) == key
        compatible.append(b"cssOnly")
    else:
        assert call(legacy.midnightcord_cloud_protect, wire(account, b"cssOnly", key)) is None
        assert call(legacy.midnightcord_cloud_unprotect, wire(account, b"cssOnly", blobs[b"cssOnly"])) is None
    assert not hasattr(legacy, "midnightcord_cloud_supports_quickcss_only_write")
    for mode in quickcss_write_modes:
        assert call(legacy.midnightcord_cloud_protect, wire(account, mode, key)) is None
        assert call(legacy.midnightcord_cloud_unprotect, wire(account, mode, blobs[mode])) is None
    print(f"PASS: prior DLL interoperability in {len(compatible)} modes and rejection of QuickCSS-only write modes")


process_check = r"""
import ctypes
from hashlib import sha256
import sys

library = ctypes.CDLL(sys.argv[1])
library.sunbird_native_init.argtypes = [ctypes.POINTER(ctypes.c_uint32)]
library.sunbird_native_init.restype = ctypes.c_int
assert library.sunbird_native_init(ctypes.byref(ctypes.c_uint32(1))) == 0
Reply = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t)
library.midnightcord_cloud_unprotect.argtypes = [ctypes.c_void_p, ctypes.c_size_t, Reply, ctypes.c_void_p]
library.midnightcord_cloud_unprotect.restype = None
digest, *payloads = sys.stdin.buffer.read().split(b'\n')
check = []

@Reply
def collect(slot, data, size):
    check.append(sha256(ctypes.string_at(data, size)).hexdigest().encode('ascii') == digest)

for payload in payloads:
    library.midnightcord_cloud_unprotect(ctypes.create_string_buffer(payload), len(payload), collect, None)
assert check == [True] * len(payloads)
"""
subprocess.run([sys.executable, "-B", "-c", process_check, str(dll)], check=True,
               input=b"\n".join([sha256(key).hexdigest().encode("ascii"), *(wire(account, mode, blobs[mode]) for mode in modes)]),
               creationflags=subprocess.CREATE_NO_WINDOW)
print(f"PASS: DPAPI same-user restart in {len(modes)} modes, account and consent mode binding, malformed and tampered inputs rejected")
