/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { registerSunbirdCloudDirect } from "../cloud-direct-sync.mts";

const { checksumBytes, createCloudKey, deriveCloudAuthorization, encryptCloudPayload } = cloudCrypto;
const account = "123456789012345678";
const other = "223456789012345678";
const channel = "323456789012345678";
const origin = "https://api.midnightcord.fr";
const manifest = "/v1/cloud/manifest";
const settings = "/v1/cloud/data/settings";
const quickCss = "/v1/cloud/data/quickCss";
const action = "Télécharger un réglage Rust";
const receive = "Recevoir les réglages";
const withCss = "Envoyer et recevoir avec QuickCSS";
const volume = "Volume des notifications";

async function fixture(t, { capable = true, ordinarySettings = false, foreground = true, deferFirst = false } = {}) {
    const key = createCloudKey();
    const authorization = await deriveCloudAuthorization(key);
    async function encrypt(item, text) {
        const bytes = await encryptCloudPayload(key, text);
        const checksum = await checksumBytes(bytes);
        return {
            entry: { key: item, checksum, version: 1, etag: '"1-' + checksum + '"', updatedAt: "2026-12-11T13:14:15.000Z", size: bytes.length },
            data: Buffer.from(bytes).toString("base64url")
        };
    }
    const savedSettings = await encrypt("settings", JSON.stringify({ settings: {
        enabledThemes: ["fixture.theme"],
        plugins: {
            NotificationVolume: { notificationVolume: 0 },
            VoiceChannelLog: { logVideo: false },
            QuietHours: { quietHoursEnabled: true, quietStart: "23:55", quietEnd: "07:05", quietVipUsers: "fixture-private" },
            UnitConverter: { myUnits: "metric" },
            Unrelated: { secret: "excluded-fixture" }
        }
    } }));
    const savedCss = await encrypt("quickCss", ".cloud { color: red }");
    let currentUserId = account;
    let syncMode = receive;
    let foregroundAccount = account;
    let command;
    let css = ".before {}";
    let cssWrites = 0;
    let syncReconciliations = 0;
    let localWasm = 55;
    let review;
    let closeCount = 0;
    let receivedWrites = 0;
    const calls = [], sheets = [], notices = [], projected = [];
    const firstStarted = Promise.withResolvers();
    const firstContinue = Promise.withResolvers();
    const nativeStarted = Promise.withResolvers();
    const nativeResult = Promise.withResolvers();
    const sleeping = [];
    const sleepWaiters = new Map();

    function waitForSleep(index) {
        if (sleeping[index]) return Promise.resolve(sleeping[index]);
        return new Promise(resolve => sleepWaiters.set(index, resolve));
    }

    const cloud = registerSunbirdCloudDirect({
        commands: { register(value) { command = value; } },
        async fetch(url, init) {
            assert.equal(init.method, "GET", "the WASM correction must not write Cloud data");
            assert.ok(init.headers.Authorization === "Bearer " + authorization, "the current Cloud identity is required");
            const address = new URL(url);
            assert.equal(address.origin, origin);
            const path = address.pathname;
            calls.push(path);
            if (path === manifest && deferFirst && calls.length === 1) {
                firstStarted.resolve();
                await firstContinue.promise;
            }
            const value = path === manifest ? { schema: 1, entries: [savedSettings.entry, savedCss.entry] }
                : path === settings ? savedSettings : path === quickCss ? savedCss : assert.fail("unexpected Cloud route");
            return { status: 200, ok: true, text: () => JSON.stringify(value) };
        },
        sleep() {
            const sleepingUntil = Promise.withResolvers();
            const index = sleeping.push(sleepingUntil.resolve) - 1;
            sleepWaiters.get(index)?.(sleepingUntil.resolve);
            sleepWaiters.delete(index);
            return sleepingUntil.promise;
        },
        prepareNonceSource: async () => ({ nonce() { assert.fail("manual WASM must not encrypt an upload"); } }),
        themes: {
            supported: () => true,
            quickCss: () => css,
            setQuickCss(next, expected, expectedAccount) {
                assert.equal(expected, css);
                assert.equal(expectedAccount, account);
                cssWrites++;
                css = next;
                return true;
            }
        },
        prepareSettingsDownload(preferences) {
            receivedWrites++;
            assert.ok(ordinarySettings, "manual WASM must not prepare ordinary settings");
            assert.equal(preferences.UnitConverter.myUnits, "metric");
            return { preview: "Unités · impérial → métrique", isUnchanged: () => true,
                apply: () => ({ applied: true, needsRestart: false, settings: [{ key: "unitConverterUnits", value: "metric" }] }) };
        },
        ...(capable && { prepareWasmRestore(preferences) {
            projected.push(preferences);
            return [{
                key: "sunbirdNotificationVolume",
                label: volume,
                preview: volume + " · 55 % → 0 %",
                isUnchanged: () => localWasm === 55,
                begin() {
                    nativeStarted.resolve();
                    let closed = false;
                    return { result: nativeResult.promise, close() {
                        if (closed) return;
                        closed = true;
                        closeCount++;
                        nativeResult.resolve("denied");
                    } };
                }
            }];
        } }),
        ui: {
            ...(foreground && { currentPlace: () => ({ currentUserId: foregroundAccount, channelId: channel }) }),
            toast(value) { notices.push(value); },
            async showSheet(sheet) {
                sheets.push(sheet);
                if (sheet.options.includes(syncMode)) return sheet.options.indexOf(syncMode);
                if (ordinarySettings) {
                    assert.equal(sheet.title, "Réglages Cloud · v1");
                    assert.deepEqual(sheet.options, ["Appliquer sur cet appareil", "Annuler"]);
                    return 0;
                }
                assert.equal(sheet.title, "Réglages Rust Cloud · v1");
                assert.deepEqual(sheet.options, [volume, "Annuler"]);
                return review ? await review() : 0;
            }
        }
    }, id => id === currentUserId, () => true, () => ({}), () => { syncReconciliations++; });
    t.after(cloud.stop);

    async function start(mode = receive) {
        syncMode = mode;
        const file = Buffer.from(key);
        await command.execute("", { currentUserId: account, channelId: channel, options: { fichier: { data: file } } });
        assert.ok(file.every(byte => byte === 0));
        assert.equal(cloud.isActive(), true, "setup must establish a session");
    }

    return {
        cloud, start, waitForSleep, firstStarted: firstStarted.promise, firstContinue: firstContinue.resolve,
        calls, sheets, notices, projected, nativeStarted: nativeStarted.promise,
        get localWasm() { return localWasm; },
        get closeCount() { return closeCount; },
        get cssWrites() { return cssWrites; },
        get syncReconciliations() { return syncReconciliations; },
        get receivedWrites() { return receivedWrites; },
        changeForeground(id) { foregroundAccount = id; },
        switchAccount(id) { currentUserId = id; foregroundAccount = id; cloud.stop(); },
        updateRemoteVersion() {
            savedSettings.entry.version++;
            savedSettings.entry.etag = '"' + savedSettings.entry.version + "-" + savedSettings.entry.checksum + '"';
        },
        afterReview(callback) { review = callback; },
        applyNative() { localWasm = 0; nativeResult.resolve("applied"); },
        getButton() { return cloud.manualButtons.find(button => button.label === action); }
    };
}

