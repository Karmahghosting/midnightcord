/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { checkNarratorExports } from "../../../scripts/build/sunbirdNarrator.mjs";

function library() {
    const image = Buffer.alloc(2048);
    const pe = 64;
    const section = pe + 24 + 240;
    image.writeUInt16LE(1, pe + 6);
    image.writeUInt16LE(240, pe + 20);
    image.writeUInt32LE(16, pe + 24 + 108);
    image.writeUInt32LE(4096, pe + 24 + 112);
    image.writeUInt32LE(4096, section + 12);
    image.writeUInt32LE(1536, section + 16);
    image.writeUInt32LE(512, section + 20);
    const names = ["sunbird_native_init", "sunbird_native_unload", "midnightcord_narrator_voices",
        "midnightcord_narrator_claim", "midnightcord_narrator_release", "midnightcord_narrator_stop_owned", "midnightcord_narrator_speak_owned"];
    image.writeUInt32LE(names.length, 512 + 24);
    image.writeUInt32LE(4096 + 40, 512 + 32);
    names.forEach((name, i) => {
        image.writeUInt32LE(4096 + 128 + i * 64, 512 + 40 + i * 4);
        image.write(name, 512 + 128 + i * 64);
    });
    return image;
}

test("VcNarrator requires actual named exports, even when an old DLL contains their strings", () => {
    const dll = library();
    checkNarratorExports(dll, 64);
    dll.writeUInt32LE(3, 512 + 24);
    assert.throws(() => checkNarratorExports(dll, 64), /midnightcord_narrator_claim/);
});

test("VcNarrator rejects truncated or out-of-section export tables", () => {
    const dll = library();
    assert.throws(() => checkNarratorExports(dll.subarray(0, 520), 64), /invalide/);
    dll.writeUInt32LE(0xffffffff, 512 + 32);
    assert.throws(() => checkNarratorExports(dll, 64), /invalide/);
});
