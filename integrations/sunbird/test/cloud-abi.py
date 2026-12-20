# SPDX-License-Identifier: GPL-3.0-or-later
"""One native Cloud operation for the opt-in Windows desktop bundle test."""

import ctypes
import hashlib
import sys
from pathlib import Path

expected, name = sys.argv[1:]
dll = Path("dist/sunbird/native/Midnightcord-CloudEntropy-x64.dll").resolve(strict=True)
if hashlib.sha256(dll.read_bytes()).hexdigest() != expected:
    raise ValueError("Unexpected Cloud test DLL")
if name not in ("midnightcord_cloud_protect", "midnightcord_cloud_unprotect", "midnightcord_cloud_nonce"):
    raise ValueError("Unexpected Cloud test operation")

library = ctypes.CDLL(str(dll))
library.sunbird_native_init.argtypes = [ctypes.POINTER(ctypes.c_uint32)]
library.sunbird_native_init.restype = ctypes.c_int
if library.sunbird_native_init(ctypes.byref(ctypes.c_uint32(1))) != 0:
    raise RuntimeError("Sunbird native ABI unavailable")

reply = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t)
operation = getattr(library, name)
operation.argtypes = [ctypes.c_void_p, ctypes.c_size_t, reply, ctypes.c_void_p]
operation.restype = None
results = []


@reply
def collect(_slot, data, size):
    results.append(ctypes.string_at(data, size))


payload = sys.stdin.buffer.read()
operation(ctypes.create_string_buffer(payload), len(payload), collect, None)
if len(results) != 1:
    raise RuntimeError("Expected one native reply")
sys.stdout.buffer.write(results[0])
