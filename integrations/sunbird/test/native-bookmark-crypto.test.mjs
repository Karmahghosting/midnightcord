/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createSunbirdNativeCloud } from "../cloud-native-entropy.mts";

test("the bookmark crypto provider scopes its native calls and rejects malformed material", async () => {
    const calls = [];
    const nonces = ["ab".repeat(12), "cd".repeat(12), "ef".repeat(12)];
    let derived = "12".repeat(32);
    const cloud = createSunbirdNativeCloud({
        async load() { return 7; },
        call(id, symbol, argument) {
            calls.push([id, symbol, argument]);
            if (symbol === "midnightcord_cloud_nonce") return nonces.shift();
            if (symbol === "midnightcord_bookmarks_derive") return derived;
            assert.fail("unexpected native operation");
        }
    }, { url: "https://port-fixture.invalid/Midnightcord-CloudEntropy-x64.dll", sha256: "a".repeat(64) });
    const provider = await cloud.prepareBookmarksCrypto();
    const salt = provider.randomBytes(16);
    const nonce = provider.randomBytes(12);
    assert.equal(Buffer.from(salt).toString("hex"), "ab".repeat(12) + "cd".repeat(4));
    assert.equal(Buffer.from(nonce).toString("hex"), "ef".repeat(12));
    assert.throws(() => provider.randomBytes(32), /invalide/);
    const password = new Uint8Array([0x61, 0x62, 0x63]);
    assert.equal(Buffer.from(provider.deriveKey(password, salt)).toString("hex"), derived);
    assert.deepEqual(calls, [
        [7, "midnightcord_cloud_nonce", undefined], [7, "midnightcord_cloud_nonce", undefined],
        [7, "midnightcord_cloud_nonce", undefined],
        [7, "midnightcord_bookmarks_derive", "ab".repeat(12) + "cd".repeat(4) + ":616263"]
    ]);
    assert.throws(() => provider.deriveKey(new Uint8Array(0), salt), /invalide/);
    assert.throws(() => provider.deriveKey(password, nonce), /invalide/);
    assert.equal(calls.length, 4);
    derived = "12".repeat(31) + "zz";
    assert.throws(() => provider.deriveKey(password, salt), /indisponible/);
});
