/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const artifact = process.env.MIDNIGHTCORD_GIF_PASTE_WASM
    ?? new URL("../../../../dist/sunbird/Midnightcord-GifPaste.wasm", import.meta.url);

function readLength(bytes, offset) {
    let length = 0;
    for (let shift = 0; shift <= 28 && offset < bytes.length; shift += 7) {
        const byte = bytes[offset++];
        length += (byte & 127) * 2 ** shift;
        if ((byte & 128) === 0) return { length, offset };
    }
    throw new Error("Invalid WebAssembly section length");
}

function manifestsIn(bytes) {
    assert.equal(bytes.readUInt32LE(0), 0x6d736100);
    const component = bytes[4] === 13;
    const manifests = [];
    for (let offset = 8; offset < bytes.length;) {
        const id = bytes[offset++];
        const section = readLength(bytes, offset);
        offset = section.offset + section.length;
        assert.ok(offset <= bytes.length);
        const payload = bytes.subarray(section.offset, offset);
        if (component && (id === 1 || id === 4)) manifests.push(...manifestsIn(payload));
        if (id !== 0) continue;
        const name = readLength(payload, 0);
        const endOfName = name.offset + name.length;
        assert.ok(endOfName <= payload.length);
        if (payload.toString("utf8", name.offset, endOfName) === "sunbird:manifest") {
            manifests.push(JSON.parse(payload.toString("utf8", endOfName)));
        }
    }
    return manifests;
}

test("the built GifPaste component is opt-in and declares the native draft toggle", () => {
    const wasm = readFileSync(artifact);
    assert.deepEqual([...wasm.subarray(0, 8)], [0, 97, 115, 109, 13, 0, 1, 0]);
    assert.deepEqual(manifestsIn(wasm), [{
        description: "Insère le lien d’un GIF dans le champ du message lors de sa sélection.",
        version: "0.1.0",
        author: "Midnightcord, port de GifPaste par Ven",
        platform: ["desktop"],
        enabled: false
    }]);
    assert.ok(wasm.includes(Buffer.from("gifPaste")));
    assert.ok(wasm.includes(Buffer.from("gif-paste")));
});
