/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { checksumSunbirdBytes, createSunbirdCloudCrypto, decodeSunbirdBase64Url, decodeSunbirdCloudText } from "../cloud-crypto.mts";
import { SunbirdCloudJsonError } from "../cloud-json-client.mts";
import { prepareManualCloudUpload } from "../cloud-manual-sync.mts";

function fixture(t) {
    const crypto = createSunbirdCloudCrypto("mcc1-" + randomBytes(32).toString("base64url"));
    t.after(crypto.close);
    const nonceSource = () => randomBytes(12);
    const items = new Map();
    const writes = [];
    const toasts = [];
    const sheets = [];
    const reads = [];
    const state = { active: true, units: "metric", css: undefined, respond: () => 0 };

    function storeCiphertext(key, ciphertext, version) {
        const checksum = checksumSunbirdBytes(ciphertext);
        const entry = { key, version, checksum, size: ciphertext.length, etag: `"${version}-${checksum}"`, updatedAt: "2026-12-11T12:00:00.000Z" };
        items.set(key, { entry, ciphertext });
        return entry;
    }

    function store(key, value, version = 1) {
        return storeCiphertext(key, crypto.encrypt(value, nonceSource), version);
    }

    function put(key, upload, isCurrent) {
        writes.push({ key, upload });
        assert.ok(isCurrent());
        const previous = items.get(key)?.entry;
        if (upload.ifMatch !== (previous?.etag ?? "*")) throw new SunbirdCloudJsonError("version_conflict");
        const ciphertext = decodeSunbirdBase64Url(upload.data);
        assert.equal(checksumSunbirdBytes(ciphertext), upload.checksum);
        return storeCiphertext(key, ciphertext, (previous?.version ?? 0) + 1);
    }

    const cloud = {
        async getManifest() {
            reads.push("manifest");
            return { schema: 1, entries: [...items.values()].map(({ entry }) => entry) };
        },
        async getSettings(entry) {
            reads.push("settings");
            const snapshot = items.get("settings");
            if (entry.etag !== snapshot?.entry.etag) throw new SunbirdCloudJsonError("version_conflict");
            return snapshot;
        },
        async putSettings(upload, active) { return put("settings", upload, active); },
        async putQuickCss(upload, active) { return put("quickCss", upload, active); }
    };

    const run = (options = {}) => prepareManualCloudUpload({
        active: () => state.active,
        cloud,
        crypto,
        nonceSource,
        prepareInitialSettings() {
            const units = state.units;
            return { all: { preferences: { UnitConverter: { myUnits: units } }, preview: `UnitConverter ${units}`, isUnchanged: () => units === state.units } };
        },
        themes: {
            quickCss() { return state.css; },
            setQuickCss() { assert.fail("manual upload must not apply QuickCSS"); }
        },
        ui: {
            async showSheet(sheet) { sheets.push(sheet); return state.respond(sheet); },
            toast(message) { toasts.push(message); }
        },
        ...options
    });

    return {
        state, reads, writes, toasts, sheets, cloud, run, store,
        snapshot(key) { return decodeSunbirdCloudText(crypto.decrypt(items.get(key).ciphertext)); }
    };
}

test("manual upload confirms and merges the exact Classic settings revision", async t => {
    const f = fixture(t);
    const previous = f.store("settings", JSON.stringify({
        settings: { plugins: { UnitConverter: { myUnits: "imperial" }, ClassicOnly: { enabled: true } }, themeLinks: ["https://example.invalid"] }
    }), 4);
    await f.run();
    assert.deepEqual(f.reads, ["manifest", "settings"]);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].upload.ifMatch, previous.etag);
    assert.match(f.sheets[0].text, /v4 .* UTC\)/);
    assert.match(f.sheets[0].text, /UnitConverter metric/);
    assert.deepEqual(JSON.parse(f.snapshot("settings")), {
        settings: { plugins: { UnitConverter: { myUnits: "metric" }, ClassicOnly: { enabled: true } }, themeLinks: ["https://example.invalid"] }
    });
    assert.match(f.toasts[0], /envoyée/);
});

