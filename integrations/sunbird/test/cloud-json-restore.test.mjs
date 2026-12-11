/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { checksumSunbirdBytes, createSunbirdCloudCrypto, decodeSunbirdBase64Url, encodeSunbirdBase64Url } from "../cloud-crypto.mts";
import { createSunbirdCloudJsonClient } from "../cloud-json-client.mts";
import { readSunbirdCloudJsonQuickCss, readSunbirdCloudJsonSettings, readSunbirdCloudSettingsSnapshot, writeSunbirdCloudJsonQuickCss } from "../cloud-json-restore.mts";

const { createCloudKey, decryptCloudPayload, encryptCloudPayload } = cloudCrypto;

async function fixture(item, plaintext, key = createCloudKey()) {
    const bytes = await encryptCloudPayload(key, plaintext);
    const checksum = checksumSunbirdBytes(bytes);
    const entry = { key: item, version: 3, size: bytes.length, checksum, etag: `"3-${checksum}"`, updatedAt: "2026-12-11T12:00:00.000Z" };
    const data = encodeSunbirdBase64Url(bytes);
    const session = createSunbirdCloudCrypto(key);
    const client = createSunbirdCloudJsonClient(async (url, init) => {
        assert.equal(url, `https://api.midnightcord.fr/v1/cloud/data/${item}`);
        assert.equal(init.method, "GET");
        assert.equal(init.headers.Authorization, `Bearer ${session.getAuthorization()}`);
        return { status: 200, ok: true, text: () => JSON.stringify({ entry, data }) };
    }, session.getAuthorization);
    return { client, entry, session };
}

test("native settings reader preserves absent fields and wipes its decrypted buffer", async t => {
    const { client, entry, session } = await fixture("settings", JSON.stringify({
        settings: { plugins: { UnitConverter: { myUnits: "metric" }, UnsupportedPlugin: { enabled: true } } }
    }));
    t.after(session.close);
    let decrypted;
    const observe = { decrypt(bytes) { return decrypted = session.decrypt(bytes); } };
    assert.deepEqual(await readSunbirdCloudJsonSettings(client, observe, entry), { UnitConverter: { myUnits: "metric" } });
    assert.ok(decrypted.length > 0);
    assert.ok(decrypted.every(byte => byte === 0));
    await assert.rejects(readSunbirdCloudJsonSettings({ getSettings: () => assert.fail("unexpected fetch") }, observe),
        error => error.code === "invalid_request");
});

test("the Cloud snapshot carries unique installed-theme IDs without links or file paths", async t => {
    const { client, entry, session } = await fixture("settings", JSON.stringify({
        settings: {
            plugins: { UnitConverter: { myUnits: "metric" } },
            enabledThemes: ["Nuit.theme.css", "Aurore.theme.json", "Nuit.theme.css", "..\\secret.theme.css", "invisible\u202e.theme.css"],
            themeLinks: ["https://example.invalid/ignore.theme.css"]
        }
    }));
    t.after(session.close);
    assert.deepEqual(await readSunbirdCloudSettingsSnapshot(client, session, entry), {
        enabledThemes: ["Nuit.theme.css", "Aurore.theme.json"],
        preferences: { UnitConverter: { myUnits: "metric" } }
    });
});

test("native QuickCSS reader decrypts standard Cloud payloads and preserves nonempty UTF-8", async t => {
    for (const [css, expected] of [[".test { content: 'étoile'; }\r\n", ".test { content: 'étoile'; }\r\n"], ["\r\n   \t", ""], ["", ""]]) {
        const { client, entry, session } = await fixture("quickCss", css);
        t.after(session.close);
        let decrypted;
        const observe = { decrypt(bytes) { return decrypted = session.decrypt(bytes); } };
        assert.equal(await readSunbirdCloudJsonQuickCss(client, observe, entry), expected);
        assert.ok(decrypted.every(byte => byte === 0));
    }
});

test("native QuickCSS reader rejects invalid text and wipes plaintext even on failure", async t => {
    const { client, entry, session } = await fixture("quickCss", ".valid {}");
    t.after(session.close);
    for (const invalid of [Uint8Array.of(0xff), new TextEncoder().encode(".invalid {\0}"), new Uint8Array(256 * 1024 + 1).fill(0x61)]) {
        await assert.rejects(readSunbirdCloudJsonQuickCss(client, { decrypt: () => invalid }, entry), /QuickCSS du Cloud est invalide/);
        assert.ok(invalid.every(byte => byte === 0));
    }
});

test("failed authentication and stale manifests never yield CSS", async t => {
    const { client, entry, session } = await fixture("quickCss", ".fixture {}");
    const otherSession = createSunbirdCloudCrypto(createCloudKey());
    t.after(session.close);
    t.after(otherSession.close);
    await assert.rejects(readSunbirdCloudJsonQuickCss(client, otherSession, entry), /authentifier/);
    await assert.rejects(readSunbirdCloudJsonQuickCss(client, { decrypt: () => assert.fail("unexpected decryption") }, {
        ...entry, version: 2, etag: `"2-${entry.checksum}"`
    }), error => error.code === "version_conflict");
});

