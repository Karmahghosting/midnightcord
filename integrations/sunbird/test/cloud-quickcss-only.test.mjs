/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { registerSunbirdCloudDirect } from "../cloud-direct-sync.mts";
import { createSunbirdNativeCloud } from "../cloud-native-entropy.mts";
import { createSunbirdRememberedCloud } from "../cloud-remembered.mts";

const owner = "123456789012345678";
const other = "223456789012345678";
const cloudKey = cloudCrypto.createCloudKey();
const authorization = "Bearer " + await cloudCrypto.deriveCloudAuthorization(cloudKey);
const cloudMode = "Recevoir uniquement le QuickCSS";
const sendMode = "Envoyer uniquement le QuickCSS";
const syncMode = "Envoyer et recevoir uniquement le QuickCSS";
const profileKey = id => "cloudDirectProfile.v1." + id;
const blob = "af".repeat(278);
const manifestPath = "/v1/cloud/manifest";
const cssPath = "/v1/cloud/data/quickCss";
const historyPath = "/v1/cloud/history/quickCss";
const remoteCss = "body { color: red; }";
const resumedCss = "body { color: blue; }";

async function item(key, version, value) {
    const bytes = await cloudCrypto.encryptCloudPayload(cloudKey, value);
    const checksum = await cloudCrypto.checksumBytes(bytes);
    return {
        entry: { key, version, checksum, size: bytes.length, etag: `"${version}-${checksum}"`, updatedAt: "2026-12-11T00:00:00.000Z" },
        data: Buffer.from(bytes).toString("base64url")
    };
}

const settings = await item("settings", 4, '{"plugins":{"UnitConverter":{"myUnits":"metric"}}}');
const firstCss = await item("quickCss", 1, remoteCss);
const secondCss = await item("quickCss", 2, resumedCss);

