/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { registerSunbirdCloudDirect } from "../cloud-direct-sync.mts";
import { cloudThemeMirrorTitle, cloudThemeUploadTitle } from "../cloud-manual-theme.mts";

const { checksumBytes, createCloudKey, decryptCloudPayload, deriveCloudAuthorization, encryptCloudPayload } = cloudCrypto;
const account = "123456789012345678";
const otherAccount = "223456789012345678";
const channel = "323456789012345678";
const selectedFile = "Nuit.theme.css";
const baseSettings = {
    settings: {
        enabledThemes: ["Première.css", "Aurore.theme.css", "Paysage.theme.json"],
        plugins: { ClassicOnly: { enabled: true }, UnitConverter: { myUnits: "imperial" } },
        themeLinks: ["https://example.invalid/ignore.theme.css"],
        pinnedThemes: ["Aurore.theme.css"]
    },
    extra: { fixture: true }
};

async function fixture(t, { foreground = true, themesSupported = true } = {}) {
    const key = createCloudKey();
    const authorization = await deriveCloudAuthorization(key);
    const state = {
        account,
        mode: "Transferts manuels",
        activeFiles: [{ id: selectedFile, name: "Un libellé hors sauvegarde", active: true }],
        review: () => 0,
        beforeWrite: async () => {},
        onNonce: () => {},
        available: true
    };
    const requests = [], previews = [], notices = [];
    let remote, command;

    async function replaceBackup(settings) {
        const ciphertext = await encryptCloudPayload(key, JSON.stringify(settings));
        const checksum = await checksumBytes(ciphertext);
        const version = (remote?.entry.version ?? 0) + 1;
        const entry = {
            key: "settings", version, checksum, etag: `"${version}-${checksum}"`,
            updatedAt: "2026-12-11T13:14:15.000Z", size: ciphertext.byteLength
        };
        remote = { entry, data: Buffer.from(ciphertext).toString("base64url") };
    }

    await replaceBackup(baseSettings);
    const cloud = registerSunbirdCloudDirect({
        commands: { register(registered) { command = registered; } },
        async fetch(url, init) {
            const address = new URL(url);
            assert.equal(address.origin, "https://api.midnightcord.fr");
            assert.equal(address.search, "");
            assert.ok(init.headers.Authorization === "Bearer " + authorization);
            requests.push({ path: address.pathname, method: init.method, match: init.headers["If-Match"], body: init.body });

            const reply = (value, status = 200) => ({ status, ok: status < 300, text: () => JSON.stringify(value) });
            if (address.pathname === "/v1/cloud/manifest" && init.method === "GET") {
                return reply({ schema: 1, entries: state.available ? [remote.entry] : [] });
            }
            assert.equal(address.pathname, "/v1/cloud/data/settings");
            if (init.method === "GET") return reply(remote);
            assert.equal(init.method, "PUT");
            await state.beforeWrite();
            if (init.headers["If-Match"] !== remote.entry.etag) return reply({}, 412);
            const { data } = JSON.parse(init.body);
            const ciphertext = Buffer.from(data, "base64url");
            const checksum = await checksumBytes(ciphertext);
            assert.equal(checksum, init.headers["X-Midnightcord-Checksum"]);
            const version = remote.entry.version + 1;
            const entry = { ...remote.entry, version, checksum, etag: `"${version}-${checksum}"`, size: ciphertext.byteLength };
            remote = { entry, data };
            return reply(entry);
        },
        sleep: () => new Promise(() => {}),
        prepareNonceSource: async () => () => { state.onNonce(); return randomBytes(12); },
        themes: {
            supported: () => themesSupported,
            list: () => state.activeFiles,
            apply() { assert.fail("this action must never apply a theme"); }
        },
        ui: {
            ...(foreground && { currentPlace: () => ({ currentUserId: state.account, channelId: channel }) }),
            toast: text => notices.push(text),
            async showSheet(sheet) {
                if (sheet.options.includes(state.mode)) return sheet.options.indexOf(state.mode);
                assert.ok([cloudThemeUploadTitle, cloudThemeMirrorTitle].includes(sheet.title));
                previews.push(sheet);
                return state.review();
            }
        }
    }, id => id === account, () => true, () => undefined, () => undefined);
    t.after(cloud.stop);
    await command.execute("", { currentUserId: account, channelId: channel, options: { fichier: { data: Buffer.from(key) } } });
    assert.equal(cloud.isActive(), true);
    return {
        action: (title = cloudThemeUploadTitle) => cloud.manualButtons.find(({ label }) => label === title)?.onPress,
        state, requests, previews, notices, replaceBackup,
        revision: () => remote.entry.etag,
        async plaintext() { return JSON.parse(await decryptCloudPayload(key, Buffer.from(remote.data, "base64url"))); }
    };
}

