/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";

import {
    checksumSunbirdBytes,
    createSunbirdCloudCrypto,
    decodeSunbirdBase64Url,
    encodeSunbirdBase64Url
} from "../cloud-crypto.mts";
import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";

async function signConsentWithWebCrypto(key, discordId, scope) {
    const encoder = new TextEncoder();
    const salt = encoder.encode("Midnightcord Cloud v1");
    async function derive(input, info) {
        const material = await crypto.subtle.importKey("raw", input, "HKDF", false, ["deriveBits"]);
        return crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(info) }, material, 256);
    }
    const encryption = await derive(Buffer.from(key.slice(5), "base64url"), "encryption");
    const signing = await derive(encryption, "gif-teams-consent-hmac-v1");
    const hmac = await crypto.subtle.importKey("raw", signing, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return Buffer.from(await crypto.subtle.sign("HMAC", hmac, encoder.encode(`midnightcord-gif-teams-consent-v1:${discordId}:${scope}`))).toString("base64url");
}

test("the portable cipher reads Cloud v1 backups produced by the existing WebCrypto client", async () => {
    const key = cloudCrypto.createCloudKey();
    const settings = '{"settings":{"name":"Résumé 🔒","enabled":true}}';
    const ciphertext = await cloudCrypto.encryptCloudPayload(key, settings);
    const portable = createSunbirdCloudCrypto(key);
    try {
        assert.equal(portable.getAuthorization(), await cloudCrypto.deriveCloudAuthorization(key));
        assert.equal(portable.getFingerprint(), await cloudCrypto.getCloudFingerprint(key));
        assert.equal(checksumSunbirdBytes(ciphertext), await cloudCrypto.checksumBytes(ciphertext));
        assert.equal(new TextDecoder().decode(portable.decrypt(ciphertext)), settings);
        assert.deepEqual(decodeSunbirdBase64Url(encodeSunbirdBase64Url(ciphertext)), ciphertext);
    } finally {
        portable.close();
    }
    assert.equal(portable.getAuthorization(), null);
    assert.equal(portable.getFingerprint(), null);
    assert.throws(() => portable.decrypt(ciphertext), /fermée/);
});

test("GIF Teams authorizations match WebCrypto byte for byte and remain scoped to Discord accounts", async () => {
    const key = cloudCrypto.createCloudKey();
    const sameCloud = createSunbirdCloudCrypto(key);
    const otherCloud = createSunbirdCloudCrypto(cloudCrypto.createCloudKey());
    const first = "12345678901234567";
    const second = "18446744073709551615";
    try {
        const firstToken = sameCloud.getGifTeamsAuthorization(first);
        const secondToken = sameCloud.getGifTeamsAuthorization(second);
        assert.equal(firstToken, await cloudCrypto.deriveGifTeamsAuthorization(key, first));
        assert.equal(secondToken, await cloudCrypto.deriveGifTeamsAuthorization(key, second));
        assert.notEqual(firstToken, sameCloud.getAuthorization());
        assert.notEqual(firstToken, secondToken);
        assert.notEqual(firstToken, otherCloud.getGifTeamsAuthorization(first));
    } finally {
        sameCloud.close();
        otherCloud.close();
    }
    assert.equal(sameCloud.getGifTeamsAuthorization(first), null);
});

test("GIF Teams derivation rejects invalid or noncanonical account IDs", () => {
    const session = createSunbirdCloudCrypto(cloudCrypto.createCloudKey());
    try {
        for (const id of ["", "01234567890123456", "1234567890123456", "12345678901234567\n", "+12345678901234567",
            "18446744073709551616", "123456789012345678901", "１２３４５６７８９０１２３４５６７", 12345678901234567, null]) {
            assert.throws(() => session.getGifTeamsAuthorization(id), { message: "Compte Discord indisponible." });
        }
    } finally {
        session.close();
    }
});

test("remembered GIF Teams consent matches WebCrypto and binds the exact scope, account and Cloud key", async () => {
    const key = cloudCrypto.createCloudKey();
    const account = "12345678901234567";
    const otherAccount = "18446744073709551615";
    const scopes = ["read", "membership", "invitations", "sharing", "management"];
    const current = createSunbirdCloudCrypto(key);
    const reopened = createSunbirdCloudCrypto(key);
    const otherCloud = createSunbirdCloudCrypto(cloudCrypto.createCloudKey());
    try {
        const proofs = scopes.map(scope => current.signGifTeamsConsent(account, scope));
        const reference = await Promise.all(scopes.map(scope => signConsentWithWebCrypto(key, account, scope)));
        assert.deepEqual(proofs, reference);
        assert.ok(proofs.every(proof => /^[A-Za-z0-9_-]{43}$/.test(proof) && decodeSunbirdBase64Url(proof).length === 32));
        assert.equal(new Set(proofs).size, scopes.length);
        assert.deepEqual(scopes.map(scope => reopened.signGifTeamsConsent(account, scope)), proofs);
        assert.notEqual(current.signGifTeamsConsent(otherAccount, "management"), proofs.at(-1));
        assert.notEqual(otherCloud.signGifTeamsConsent(account, "management"), proofs.at(-1));
        assert.notEqual(current.getGifTeamsAuthorization(account), proofs[0]);
    } finally {
        current.close();
        reopened.close();
        otherCloud.close();
    }
    assert.equal(current.signGifTeamsConsent(account, "read"), null);
});