function fixture(t, {
    records = new Map(), cssSupported = true, canApplyCss = true, nativeSupported = true, nativeWriteSupported = true,
    writesEnabled = false, initialCss = "local {}", remote = firstCss, waitForCss, beforeNonce, beforeAccount
} = {}) {
    const prompts = [], toasts = [], requests = [], writes = [], keys = [], teamsEvents = [], uploads = [];
    const selected = [];
    const history = new Map();
    let activeAccount = owner;
    let css = initialCss;
    function setRemote(next) {
        remote = next;
        if (next) history.set(next.entry.version, next);
    }
    if (remote?.entry.version > 1) history.set(1, firstCss);
    setRemote(remote);
    const native = createSunbirdNativeCloud({
        async load() { return 7; },
        call(id, name, argument) {
            assert.equal(id, 7);
            if (name === "midnightcord_cloud_supports_quickcss_only") {
                keys.push([name]);
                return nativeSupported ? "1" : undefined;
            }
            if (name === "midnightcord_cloud_supports_quickcss_only_write") {
                keys.push([name]);
                return nativeWriteSupported ? "1" : undefined;
            }
            const [account, mode, value] = argument.split(":");
            keys.push([name, account, mode]);
            if (account !== owner || (mode === "cssOnly" ? !nativeSupported : !nativeWriteSupported || !["pushCssOnly", "writeCssOnly"].includes(mode))) return;
            if (name === "midnightcord_cloud_protect" && value === cloudKey) return blob;
            if (name === "midnightcord_cloud_unprotect" && value === blob) return cloudKey;
        }
    }, { url: "https://fixture.invalid/cloud.dll", sha256: "a".repeat(64) });
    const remembered = createSunbirdRememberedCloud({
        get: key => records.get(key),
        set: (key, value) => records.set(key, structuredClone(value)),
        delete: key => records.delete(key),
        keys: () => [...records.keys()]
    }, native, async () => {
        await beforeAccount?.();
        return { id: activeAccount };
    });
    const direct = registerSunbirdCloudDirect({
        remembered,
        commands: { register() {} },
        themes: cssSupported ? {
            supported: () => true,
            quickCss: () => css,
            setQuickCss: canApplyCss ? (value, expected, expectedAccount) => {
                assert.equal(expected, css);
                assert.equal(expectedAccount, owner);
                if (activeAccount !== expectedAccount) return false;
                css = value;
                writes.push(value);
                return true;
            } : undefined,
            list: () => assert.fail("This scope cannot access themes"),
            apply: () => assert.fail("This scope cannot activate a theme")
        } : undefined,
        async prepareNonceSource() {
            assert.ok(writesEnabled, "This scope cannot prepare writes");
            return () => {
                beforeNonce?.();
                return randomBytes(12);
            };
        },
        prepareInitialSettings: () => assert.fail("This scope cannot read settings"),
        prepareSettingsDownload: () => assert.fail("This scope cannot download settings"),
        prepareWasmRestore: () => assert.fail("This scope cannot restore WASM settings"),
        automaticWasmSettings: { setScope: () => assert.fail("This scope cannot change WASM consent") },
        async fetch(url, init) {
            const path = new URL(url).pathname;
            requests.push({ path, method: init.method, authorization: init.headers.Authorization });
            let status = 200;
            let body;
            if (init.method === "PUT") {
                assert.equal(path, cssPath);
                assert.ok(writesEnabled, "This scope cannot write");
                const match = remote?.entry.etag ?? "*";
                assert.equal(init.headers["If-Match"], match);
                const { data } = JSON.parse(init.body);
                const bytes = Buffer.from(data, "base64url");
                const checksum = await cloudCrypto.checksumBytes(bytes);
                assert.equal(init.headers["X-Midnightcord-Checksum"], checksum);
                const decoded = await cloudCrypto.decryptCloudPayload(cloudKey, bytes);
                const version = (remote?.entry.version ?? 0) + 1;
                status = remote ? 200 : 201;
                body = { key: "quickCss", version, checksum, size: bytes.length, etag: `"${version}-${checksum}"`, updatedAt: firstCss.entry.updatedAt };
                uploads.push({ css: decoded, match });
                setRemote({ entry: body, data });
            } else if (path === manifestPath) body = { schema: 1, entries: remote ? [settings.entry, remote.entry] : [settings.entry] };
            else if (path === historyPath) body = { key: "quickCss", entries: [...history.values()].map(({ entry }) => entry).reverse() };
            else if (path.startsWith(historyPath + "/")) body = history.get(Number(path.slice(historyPath.length + 1)));
            else if (path === cssPath) {
                await waitForCss?.();
                body = remote;
            } else assert.fail("Unexpected Cloud route " + path);
            return { status, ok: true, text: () => JSON.stringify(body) };
        },
        sleep: () => new Promise(() => {}),
        ui: {
            currentPlace: () => ({ currentUserId: activeAccount }),
            chooseLocalFile: () => new TextEncoder().encode(cloudKey),
            showSheet(sheet) {
                prompts.push(sheet);
                const choice = selected.shift();
                const index = choice ? sheet.options.indexOf(choice) : -1;
                if (choice) assert.notEqual(index, -1, "Missing " + choice);
                return Promise.resolve(index);
            },
            toast: value => toasts.push(value)
        }
    }, id => id === activeAccount, () => true, () => assert.fail("This scope cannot capture settings"),
    () => assert.fail("This scope cannot reconcile settings"));
    direct.gifTeamsCloudAccess.onSession(id => teamsEvents.push(["start", id]));
    direct.gifTeamsCloudAccess.onSessionEnd(id => teamsEvents.push(["end", id]));
    direct.gifTeamsCloudAccess.onPublicationRevoked(id => teamsEvents.push(["publication", id]));
    t.after(() => direct.stop());

    return {
        direct, prompts, toasts, requests, writes, keys, teamsEvents, records, uploads, setRemote,
        getRemote: () => remote,
        edit: value => { css = value; },
        setAccount: account => { activeAccount = account; },
        currentCss: () => css,
        async settings(...choices) {
            selected.push(...choices);
            await direct.openNativeSettings();
            assert.deepEqual(selected, []);
        }
    };
}

