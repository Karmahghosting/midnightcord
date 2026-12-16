/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { checksumSunbirdBytes, createSunbirdCloudCrypto, decodeSunbirdBase64Url, encodeSunbirdBase64Url } from "../cloud-crypto.mts";
import { createSunbirdCloudJsonClient } from "../cloud-json-client.mts";
import { createSunbirdCloudJsonSettings, readSunbirdCloudJsonQuickCss, readSunbirdCloudJsonSettings, readSunbirdCloudSettingsSnapshot, writeSunbirdCloudJsonQuickCss, writeSunbirdCloudJsonSettings } from "../cloud-json-restore.mts";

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
            enabledThemes: ["Nuit.css", "Aurore.theme.json", "Nuit.theme.css", "..\\secret.theme.css", "invisible\u202e.theme.css"],
            themeLinks: ["https://example.invalid/ignore.theme.css"]
        }
    }));
    t.after(session.close);
    assert.deepEqual(await readSunbirdCloudSettingsSnapshot(client, session, entry), {
        enabledThemes: ["Nuit.theme.css", "Aurore.theme.json"],
        preferences: { UnitConverter: { myUnits: "metric" } }
    });
});

test("direct Cloud URL pattern reads and writes compare canonically and preserve Classic arrays and unrelated options", async t => {
    const key = createCloudKey();
    const initial = [{ pattern: " First.Example.invalid/* ", color: "#EB7396" }];
    const final = [{ pattern: "second.example.invalid", color: "#0055cc" }];
    const original = { settings: { plugins: { UrlHighlighter: { enabled: true, highlightEmbeds: true, patterns: initial } } } };
    const { client, entry, session } = await fixture("settings", JSON.stringify(original), key);
    t.after(session.close);
    assert.deepEqual((await readSunbirdCloudSettingsSnapshot(client, session, entry)).preferences, {
        UrlHighlighter: { enabled: true, highlightEmbeds: true, patterns: JSON.stringify([{ pattern: "first.example.invalid/*", color: "#eb7396" }]) }
    });

    let updated;
    const cloud = { ...client, async putSettings(body) {
        assert.equal(body.ifMatch, entry.etag);
        assert.equal(updated, undefined);
        updated = JSON.parse(await decryptCloudPayload(key, decodeSunbirdBase64Url(body.data)));
        return { etag: "new" };
    } };
    assert.equal(await writeSunbirdCloudJsonSettings(cloud, session, entry, { UrlHighlighter: { patterns: JSON.stringify(initial, null, 2) } },
        () => randomBytes(12), () => true), entry.etag);
    assert.equal(updated, undefined);
    assert.equal(await writeSunbirdCloudJsonSettings(cloud, session, entry, { UrlHighlighter: { boldUrls: true, patterns: JSON.stringify(final) } },
        () => randomBytes(12), () => true), "new");
    assert.deepEqual(updated, { settings: { plugins: { UrlHighlighter: { enabled: true, highlightEmbeds: true, boldUrls: true, patterns: final } } } });
});

test("direct Cloud marks a URL list that is not a Classic array as unsupported", async t => {
    const { client, entry, session } = await fixture("settings", JSON.stringify({
        settings: { plugins: { UrlHighlighter: { enabled: true, patterns: '[{"pattern":"example.invalid","color":"#332211"}]' } } }
    }));
    t.after(session.close);
    assert.deepEqual(await readSunbirdCloudSettingsSnapshot(client, session, entry), {
        preferences: { UrlHighlighter: { enabled: true } }, enabledThemes: undefined, unsupportedSettings: ["urlHighlighterPatterns"]
    });
});

test("native settings writer creates only the confirmed Classic fields in a validated first revision", async t => {
    const key = createCloudKey();
    const session = createSunbirdCloudCrypto(key);
    t.after(session.close);
    const regexRules = [{ find: "/^mot$/i", replace: "texte", onlyIfIncludes: "", scope: "myMessages" }];
    const tag = { name: "salut", message: "Bonjour {{nom}} !" };
    const patterns = [{ pattern: "example.invalid", color: "#eb7396" }];
    const chosen = {
        UnitConverter: { myUnits: "metric" },
        CustomTimestamps: { formats: { sameDayFormat: "dddd HH:mm" } },
        Unindent: { enabled: false },
        TextReplace: { regexRules: JSON.stringify(regexRules) },
        CustomCommands: { tagsList: JSON.stringify([{ name: tag.name, body: tag.message }]) },
        UrlHighlighter: { patterns: JSON.stringify(patterns) }
    };
    const nonce = randomBytes(12);
    let creation, ciphertext;
    let requests = 0;
    const cloud = createSunbirdCloudJsonClient(async (url, init) => {
        requests++;
        assert.equal(url, "https://api.midnightcord.fr/v1/cloud/data/settings");
        assert.equal(init.method, "PUT");
        assert.equal(init.headers.Authorization, `Bearer ${session.getAuthorization()}`);
        assert.equal(init.headers["Content-Type"], "application/vnd.midnightcord.cloud+json");
        assert.equal(init.headers["If-Match"], "*");
        const upload = JSON.parse(init.body);
        assert.deepEqual(Object.keys(upload), ["data"]);
        const bytes = decodeSunbirdBase64Url(upload.data);
        assert.equal(bytes[0], 1);
        assert.deepEqual(bytes.subarray(1, 13), Uint8Array.from(nonce));
        const checksum = checksumSunbirdBytes(bytes);
        assert.equal(init.headers["X-Midnightcord-Checksum"], checksum);
        assert.deepEqual(JSON.parse(await decryptCloudPayload(key, bytes)), {
            settings: { plugins: { ...chosen, TextReplace: { regexRules }, CustomCommands: { tagsList: { salut: tag } }, UrlHighlighter: { patterns } } }
        });
        creation = { key: "settings", version: 1, checksum, size: bytes.length,
            etag: `"1-${checksum}"`, updatedAt: "2026-12-11T12:00:00.000Z" };
        return { status: 201, ok: true, text: () => JSON.stringify(creation) };
    }, session.getAuthorization);
    const observe = { encrypt(text, entropy) { return ciphertext = session.encrypt(text, entropy); } };
    const created = await createSunbirdCloudJsonSettings(cloud, observe, chosen, () => nonce, () => true);
    assert.deepEqual(created, { entry: creation, preferences: chosen });
    assert.notEqual(created.preferences, chosen);
    assert.notEqual(created.preferences.UnitConverter, chosen.UnitConverter);
    assert.equal(requests, 1);
    assert.ok(ciphertext.every(byte => byte === 0));
});

