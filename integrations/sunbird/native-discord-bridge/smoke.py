"""Exercise the isolated Windows transport using synthetic local byte-mode pipes and Node AES-GCM."""

# SPDX-License-Identifier: GPL-3.0-or-later

import ctypes
import secrets
import subprocess
import sys
import threading
import time
from ctypes import wintypes
from pathlib import Path


MAX_PAYLOAD = 32768
FRAME_OVERHEAD = 28
REPLY = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t)
KERNEL = ctypes.WinDLL("kernel32", use_last_error=True)
CREATE_PIPE = KERNEL.CreateNamedPipeW
CREATE_PIPE.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
                        wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
CREATE_PIPE.restype = wintypes.HANDLE
CONNECT = KERNEL.ConnectNamedPipe
CONNECT.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
CONNECT.restype = wintypes.BOOL
READ = KERNEL.ReadFile
READ.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
READ.restype = wintypes.BOOL
CLOSE = KERNEL.CloseHandle
CLOSE.argtypes = [wintypes.HANDLE]
CLOSE.restype = wintypes.BOOL


class PipeReader:
    def __init__(self, pipe_id, hold=None, capacity=4096):
        # Same-user synthetic pipe. Reject all remote pipe clients.
        self.handle = CREATE_PIPE(rf"\\.\pipe\midnightcord-bridge-{pipe_id}", 0x00080001, 8, 1, 0, capacity, 0, None)
        if self.handle == ctypes.c_void_p(-1).value:
            raise RuntimeError("could not create fixture pipe")
        self.hold = hold
        self.result = bytearray()
        self.error = None
        self.thread = threading.Thread(target=self.read, daemon=True)
        self.thread.start()

    def read(self):
        try:
            if not CONNECT(self.handle, None) and ctypes.get_last_error() != 535:
                raise RuntimeError("fixture pipe couldn't accept a connection")
            if self.hold is not None and not self.hold.wait(2):
                raise RuntimeError("fixture reader was not released")
            buffer = ctypes.create_string_buffer(4096)
            received = wintypes.DWORD()
            while READ(self.handle, buffer, len(buffer), ctypes.byref(received), None):
                self.result.extend(buffer.raw[:received.value])
                if len(self.result) > MAX_PAYLOAD + FRAME_OVERHEAD:
                    raise RuntimeError("transport exceeded the frame size limit")
            if ctypes.get_last_error() not in (109, 232):
                raise RuntimeError("fixture reader encountered a pipe error")
        except Exception as error:
            self.error = error
        finally:
            CLOSE(self.handle)

    def finish(self):
        self.thread.join(timeout=3)
        if self.thread.is_alive():
            raise RuntimeError("fixture reader did not complete")
        if self.error is not None:
            raise self.error
        return bytes(self.result)


def native_call(publish, argument):
    result = []

    @REPLY
    def answer(_slot, data, length):
        result.append(ctypes.string_at(data, length))

    buffer = ctypes.create_string_buffer(argument)
    publish(buffer, len(argument), answer, None)
    assert len(result) == 1
    assert result[0] in (b"ok", b"invalid", b"unavailable")
    return result[0]


def authorization(pipe_id, key):
    return f"mcdb1.{pipe_id}.{key.hex()}\n".encode("ascii")


def decrypt(key, frame):
    script = """
        const { readFileSync } = require('node:fs');
        const { createDecipheriv } = require('node:crypto');
        const input = readFileSync(0);
        const secret = input.subarray(0, 32);
        const frame = input.subarray(32);
        const cipher = createDecipheriv('aes-256-gcm', secret, frame.subarray(0, 12));
        cipher.setAuthTag(frame.subarray(-16));
        process.stdout.write(Buffer.concat([cipher.update(frame.subarray(12, -16)), cipher.final()]));
    """
    return subprocess.run(["node", "-e", script], input=key + frame, capture_output=True, timeout=5, check=False)


def main(library):
    transport = ctypes.WinDLL(str(library.resolve(strict=True)))
    transport.sunbird_native_init.argtypes = [ctypes.POINTER(wintypes.DWORD)]
    transport.sunbird_native_init.restype = ctypes.c_int
    transport.sunbird_native_unload.argtypes = []
    transport.sunbird_native_unload.restype = None
    publish = transport.midnightcord_bridge_publish
    publish.argtypes = [ctypes.c_void_p, ctypes.c_size_t, REPLY, ctypes.c_void_p]
    publish.restype = None
    assert transport.sunbird_native_init(ctypes.byref(wintypes.DWORD(1))) == 0

    key = secrets.token_bytes(32)
    name = "a" + secrets.token_hex(16)[1:]
    prefix = authorization(name, key)
    utf8 = '{"sample":"Éléphant 🦉", "messages":[]}'.encode("utf-8")
    for bad in (b"", b"mcdb0." + prefix[6:] + utf8, prefix[:-1] + b" " + utf8, prefix + b"{}\x00",
                prefix + b"\xc0\xaf", prefix + b"x" * (MAX_PAYLOAD + 1), authorization(name.upper(), key) + utf8,
                prefix.replace(key.hex().encode(), b"g" * 64) + utf8):
        assert native_call(publish, bad) == b"invalid"
    started = time.monotonic()
    assert native_call(publish, prefix + utf8) == b"unavailable"
    assert time.monotonic() - started < 1

    frames = []
    for body in (utf8, utf8, b'{"payload":"' + b"x" * (MAX_PAYLOAD - 14) + b'"}'):
        reader = PipeReader(name)
        assert native_call(publish, prefix + body) == b"ok"
        frame = reader.finish()
        assert len(frame) == len(body) + FRAME_OVERHEAD
        assert body not in frame
        plain = decrypt(key, frame)
        assert plain.returncode == 0 and plain.stdout == body
        frames.append(frame)
    assert frames[0][:12] != frames[1][:12]
    tampered = bytearray(frames[0])
    tampered[-1] ^= 128
    assert decrypt(key, tampered).returncode != 0

    # Keep a pipe connected without draining its small input quota to exercise timed-out I/O.
    release_reader = threading.Event()
    reader = PipeReader(name, release_reader, capacity=64)
    stalled_payload = b'{"payload":"' + b"z" * (MAX_PAYLOAD - 14) + b'"}'
    started = time.monotonic()
    try:
        status = native_call(publish, prefix + stalled_payload)
        assert time.monotonic() - started < 0.75
    finally:
        release_reader.set()
    stalled = reader.finish()
    assert status in (b"unavailable", b"ok")
    if len(stalled) == MAX_PAYLOAD + FRAME_OVERHEAD:
        # Windows may grow the quota or finish an already-pending write while cancelling it.
        assert decrypt(key, stalled).stdout == stalled_payload
    else:
        assert status == b"unavailable"

    # A subsequent write can proceed as soon as the cancellation completion released the frame.
    reader = PipeReader(name)
    for _ in range(10):
        if native_call(publish, prefix + utf8) == b"ok":
            break
        time.sleep(0.01)
    else:
        raise RuntimeError("transport did not recover after the stalled reader")
    assert decrypt(key, reader.finish()).stdout == utf8
    transport.sunbird_native_unload()
    assert native_call(publish, prefix + utf8) == b"unavailable"
    stalled_outcome = "cancellation and recovery" if status == b"unavailable" else "Windows extended the pipe quota"
    print(f"DiscordBridge transport smoke passed (UTF-8, GCM, bounded local writes, {stalled_outcome}).")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