test("new settings backup uses create-only CAS and the selected local subset", async t => {
    const f = fixture(t);
    const one = { preferences: { UnitConverter: { myUnits: "metric" } }, preview: "Première valeur", isUnchanged: () => true };
    const all = { preferences: { ...one.preferences, Unindent: { enabled: true } }, preview: "Plusieurs valeurs", isUnchanged: () => true };
    await f.run({ prepareInitialSettings: () => ({ modified: one, all }) });
    assert.deepEqual(f.reads, ["manifest"]);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].upload.ifMatch, "*");
    assert.match(f.sheets.at(-1).text, /Première valeur/);
    assert.deepEqual(JSON.parse(f.snapshot("settings")), { settings: { plugins: one.preferences } });
});

test("manual QuickCSS uploads from a local reader and confirms an intentional clear", async t => {
    const f = fixture(t);
    const previous = f.store("quickCss", "p { color: red }", 3);
    f.state.css = "\n   \t";
    f.state.respond = sheet => sheet.options[0] === "Réglages" ? 1 : 0;
    await f.run();
    assert.deepEqual(f.reads, ["manifest"]);
    assert.equal(f.writes.length, 1);
    assert.deepEqual([f.writes[0].key, f.writes[0].upload.ifMatch], ["quickCss", previous.etag]);
    assert.equal(f.sheets.at(-1).options[0], "Envoyer une feuille QuickCSS vide");
    assert.equal(f.snapshot("quickCss"), "");
});

test("manual upload requires fresh consent after another device changes the previewed revision", async t => {
    const f = fixture(t);
    const previous = f.store("quickCss", "p { color: red }", 3);
    f.state.css = "p { color: green }";
    f.state.respond = sheet => {
        assert.match(sheet.text, /v3/);
        assert.ok(sheet.text.includes(f.state.css));
        f.store("quickCss", "p { color: blue }", 4);
        return 0;
    };
    await f.run({ prepareInitialSettings: undefined });
    assert.deepEqual(f.reads, ["manifest"]);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].upload.ifMatch, previous.etag);
    assert.equal(f.snapshot("quickCss"), "p { color: blue }");
    assert.match(f.toasts[0], /Rouvre l’envoi/);
});

test("cancelling, changing local values or stopping the session during confirmation prevents writes", async t => {
    const f = fixture(t);
    f.state.respond = () => -1;
    await f.run();
    assert.equal(f.writes.length, 0);
    assert.deepEqual(f.toasts, []);

    f.state.respond = () => { f.state.units = "imperial"; return 0; };
    await f.run();
    assert.equal(f.writes.length, 0);
    assert.match(f.toasts[0], /valeurs locales ont changé/);

    f.state.respond = () => { f.state.active = false; return 0; };
    await f.run();
    assert.equal(f.writes.length, 0);
    assert.equal(f.toasts.length, 1);
});

test("a local change during settings merge still prevents the Cloud write", async t => {
    const f = fixture(t);
    f.store("settings", JSON.stringify({ settings: { plugins: { ClassicOnly: { enabled: true } } } }));
    const getSettings = f.cloud.getSettings;
    f.cloud.getSettings = async entry => {
        const snapshot = await getSettings(entry);
        f.state.units = "imperial";
        return snapshot;
    };
    await f.run();
    assert.deepEqual(f.reads, ["manifest", "settings"]);
    assert.deepEqual(f.writes, []);
    assert.match(f.toasts[0], /valeurs locales ont changé/);
});

test("manual upload propagates revoked Cloud credentials to the session owner", async t => {
    const f = fixture(t);
    f.cloud.getManifest = async () => { throw new SunbirdCloudJsonError("unauthorized"); };
    await assert.rejects(f.run(), { code: "unauthorized" });
    assert.deepEqual(f.toasts, []);
    assert.deepEqual(f.sheets, []);
});