test("native QuickCSS writer uses an authenticated v1 envelope and preserves the exact UTF-8 bytes", async t => {
    const key = createCloudKey();
    const { entry, session } = await fixture("quickCss", ".previous {}", key);
    t.after(session.close);
    const css = ".test::after { content: 'étoile 🌙'; }\r\n";
    const nonce = new Uint8Array(12).fill(42);
    let packets = 0;
    let ciphertext;
    const cloud = createSunbirdCloudJsonClient(async (url, init) => {
        packets++;
        assert.equal(url, "https://api.midnightcord.fr/v1/cloud/data/quickCss");
        assert.equal(init.method, "PUT");
        assert.equal(init.headers["If-Match"], entry.etag);
        assert.equal(init.headers.Authorization, `Bearer ${session.getAuthorization()}`);
        assert.doesNotMatch(init.body, /étoile|previous/);
        const { data } = JSON.parse(init.body);
        const bytes = decodeSunbirdBase64Url(data);
        const checksum = checksumSunbirdBytes(bytes);
        assert.equal(init.headers["X-Midnightcord-Checksum"], checksum);
        assert.deepEqual(bytes.subarray(1, 13), nonce);
        assert.equal(await decryptCloudPayload(key, bytes), css);
        const etag = `"${entry.version + 1}-${checksum}"`;
        return { status: 200, ok: true, text: () => JSON.stringify({
            ...entry, version: entry.version + 1, etag, checksum, size: bytes.length
        }) };
    }, session.getAuthorization);
    const observe = { encrypt(text, entropy) { return ciphertext = session.encrypt(text, entropy); } };
    const updated = await writeSunbirdCloudJsonQuickCss(cloud, observe, entry, css, () => nonce, () => true);
    assert.match(updated, /^"4-[A-Za-z0-9_-]{43}"$/);
    assert.equal(packets, 1);
    assert.ok(ciphertext.every(byte => byte === 0));
});

test("native QuickCSS writer creates an absent item and stores a genuine cleared revision", async t => {
    const key = createCloudKey();
    const session = createSunbirdCloudCrypto(key);
    t.after(session.close);
    let remote;
    const received = [];
    const cloud = createSunbirdCloudJsonClient(async (url, init) => {
        assert.equal(url, "https://api.midnightcord.fr/v1/cloud/data/quickCss");
        assert.equal(init.method, "PUT");
        assert.equal(init.headers["If-Match"], remote?.etag ?? "*");
        const { data } = JSON.parse(init.body);
        const bytes = decodeSunbirdBase64Url(data);
        received.push(await decryptCloudPayload(key, bytes));
        const version = (remote?.version ?? 0) + 1;
        const checksum = checksumSunbirdBytes(bytes);
        remote = { key: "quickCss", version, checksum, size: bytes.length,
            etag: `"${version}-${checksum}"`, updatedAt: "2026-12-11T12:00:00.000Z" };
        return { status: version === 1 ? 201 : 200, ok: true, text: () => JSON.stringify(remote) };
    }, session.getAuthorization);
    let count = 0;
    const nonce = () => new Uint8Array(12).fill(++count);
    assert.equal(await writeSunbirdCloudJsonQuickCss(cloud, session, null, ".created {}", nonce, () => true), remote.etag);
    assert.equal(await writeSunbirdCloudJsonQuickCss(cloud, session, remote, " \r\n\t", nonce, () => true), remote.etag);
    assert.equal(remote.size, 29);
    assert.equal(remote.version, 2);
    assert.deepEqual(received, [".created {}", ""]);
});

test("native QuickCSS writer rejects invalid encoding, wrong entries and oversized UTF-8 before encryption", async () => {
    const checksum = "D".repeat(42) + "A";
    const entry = { key: "quickCss", etag: `"3-${checksum}"`, checksum, version: 3 };
    const cloud = { putQuickCss() { assert.fail("unexpected upload"); } };
    const session = { encrypt() { assert.fail("unexpected encryption"); } };
    const nonce = () => assert.fail("unexpected nonce");
    for (const [css, expected] of [
        [".invalid {\0}", "invalid_request"],
        [".invalid {\ud83c}", "invalid_request"], [".invalid {\udf19}", "invalid_request"],
        ["é".repeat(128 * 1024 + 1), "capacity"], ["x".repeat(256 * 1024 + 1), "capacity"]
    ]) await assert.rejects(writeSunbirdCloudJsonQuickCss(cloud, session, entry, css, nonce, () => true), error => error.code === expected);

    for (const invalid of [undefined, { ...entry, key: "settings" }, { ...entry, etag: "*" }]) {
        await assert.rejects(writeSunbirdCloudJsonQuickCss(cloud, session, invalid, ".ok {}", nonce, () => true),
            error => error.code === "invalid_request");
    }
});

test("native QuickCSS writer wipes its envelope if the account changed while obtaining an IV", async () => {
    const checksum = "D".repeat(42) + "A";
    const entry = { key: "quickCss", etag: `"3-${checksum}"`, checksum, version: 3 };
    const cloud = { putQuickCss() { assert.fail("unexpected upload"); } };
    let active = true;
    const ciphertext = new Uint8Array(64).fill(7);
    const session = { encrypt(_, entropy) { entropy(); return ciphertext; } };
    const nonce = () => { active = false; return new Uint8Array(12).fill(1); };
    await assert.rejects(writeSunbirdCloudJsonQuickCss(cloud, session, entry, ".ok {}", nonce, () => active),
        error => error.code === "credential_changed");
    assert.ok(ciphertext.every(byte => byte === 0));
});
