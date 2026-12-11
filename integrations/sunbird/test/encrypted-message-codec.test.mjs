/*
 * Securecord interoperability against Node's independent OpenSSL codecs.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, pbkdf2Sync } from "node:crypto";
import { test } from "node:test";

import {
    decryptMessageBytes, encryptedMessageIterations, encryptMessageBytes, parseEncryptedMessage
} from "../encrypted-message-codec.mts";

const password = Buffer.from("passphrase de test 🧪", "utf8");
const message = Buffer.from("Test Securecord — café, soirée et émoji 🌙.", "utf8");
const salt = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const nonce = Buffer.from(Array.from({ length: 12 }, (_, i) => i + 41));

function codec() {
    const keys = [];
    return {
        keys,
        deriveKey(password, salt, count) {
            const key = pbkdf2Sync(password, salt, count, 32, "sha256");
            keys.push(key);
            return key;
        },
        randomBytes(length) { return length === 12 ? nonce : salt; }
    };
}

function legacyEnvelope(iterationCount, version, { marker = "SC", byteLimit } = {}) {
    const key = pbkdf2Sync(password, salt, iterationCount, 32, "sha256");
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const header = Buffer.alloc(version === 2 ? 5 : 1);
    header[0] = version;
    if (version === 2) {
        header.writeUInt32BE(iterationCount, 1);
        cipher.setAAD(Buffer.from("Securecord:v2"));
    }
    const raw = Buffer.concat([header, salt, nonce, cipher.update(message), cipher.final(), cipher.getAuthTag()]);
    const encoded = (byteLimit ? raw.subarray(0, byteLimit) : raw).toString("base64");
    return marker === "SC" ? "SC:" + encoded + ":SC" : "🔒SECURE:" + encoded + ":ENDSECURE";
}

test("decodes Classic v1 and v2 from an independent PBKDF2/AES-GCM implementation", () => {
    const native = codec();
    const legacy = legacyEnvelope(200_000, 1, { marker: "legacy" });
    assert.equal(parseEncryptedMessage(legacy, false), undefined);
    assert.deepEqual(Buffer.from(decryptMessageBytes(native, password, legacy)), message);
    for (const iterations of encryptedMessageIterations) {
        const original = legacyEnvelope(iterations, 2);
        assert.equal(parseEncryptedMessage(original).iterations, iterations);
        assert.deepEqual(Buffer.from(decryptMessageBytes(native, password, original)), message);
    }
    assert.ok(native.keys.every(key => key.every(byte => byte === 0)));
});

test("emits byte-for-byte compatible v2 metadata and a ciphertext readable by Classic", () => {
    const native = codec();
    const standard = encryptMessageBytes(native, password, message, { urlSafe: false, iterations: 310_000 });
    assert.equal(standard, legacyEnvelope(310_000, 2));
    const urlSafe = encryptMessageBytes(native, password, message);
    const wire = Buffer.from(urlSafe.slice(3, -3), "base64url");
    assert.equal(wire[0], 2);
    assert.equal(wire.readUInt32BE(1), 200_000);
    assert.deepEqual(wire.subarray(5, 37), salt);
    assert.deepEqual(wire.subarray(37, 49), nonce);
    const key = pbkdf2Sync(password, salt, 200_000, 32, "sha256");
    const decoder = createDecipheriv("aes-256-gcm", key, nonce);
    decoder.setAAD(Buffer.from("Securecord:v2"));
    decoder.setAuthTag(wire.subarray(-16));
    assert.deepEqual(Buffer.concat([decoder.update(wire.subarray(49, -16)), decoder.final()]), message);
    assert.ok(native.keys.every(key => key.every(byte => byte === 0)));
});

test("rejects malformed or costly envelopes before requesting a key", () => {
    const native = { deriveKey() { assert.fail("Malformed inputs must not invoke PBKDF2"); } };
    const envelope = legacyEnvelope(200_000, 2);
    const raw = Buffer.from(envelope.slice(3, -3), "base64");
    for (const iterations of [0, 99999, 1000001, 0xffff_ffff]) {
        raw.writeUInt32BE(iterations, 1);
        assert.throws(() => decryptMessageBytes(native, password, "SC:" + raw.toString("base64") + ":SC"), /Format/);
    }
    for (const value of ["SC::SC", "SC:abc_++=:SC", "SC:" + "A".repeat(2000) + ":SC", legacyEnvelope(200_000, 2, { byteLimit: 61 })]) {
        assert.throws(() => decryptMessageBytes(native, password, value), /Format/);
    }
    assert.throws(() => encryptMessageBytes(native, password, new Uint8Array(1900)), /taille/);
});

test("authenticates tampered messages and wipes temporary keys even on failure", () => {
    const native = codec();
    const encrypted = encryptMessageBytes(native, password, message);
    const raw = Buffer.from(encrypted.slice(3, -3), "base64url");
    raw[51] ^= 0x80;
    assert.throws(() => decryptMessageBytes(native, password, "SC:" + raw.toString("base64url") + ":SC"));
    assert.throws(() => decryptMessageBytes(native, Uint8Array.of(42), encrypted));
    assert.ok(native.keys.every(key => key.every(byte => byte === 0)));
    assert.throws(() => encryptMessageBytes(native, password, new Uint8Array()), /vide/);
    const empty = encryptMessageBytes(native, password, new Uint8Array(), { allowEmpty: true });
    assert.deepEqual(decryptMessageBytes(native, password, empty), new Uint8Array());
});