test("native Settings narrowly associates and applies QuickCSS, and remembered receive preserves offline conflicts", async t => {
    const f = fixture(t);
    await f.settings("Associer une clé existante", cloudMode, "Reprendre sur ce PC");
    await setImmediate();
    assert.deepEqual(f.requests, [manifestPath, cssPath].map(path => ({ path, method: "GET", authorization })));
    assert.deepEqual(f.writes, [remoteCss]);
    assert.deepEqual(f.keys, [
        ["midnightcord_cloud_supports_quickcss_only"], ["midnightcord_cloud_protect", owner, "cssOnly"]
    ]);
    assert.equal(f.currentCss(), remoteCss);
    assert.equal(f.direct.gifTeamsCloudAccess.get(owner), undefined);
    assert.deepEqual(f.teamsEvents, []);

    await f.settings();
    const menu = f.prompts.at(-1);
    assert.match(menu.text, /Réception automatique · QuickCSS uniquement/);
    assert.deepEqual(menu.options, [
        "Synchroniser maintenant", "Historique Cloud", "Télécharger du Cloud", "Mettre la synchronisation en pause",
        "Dissocier cet appareil", "Fermer"
    ]);
    assert.equal(f.direct.readThemeSelection(), undefined);
    const stored = f.records.get(profileKey(owner));
    assert.equal(stored.mode, "cssOnly");
    assert.equal(stored.protectedKey, blob);
    assert.deepEqual(Object.keys(stored.checkpoints), ["quickCss"]);
    assert.doesNotMatch(JSON.stringify([...f.records]), /mcc1-|mc1\.|body \{/);
    f.direct.stop();
    assert.deepEqual(f.teamsEvents, []);

    const resumed = fixture(t, { records: f.records, initialCss: "offline edit {}", remote: secondCss });
    await resumed.direct.resumeOnStartup(owner);
    await setImmediate();
    assert.equal(resumed.currentCss(), "offline edit {}");
    assert.deepEqual(resumed.writes, []);
    assert.match(resumed.toasts.at(-1), /QuickCSS a divergé/);
    assert.deepEqual(resumed.keys, [["midnightcord_cloud_unprotect", owner, "cssOnly"]]);
    await resumed.settings("Historique Cloud", "Fermer");
    assert.deepEqual(resumed.requests.map(({ path }) => path), [manifestPath, cssPath, manifestPath, historyPath]);
    assert.match(resumed.prompts.at(-1).text, /v2[\s\S]+v1/);

    await resumed.settings("Télécharger du Cloud", "Appliquer sur cet appareil");
    assert.equal(resumed.currentCss(), resumedCss);
    assert.deepEqual(resumed.writes, [resumedCss]);
    assert.ok(resumed.requests.every(({ method, path }) => method === "GET" && [manifestPath, cssPath, historyPath].includes(path)));
    assert.deepEqual(resumed.teamsEvents, []);
    assert.equal(resumed.direct.gifTeamsCloudAccess.get(owner), undefined);
});

test("QuickCSS-only stays temporary with an old library and never resumes as settings on an incompatible host", async t => {
    const old = fixture(t, { nativeSupported: false });
    await old.settings("Associer une clé existante", cloudMode, "Annuler");
    assert.deepEqual(old.prompts.at(-1).options, ["Pour cette session", "Annuler"]);
    assert.deepEqual(old.requests, []);
    await old.settings("Associer une clé existante", cloudMode, "Pour cette session");
    await setImmediate();
    assert.equal(old.currentCss(), remoteCss);
    assert.deepEqual(old.keys, [["midnightcord_cloud_supports_quickcss_only"], ["midnightcord_cloud_supports_quickcss_only"]]);
    assert.equal(old.records.size, 0);

    const stored = { mode: "cssOnly", protectedKey: blob };
    const unavailable = fixture(t, { records: new Map([[profileKey(owner), stored]]), cssSupported: false });
    await unavailable.direct.resumeOnStartup(owner);
    assert.equal(unavailable.direct.isActive(), false);
    await unavailable.settings("Reprendre la synchronisation");
    assert.match(unavailable.toasts.at(-1), /QuickCSS nécessite une version compatible/);
    assert.deepEqual(unavailable.keys, []);
    assert.deepEqual(unavailable.requests, []);
    assert.deepEqual(unavailable.records.get(profileKey(owner)), stored);
    await unavailable.settings("Dissocier cet appareil", "Dissocier cet appareil");
    assert.equal(unavailable.records.has(profileKey(owner)), false);
    assert.deepEqual(unavailable.keys, []);
    assert.deepEqual(unavailable.requests, []);
    assert.deepEqual(unavailable.teamsEvents, []);
});

test("a stale QuickCSS receive cannot apply after account switch or profile replacement", async t => {
    for (const change of ["switch", "replace"]) {
        await t.test(change, async t => {
            const waiting = Promise.withResolvers();
            const done = Promise.withResolvers();
            const f = fixture(t, { async waitForCss() { waiting.resolve(); await done.promise; } });
            await f.settings("Associer une clé existante", cloudMode, "Reprendre sur ce PC");
            await waiting.promise;
            if (change === "switch") f.setAccount(other);
            else f.records.set(profileKey(owner), { mode: "receive", protectedKey: "ff" });
            done.resolve();
            await setImmediate();
            assert.equal(f.currentCss(), "local {}");
            assert.deepEqual(f.writes, []);
            assert.deepEqual(f.requests.map(({ path }) => path), [manifestPath, cssPath]);
            assert.deepEqual(f.teamsEvents, []);
        });
    }
});

test("native settings can send and receive only QuickCSS, restore its history, and preserve offline conflicts", async t => {
    const f = fixture(t, { writesEnabled: true });
    await f.settings("Associer une clé existante", syncMode, "Reprendre sur ce PC");
    await f.settings("Synchroniser maintenant");
    assert.deepEqual(f.writes, [remoteCss]);
    assert.deepEqual(f.uploads, []);
    assert.deepEqual(f.keys, [
        ["midnightcord_cloud_supports_quickcss_only_write"], ["midnightcord_cloud_protect", owner, "writeCssOnly"]
    ]);

    f.edit("local change {}");
    await f.settings("Synchroniser maintenant");
    assert.deepEqual(f.uploads, [{ css: "local change {}", match: firstCss.entry.etag }]);
    const saved = f.getRemote();
    assert.equal(saved.entry.version, 2);
    await f.settings("Historique Cloud", "v1 · 2026-12-11 00:00 UTC", "Restaurer");
    assert.deepEqual(f.uploads, [
        { css: "local change {}", match: firstCss.entry.etag }, { css: remoteCss, match: saved.entry.etag }
    ]);
    assert.deepEqual(f.writes, [remoteCss, remoteCss]);
    assert.equal(f.currentCss(), remoteCss);
    assert.deepEqual(Object.keys(f.records.get(profileKey(owner)).checkpoints), ["quickCss"]);
    assert.deepEqual(f.teamsEvents, []);
    assert.equal(f.direct.gifTeamsCloudAccess.get(owner), undefined);
    f.direct.stop();

    const awayCss = await item("quickCss", 4, "remote change {}");
    const resumed = fixture(t, { writesEnabled: true, records: f.records, initialCss: "offline edit {}", remote: awayCss });
    await resumed.direct.resumeOnStartup(owner);
    await resumed.settings("Synchroniser maintenant");
    assert.equal(resumed.currentCss(), "offline edit {}");
    assert.deepEqual(resumed.writes, []);
    assert.deepEqual(resumed.uploads, []);
    assert.ok(resumed.toasts.some(value => /QuickCSS a divergé/.test(value)));
    assert.deepEqual(resumed.keys, [["midnightcord_cloud_unprotect", owner, "writeCssOnly"]]);
    assert.deepEqual(resumed.teamsEvents, []);
});

test("QuickCSS-only upload works without a theme writer and requires confirmation for the first backup", async t => {
    const f = fixture(t, { writesEnabled: true, canApplyCss: false, remote: null });
    await f.settings("Associer une clé existante", sendMode, "Reprendre sur ce PC");
    await f.settings("Synchroniser maintenant");
    assert.equal(f.getRemote(), null);
    const menu = f.prompts.at(-1);
    assert.match(menu.text, /Envoi automatique · QuickCSS uniquement/);
    assert.deepEqual(menu.options, [
        "Synchroniser maintenant", "Historique Cloud", "Envoyer le QuickCSS", "Mettre la synchronisation en pause",
        "Dissocier cet appareil", "Fermer"
    ]);

    await f.settings("Envoyer le QuickCSS", "Annuler");
    assert.deepEqual(f.uploads, []);
    await f.settings("Envoyer le QuickCSS", "Confirmer l’envoi");
    assert.deepEqual(f.uploads, [{ css: "local {}", match: "*" }]);
    const saved = f.getRemote();
    f.edit("offline style {}");
    f.direct.stop();

    const resumed = fixture(t, {
        writesEnabled: true, canApplyCss: false, records: f.records, initialCss: "offline style {}", remote: saved
    });
    await resumed.direct.resumeOnStartup(owner);
    await resumed.settings("Synchroniser maintenant");
    assert.deepEqual(resumed.keys, [["midnightcord_cloud_unprotect", owner, "pushCssOnly"]]);
    assert.deepEqual(resumed.uploads, [{ css: "offline style {}", match: saved.entry.etag }]);
    assert.deepEqual(resumed.writes, []);
    assert.deepEqual(resumed.teamsEvents, []);
    assert.deepEqual(Object.keys(f.records.get(profileKey(owner)).checkpoints), ["quickCss"]);
    assert.doesNotMatch(JSON.stringify([...f.records]), /mcc1-|mc1\.|offline style|local \{\}/);
});

test("older DLL keeps QuickCSS writes session-only while its read-only profile remains separately protected", async t => {
    const f = fixture(t, { writesEnabled: true, nativeWriteSupported: false });
    await f.settings("Associer une clé existante", sendMode, "Annuler");
    assert.deepEqual(f.prompts.at(-1).options, ["Pour cette session", "Annuler"]);
    assert.deepEqual(f.requests, []);
    await f.settings("Associer une clé existante", sendMode, "Pour cette session");
    await f.settings("Synchroniser maintenant");
    f.edit("temporary style {}");
    await f.settings("Synchroniser maintenant");
    assert.deepEqual(f.uploads, [{ css: "temporary style {}", match: firstCss.entry.etag }]);
    assert.deepEqual(f.keys, Array.from({ length: 2 }, () => ["midnightcord_cloud_supports_quickcss_only_write"]));
    assert.equal(f.records.size, 0);
    f.direct.stop();
    await f.settings("Associer une clé existante", cloudMode, "Reprendre sur ce PC");
    assert.equal(f.records.get(profileKey(owner)).mode, "cssOnly");
});

test("the remembered QuickCSS writer rechecks local edits after its asynchronous account check", async t => {
    let hold = false;
    const accountCheck = Promise.withResolvers();
    const continueCheck = Promise.withResolvers();
    const f = fixture(t, {
        writesEnabled: true,
        beforeNonce() { hold = true; },
        async beforeAccount() {
            if (!hold) return;
            accountCheck.resolve();
            await continueCheck.promise;
        }
    });
    await f.settings("Associer une clé existante", syncMode, "Reprendre sur ce PC");
    await f.settings("Synchroniser maintenant");
    f.edit("first revision {}");
    const checking = f.settings("Synchroniser maintenant");
    await accountCheck.promise;
    f.edit("latest revision {}");
    continueCheck.resolve();
    await checking;
    assert.deepEqual(f.uploads, []);
    assert.ok(f.requests.every(({ method }) => method === "GET"));
    await f.settings("Synchroniser maintenant");
    assert.deepEqual(f.uploads, [{ css: "latest revision {}", match: firstCss.entry.etag }]);
});