test("manual Cloud theme action appends one exact installed CSS filename and preserves Classic settings", async t => {
    const result = await fixture(t);
    const expectedRevision = result.revision();
    assert.deepEqual(result.requests, []);
    assert.deepEqual(result.previews, []);
    result.state.review = () => {
        assert.deepEqual(result.requests.map(({ method }) => method), ["GET", "GET"]);
        return 0;
    };
    await result.action()();
    assert.equal(result.previews.length, 1);
    assert.ok(result.previews[0].text.includes(selectedFile));
    assert.ok(result.previews[0].text.includes("v1"));
    assert.ok(!result.previews[0].text.includes("Un libellé"));
    assert.deepEqual(result.requests.map(({ method }) => method), ["GET", "GET", "GET", "PUT"]);
    assert.equal(result.requests.at(-1).match, expectedRevision);
    assert.ok(!result.requests.at(-1).body.includes(selectedFile));
    assert.deepEqual(await result.plaintext(), {
        ...baseSettings, settings: { ...baseSettings.settings, enabledThemes: [...baseSettings.settings.enabledThemes, selectedFile] }
    });

    result.requests.length = 0;
    await result.action()();
    assert.deepEqual(result.requests.map(({ method }) => method), ["GET", "GET"]);
    assert.equal(result.previews.length, 1);
    assert.match(result.notices.at(-1), /déjà/);
});

test("manual Cloud theme upload refuses invalid, missing, or ambiguous local themes before contacting Cloud", async t => {
    const result = await fixture(t);
    for (const activeFiles of [
        [],
        [{ id: "local.theme.json", active: true }],
        [{ id: "https://example.invalid/theme.theme.css", active: true }],
        [{ id: "bidi\u202e.theme.css", active: true }],
        [{ id: selectedFile, active: true }, { id: selectedFile, active: false }],
        [{ id: selectedFile, active: true }, { id: "Autre.theme.css", active: true }]
    ]) {
        result.state.activeFiles = activeFiles;
        await result.action()();
    }
    assert.deepEqual(result.requests, []);
    assert.deepEqual(result.previews, []);
});

test("manual Cloud theme upload preserves local and remote state on cancellation or loss of the exact source", async t => {
    const result = await fixture(t);
    const action = result.action();
    for (const review of [
        () => 1,
        () => { result.state.account = otherAccount; return 0; },
        () => { result.state.activeFiles = []; return 0; }
    ]) {
        result.state.review = review;
        await action();
        result.state.account = account;
        result.state.activeFiles = [{ id: selectedFile, active: true }];
    }
    result.state.review = () => 0;
    let nonceCalls = 0;
    result.state.onNonce = () => {
        nonceCalls++;
        result.state.activeFiles = [{ id: "Autre.theme.css", active: true }];
    };
    await action();
    assert.equal(result.previews.length, 4);
    assert.equal(nonceCalls, 1);
    assert.ok(result.requests.every(({ method }) => method === "GET"));
    assert.deepEqual(await result.plaintext(), baseSettings);
    result.state.account = otherAccount;
    assert.equal(result.action(), undefined);
});

test("manual Cloud theme upload requires existing valid settings and respects exact server-side CAS", async t => {
    const result = await fixture(t);
    result.state.available = false;
    await result.action()();
    assert.deepEqual(result.requests.map(({ method }) => method), ["GET"]);
    assert.deepEqual(result.previews, []);

    result.state.available = true;
    await result.replaceBackup({ settings: { ...baseSettings.settings, enabledThemes: "not-an-array" } });
    await result.action()();
    assert.deepEqual(result.previews, []);
    assert.ok(result.requests.every(({ method }) => method === "GET"));
    assert.equal((await result.plaintext()).settings.enabledThemes, "not-an-array");

    await result.replaceBackup({ settings: { ...baseSettings.settings, enabledThemes: Array.from({ length: 100 }, (_, i) => `Theme${i}.css`) } });
    await result.action()();
    assert.deepEqual(result.previews, []);
    assert.match(result.notices.at(-1), /limite/);

    await result.replaceBackup(baseSettings);
    const original = result.revision();
    const winningBackup = { settings: { ...baseSettings.settings, enabledThemes: ["Ajout concurrent.css"] } };
    result.state.beforeWrite = () => result.replaceBackup(winningBackup);
    await result.action()();
    assert.equal(result.requests.filter(({ method }) => method === "PUT").length, 1);
    assert.equal(result.requests.at(-1).match, original);
    assert.deepEqual(await result.plaintext(), winningBackup);
    assert.match(result.notices.at(-1), /sauvegarde a changé/);
});