test("native first backup refuses empty, malformed or partially unsupported choices before encrypting", async () => {
    const cloud = { putSettings() { assert.fail("unexpected upload"); } };
    const session = { encrypt() { assert.fail("unexpected encryption"); } };
    const nonce = () => assert.fail("unexpected nonce");
    for (const choices of [
        {},
        { UnitConverter: {} },
        { UnitConverter: { myUnits: "metric", enabled: "yes" } },
        { UnitConverter: { myUnits: "metric", privateValue: "local-only" } },
        { UnitConverter: { myUnits: "metric" }, UnsupportedPlugin: { enabled: true } },
        { Unindent: { enabled: true }, CustomTimestamps: { formats: {} } },
        { CustomTimestamps: { formats: { sameDayFormat: "valid", unknownFormat: "invalid" } } },
        { Unindent: { enabled: true }, CustomCommands: { tagsList: "[{\"name\":\"invalid\",\"body\":\"{{invalide param}}\"}]" } },
        JSON.parse('{"UnitConverter":{"myUnits":"metric","__proto__":{}}}'),
        null
    ]) {
        await assert.rejects(createSunbirdCloudJsonSettings(cloud, session, choices, nonce, () => true),
            error => error.code === "invalid_request");
    }
});

test("native first backup does not overwrite a winning Classic write or accept an unverified revision", async t => {
    const session = createSunbirdCloudCrypto(createCloudKey());
    t.after(session.close);
    const chosen = { UnitConverter: { myUnits: "metric" } };
    let packets = 0;
    let ciphertext;
    const observe = { encrypt(text, entropy) { return ciphertext = session.encrypt(text, entropy); } };
    const nonce = () => randomBytes(12);
    const cloud = createSunbirdCloudJsonClient(async (_, init) => {
        packets++;
        assert.equal(init.headers["If-Match"], "*");
        return { status: 412, ok: false, text: () => assert.fail("conflict body read") };
    }, session.getAuthorization);
    await assert.rejects(createSunbirdCloudJsonSettings(cloud, observe, chosen, nonce, () => true),
        error => error.code === "version_conflict");
    assert.equal(packets, 1);
    assert.ok(ciphertext.every(byte => byte === 0));

    const wrongEntry = createSunbirdCloudJsonClient(async (_, init) => {
        const { data } = JSON.parse(init.body);
        const bytes = decodeSunbirdBase64Url(data);
        const checksum = checksumSunbirdBytes(bytes);
        return { status: 201, ok: true, text: () => JSON.stringify({
            key: "settings", version: 2, checksum, size: bytes.length,
            etag: `"2-${checksum}"`, updatedAt: "2026-12-11T12:00:00.000Z"
        }) };
    }, session.getAuthorization);
    await assert.rejects(createSunbirdCloudJsonSettings(wrongEntry, observe, chosen, nonce, () => true),
        error => error.code === "invalid_response");
    assert.ok(ciphertext.every(byte => byte === 0));
});

test("native first backup stops on account change and never returns a stale acknowledgement", async t => {
    const session = createSunbirdCloudCrypto(createCloudKey());
    t.after(session.close);
    const chosen = { UnitConverter: { myUnits: "imperial" } };
    let active = true;
    let ciphertext;
    const observe = { encrypt(text, entropy) { return ciphertext = session.encrypt(text, entropy); } };
    const never = { putSettings() { assert.fail("unexpected upload"); } };
    await assert.rejects(createSunbirdCloudJsonSettings(never, observe, chosen, () => {
        active = false;
        return randomBytes(12);
    }, () => active), error => error.code === "credential_changed");
    assert.ok(ciphertext.every(byte => byte === 0));

    active = true;
    const inFlight = createSunbirdCloudJsonClient(async (_, init) => {
        const { data } = JSON.parse(init.body);
        const bytes = decodeSunbirdBase64Url(data);
        const checksum = checksumSunbirdBytes(bytes);
        active = false;
        return { status: 201, ok: true, text: () => JSON.stringify({
            key: "settings", version: 1, checksum, size: bytes.length,
            etag: `"1-${checksum}"`, updatedAt: "2026-12-11T12:00:00.000Z"
        }) };
    }, session.getAuthorization);
    await assert.rejects(createSunbirdCloudJsonSettings(inFlight, observe, chosen, () => randomBytes(12), () => active),
        error => error.code === "credential_changed");
    assert.ok(ciphertext.every(byte => byte === 0));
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