test("remembered GIF Teams consent refuses invalid account and scope metadata", () => {
    const session = createSunbirdCloudCrypto(cloudCrypto.createCloudKey());
    try {
        assert.throws(() => session.signGifTeamsConsent("01234567890123456", "read"), { message: "Compte Discord indisponible." });
        for (const scope of ["", " read", "read\n", "Read", "write", "manage", "sharing:management", "__proto__", null]) {
            assert.throws(() => session.signGifTeamsConsent("12345678901234567", scope), { message: "Portée Teams GIF invalide." });
        }
    } finally {
        session.close();
    }
});

test("rejects malformed, corrupted and cross-account backups", async () => {
    const key = cloudCrypto.createCloudKey();
    const ciphertext = await cloudCrypto.encryptCloudPayload(key, "{}");
    const wrongAccount = createSunbirdCloudCrypto(cloudCrypto.createCloudKey());
    const session = createSunbirdCloudCrypto(key);
    try {
        assert.throws(() => createSunbirdCloudCrypto("mcc1-placeholder"), /Clé Cloud invalide/);
        assert.throws(() => decodeSunbirdBase64Url("YQ=="), /Encodage Cloud invalide/);
        assert.throws(() => decodeSunbirdBase64Url("YR"), /Encodage Cloud invalide/);
        assert.throws(() => session.decrypt(ciphertext.subarray(0, 9)), /Sauvegarde Cloud invalide/);
        assert.throws(() => wrongAccount.decrypt(ciphertext), /Impossible d’authentifier/);
        const changed = ciphertext.slice();
        changed[changed.length - 1] ^= 1;
        assert.throws(() => session.decrypt(changed), /Impossible d’authentifier/);
    } finally {
        wrongAccount.close();
        session.close();
    }
});

test("native writes use the supplied nonce and keep the original WebCrypto format", async () => {
    const key = cloudCrypto.createCloudKey();
    const native = createSunbirdCloudCrypto(key);
    const nonce = new Uint8Array(randomBytes(12));
    const input = '{"réglages":"écriture native 🩵"}';
    try {
        const ciphertext = native.encrypt(input, () => nonce);
        assert.deepEqual(ciphertext.subarray(1, 13), nonce);
        assert.equal(await cloudCrypto.decryptCloudPayload(key, ciphertext), input);
        assert.throws(() => native.encrypt(input, () => nonce), /nonce déjà utilisé/);
        assert.throws(() => native.encrypt(input, () => new Uint8Array(12)), /source d’aléa/);
        assert.throws(() => native.encrypt(input, () => new Uint8Array(13).fill(1)), /source d’aléa/);
    } finally {
        native.close();
    }
    assert.throws(() => native.encrypt(input, () => nonce), /fermée/);
});

test("the bundled cipher and UTF-8 fallback run without browser or Node runtime globals", async () => {
    const key = cloudCrypto.createCloudKey();
    const settings = '{"settings":{"unicode":"Réglages 🩵"}}';
    const ciphertext = await cloudCrypto.encryptCloudPayload(key, settings);
    const discordId = "123456789012345678";
    const { outputFiles } = await build({
        entryPoints: [fileURLToPath(new URL("../cloud-crypto.mts", import.meta.url))],
        bundle: true,
        platform: "neutral",
        target: "es2020",
        format: "iife",
        globalName: "portable",
        write: false
    });
    const boundaryText = "x".repeat(8_191) + "🩵" + "é".repeat(8_192) + "fin";
    const isolated = { key, discordId, bytes: Array.from(ciphertext), boundaryBytes: Array.from(Buffer.from(boundaryText)) };
    const source = [
        outputFiles[0].text,
        "const session = portable.createSunbirdCloudCrypto(key);",
        "try {",
        "    let invalidUtf8 = false;",
        "    try { portable.decodeSunbirdCloudText(new Uint8Array([0xc3, 0x28])); } catch { invalidUtf8 = true; }",
        '    if (!invalidUtf8) throw new Error("Malformed UTF-8 was accepted");',
        "    const decoded = portable.decodeSunbirdCloudText(session.decrypt(new Uint8Array(bytes)));",
        "    const ciphertext = Array.from(session.encrypt(decoded, () => new Uint8Array(12).fill(2)));",
        "    const boundary = portable.decodeSunbirdCloudText(new Uint8Array(boundaryBytes));",
        "    ({ ciphertext, boundary, teams: session.getGifTeamsAuthorization(discordId), consent: session.signGifTeamsConsent(discordId, 'sharing') });",
        "} finally { session.close(); }"
    ].join("\n");
    const result = runInNewContext(source, isolated);
    assert.equal(await cloudCrypto.decryptCloudPayload(key, new Uint8Array(result.ciphertext)), settings);
    assert.equal(result.boundary, boundaryText);
    assert.equal(result.teams, await cloudCrypto.deriveGifTeamsAuthorization(key, discordId));
    assert.equal(result.consent, await signConsentWithWebCrypto(key, discordId, "sharing"));
});