test("continuous receive waits for in-flight sync and pauses new polls through separate native confirmation", { timeout: 5000 }, async t => {
    const f = await fixture(t, { deferFirst: true });
    await f.start();
    await f.firstStarted;
    const restore = f.getButton().onPress();
    assert.deepEqual(f.calls, [manifest]);
    f.firstContinue();
    const resumePoll = await f.waitForSleep(0);
    await f.nativeStarted;
    assert.deepEqual(f.calls, [manifest, settings, manifest, settings, manifest]);
    assert.deepEqual(f.projected, [{
        NotificationVolume: { notificationVolume: 0 },
        VoiceChannelLog: { logVideo: false },
        QuietHours: { quietHoursEnabled: true, quietStart: "23:55", quietEnd: "07:05" }
    }]);
    assert.equal(f.localWasm, 55);
    assert.equal(f.syncReconciliations, 1);
    assert.equal(f.receivedWrites, 0);

    resumePoll();
    const wake = await f.waitForSleep(1);
    assert.deepEqual(f.calls, [manifest, settings, manifest, settings, manifest]);
    await f.getButton().onPress();
    assert.deepEqual(f.calls, [manifest, settings, manifest, settings, manifest]);

    f.applyNative();
    await restore;
    assert.equal(f.localWasm, 0);
    assert.equal(f.closeCount, 1);
    assert.equal(f.notices.at(-1), "Le réglage du module Rust a été enregistré.");
    wake();
    await f.waitForSleep(2);
    assert.deepEqual(f.calls, [manifest, settings, manifest, settings, manifest, manifest]);
    assert.deepEqual(f.cloud.manualButtons.map(button => button.label), ["Télécharger du Cloud", action]);
});

