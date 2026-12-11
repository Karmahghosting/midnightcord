/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";
import { test } from "node:test";

import { createSunbirdNativeCloud } from "../cloud-native-entropy.mts";

const library = { url: "https://port-fixture.invalid/Midnightcord-CloudEntropy-x64.dll", sha256: "a".repeat(64) };

test("the native message adapter passes exact bounded PBKDF2 fields and random byte lengths", async () => {
    let loads = 0;
    const calls = [];
    const password = new TextEncoder().encode("mot de passe fictif 🌙");
    const salt = Uint8Array.from({ length: 32 }, (_, index) => index);
    const saltHex = Buffer.from(salt).toString("hex");
    const passwordHex = Buffer.from(password).toString("hex");
    const cloud = createSunbirdNativeCloud({
        async load() { loads++; return 7; },
        call(id, symbol, argument) {
            calls.push([id, symbol, argument]);
            if (symbol === "midnightcord_cloud_nonce") return "ab".repeat(12);
            if (symbol === "midnightcord_encrypted_message_salt") return saltHex;
            if (symbol !== "midnightcord_encrypted_message_derive") assert.fail("unexpected native operation");
            const [iterations, saltInput, passwordInput] = argument.split(":");
            return pbkdf2Sync(Buffer.from(passwordInput, "hex"), Buffer.from(saltInput, "hex"), Number(iterations), 32, "sha256")
                .toString("hex");
        }
    }, library);
    const provider = await cloud.prepareEncryptedMessageCrypto();
    assert.deepEqual(provider.randomBytes(12), new Uint8Array(12).fill(0xab));
    assert.deepEqual(provider.randomBytes(32), salt);
    const iterations = [100_000, 200_000, 310_000, 600_000];
    for (const count of iterations) {
        assert.deepEqual(provider.deriveKey(password, salt, count),
            new Uint8Array(pbkdf2Sync(password, salt, count, 32, "sha256")));
    }
    assert.deepEqual(calls, [
        [7, "midnightcord_cloud_nonce", undefined],
        [7, "midnightcord_encrypted_message_salt", undefined],
        ...iterations.map(count => [7, "midnightcord_encrypted_message_derive", `${count}:${saltHex}:${passwordHex}`])
    ]);
    await cloud.prepareNonceSource();
    assert.equal(loads, 1);
});

test("invalid inputs never call the DLL and invalid replies never reveal the native argument", async () => {
    let calls = 0;
    let result;
    const cloud = createSunbirdNativeCloud({
        async load() { return 7; },
        call(_id, _symbol, argument) {
            calls++;
            if (result === null) throw new Error(argument);
            return result;
        }
    }, library);
    const provider = await cloud.prepareEncryptedMessageCrypto();
    const password = new Uint8Array([0x61, 0x62, 0x63]);
    const salt = new Uint8Array(32);
    for (const count of [NaN, Infinity, 100_000.1, 200_001, 999_999, "200000"]) {
        assert.throws(() => provider.deriveKey(password, salt, count), /invalides/);
    }
    assert.throws(() => provider.deriveKey(new Uint8Array(0), salt, 200_000), /invalides/);
    assert.throws(() => provider.deriveKey(new Uint8Array(1025), salt, 200_000), /invalides/);
    assert.throws(() => provider.deriveKey(password, new Uint8Array(16), 200_000), /invalides/);
    assert.throws(() => provider.deriveKey(password, new Uint16Array(32), 200_000), /invalides/);
    assert.throws(() => provider.randomBytes(16), /invalide/);
    assert.equal(calls, 0);

    for (const malformed of [undefined, "aa".repeat(31), "zz".repeat(32), "AB".repeat(32), null]) {
        result = malformed;
        assert.throws(() => provider.deriveKey(password, salt, 200_000), error => {
            assert.match(error.message, /indisponible/);
            assert.doesNotMatch(error.message, /616263/);
            return true;
        });
    }
    result = "ab".repeat(12);
    assert.throws(() => provider.randomBytes(32), /indisponible/);
    assert.equal(calls, 6);
});