test("manual Cloud theme action requires a positively identified foreground account", async t => {
    const result = await fixture(t, { foreground: false });
    assert.equal(result.action(), undefined);
    assert.deepEqual(result.requests, []);

    const unsupported = await fixture(t, { themesSupported: false });
    await unsupported.action()();
    assert.deepEqual(unsupported.requests, []);
});

test("mirroring the installed base theme replaces only the explicitly reviewed list in the encrypted backup", async t => {
    const result = await fixture(t);
    const backup = {
        ...baseSettings, quickCss: ".legacy {}",
        settings: { ...baseSettings.settings, enabledThemeLinks: ["https://example.invalid/ignore.theme.css"] }
    };
    await result.replaceBackup(backup);
    const revision = result.revision();
    const action = result.action(cloudThemeMirrorTitle);
    assert.ok(action);
    result.state.review = () => {
        assert.deepEqual(result.requests.map(({ method }) => method), ["GET", "GET"]);
        assert.match(result.previews[0].text, /v2[\s\S]*Première\.css[\s\S]*Aurore\.theme\.css[\s\S]*Paysage\.theme\.json[\s\S]*Après remplacement[\s\S]*Nuit\.theme\.css/u);
        assert.deepEqual(result.previews[0].options, ["Remplacer la sélection Cloud", "Annuler"]);
        return 0;
    };
    await action();
    assert.deepEqual(result.requests.map(({ method }) => method), ["GET", "GET", "GET", "PUT"]);
    assert.equal(result.requests.at(-1).match, revision);
    assert.doesNotMatch(result.requests.at(-1).body, /Nuit\.theme\.css|ClassicOnly/u);
    assert.deepEqual(await result.plaintext(), { ...backup, settings: { ...backup.settings, enabledThemes: [selectedFile] } });

    result.requests.length = 0;
    await action();
    assert.deepEqual(result.requests.map(({ method }) => method), ["GET", "GET"]);
    assert.equal(result.previews.length, 1);
    assert.match(result.notices.at(-1), /déjà cette sélection/u);
});

test("an inactive local base theme writes an explicit empty file list, even if the backup had no selection", async t => {
    const result = await fixture(t);
    const action = result.action(cloudThemeMirrorTitle);
    result.state.activeFiles = [{ id: selectedFile, active: false }];
    await action();
    assert.match(result.previews.at(-1).text, /Après remplacement\nAucun fichier de thème/u);
    assert.deepEqual(await result.plaintext(), { ...baseSettings, settings: { ...baseSettings.settings, enabledThemes: [] } });

    result.state.activeFiles = [];
    const backup = { settings: { plugins: { ClassicOnly: { enabled: true } } } };
    await result.replaceBackup(backup);
    await action();
    assert.deepEqual(await result.plaintext(), { settings: { ...backup.settings, enabledThemes: [] } });

    result.requests.length = 0;
    await action();
    assert.deepEqual(result.requests.map(({ method }) => method), ["GET", "GET"]);
});

test("theme mirroring requires reliable local and reviewed Cloud selections through dispatch", async t => {
    const result = await fixture(t);
    const action = result.action(cloudThemeMirrorTitle);
    for (const activeFiles of [
        undefined, [{ id: selectedFile }],
        [{ id: "local.theme.json", active: true }],
        [{ id: selectedFile, active: true }, { id: selectedFile, active: false }]
    ]) {
        result.state.activeFiles = activeFiles;
        await action();
    }
    assert.deepEqual(result.requests, []);

    result.state.activeFiles = [{ id: selectedFile, active: false }];
    await result.replaceBackup({ settings: { ...baseSettings.settings, enabledThemes: ["unsafe\u202edirection.css"] } });
    await action();
    assert.equal(result.previews.length, 0);

    await result.replaceBackup(baseSettings);
    for (const review of [
        () => 1,
        () => { result.state.account = otherAccount; return 0; },
        () => { result.state.activeFiles = [{ id: selectedFile, active: true }]; return 0; }
    ]) {
        result.state.account = account;
        result.state.activeFiles = [];
        result.state.review = review;
        await action();
    }
    result.state.activeFiles = [];
    result.state.review = () => 0;
    result.state.onNonce = () => { result.state.activeFiles = [{ id: selectedFile, active: true }]; };
    await action();
    assert.equal(result.previews.length, 4);
    assert.ok(result.requests.every(({ method }) => method === "GET"));
    assert.deepEqual(await result.plaintext(), baseSettings);

    const winner = { settings: { ...baseSettings.settings, enabledThemes: ["Classic concurrent.css"] } };
    result.state.onNonce = () => {};
    result.state.beforeWrite = () => result.replaceBackup(winner);
    const revision = result.revision();
    await action();
    assert.equal(result.requests.at(-1).match, revision);
    assert.deepEqual(await result.plaintext(), winner);
    assert.match(result.notices.at(-1), /sauvegarde a changé/u);
});