test("in bidirectional QuickCSS mode a changed remote revision prevents native consent and no manual JS/CSS changes occur", { timeout: 5000 }, async t => {
    const f = await fixture(t);
    await f.start(withCss);
    await f.waitForSleep(0);
    assert.deepEqual(f.calls, [manifest, settings, quickCss]);
    const baseline = { css: f.cssWrites, reconcile: f.syncReconciliations };
    f.afterReview(() => { f.updateRemoteVersion(); return 0; });
    await f.getButton().onPress();
    assert.match(f.notices.at(-1), /sauvegarde Cloud a changé/u);
    assert.equal(f.localWasm, 55);
    assert.equal(f.closeCount, 0);
    assert.equal(f.cssWrites, baseline.css);
    assert.equal(f.syncReconciliations, baseline.reconcile);
    assert.equal(f.receivedWrites, 0);
    assert.deepEqual(f.calls, [manifest, settings, quickCss, manifest, settings, manifest]);
});

test("stale foreground or old session buttons cannot start a correction, and account stop closes native consent", { timeout: 5000 }, async t => {
    const f = await fixture(t);
    await f.start();
    await f.waitForSleep(0);
    const stale = f.getButton();
    f.changeForeground(other);
    assert.equal(f.getButton(), undefined);
    await stale.onPress();
    assert.deepEqual(f.calls, [manifest, settings]);
    f.changeForeground(account);
    f.cloud.stop();
    await f.start();
    await f.waitForSleep(1);
    await stale.onPress();
    assert.deepEqual(f.calls, [manifest, settings, manifest, settings]);

    const pending = f.getButton().onPress();
    await f.nativeStarted;
    f.switchAccount(other);
    await pending;
    assert.equal(f.closeCount, 1, "stopping closes the native proof before action cleanup completes");
    assert.equal(f.getButton(), undefined);
    assert.equal(f.localWasm, 55);
    assert.deepEqual(f.notices, []);
});

test("manual and upload-only sessions keep their original actions, and unsupported hosts omit the WASM shortcut", { timeout: 5000 }, async t => {
    for (const [mode, labels] of [
        ["Transferts manuels", ["Télécharger du Cloud", "Envoyer vers le Cloud"]],
        ["Envoyer uniquement les réglages", ["Envoyer vers le Cloud"]],
        ["Envoyer uniquement, avec QuickCSS", ["Envoyer vers le Cloud"]]
    ]) {
        const f = await fixture(t);
        await f.start(mode);
        assert.deepEqual(f.cloud.manualButtons.map(button => button.label), labels);
    }
    for (const host of [{ capable: false }, { foreground: false }]) {
        const f = await fixture(t, host);
        await f.start();
        assert.equal(f.getButton(), undefined);
    }
});

test("manual receive during settings-only sync uses the existing local preview without opening the QuickCSS backup", async t => {
    const f = await fixture(t, { capable: false, ordinarySettings: true });
    await f.start();
    await f.waitForSleep(0);
    const [download] = f.cloud.manualButtons;
    assert.equal(download.label, "Télécharger du Cloud");
    await download.onPress();
    assert.deepEqual(f.calls, [manifest, settings, manifest, settings, manifest]);
    assert.equal(f.receivedWrites, 1);
    assert.equal(f.cssWrites, 0);
    assert.match(f.notices.at(-1), /Réglages reçus/);
});
