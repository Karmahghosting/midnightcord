/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import classicCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { registerSunbirdCloudDirect } from "../cloud-direct-sync.mts";
import { SunbirdCloudJsonError } from "../cloud-json-client.mts";
import { runManualCloudDownload } from "../cloud-manual-download.mts";

const updatedAt = "2026-12-11T13:14:15.000Z";
const entry = (key, version) => ({ key, version, updatedAt, size: 60, checksum: "A".repeat(43), etag: `"${version}-${"A".repeat(43)}"` });
const settings = entry("settings", 4);
const css = entry("quickCss", 2);
const backup = JSON.stringify({ settings: { plugins: { UnitConverter: { myUnits: "metric" }, Unrelated: { secret: "hidden-fixture" } } } });

function fixture({ revisions = [[settings]], answers = [0], quickCss = ".before { }", localCss = ".local { }" } = {}) {
    let active = true;
    let currentCss = localCss;
    let unchanged = true;
    const calls = [];
    const sheets = [];
    const toasts = [];
    let afterReview;
    let beforePayload;
    const options = {
        cloud: {
            async getManifest() {
                calls.push("manifest");
                return { schema: 1, entries: revisions.length > 1 ? revisions.shift() : revisions[0] };
            },
            async getSettings(expected) {
                calls.push(["settings", expected]);
                beforePayload?.();
                return { entry: expected, data: "", ciphertext: Buffer.from(backup) };
            },
            async getQuickCss(expected) {
                calls.push(["quickCss", expected]);
                beforePayload?.();
                return { entry: expected, data: "", ciphertext: Buffer.from(quickCss) };
            }
        },
        crypto: {
            decrypt(ciphertext) {
                calls.push("decrypt");
                return new Uint8Array(ciphertext);
            }
        },
        themes: {
            supported() { return true; },
            quickCss() { return currentCss; },
            setQuickCss(next, expected) {
                calls.push(["local CSS", next, expected]);
                if (expected !== currentCss) return false;
                currentCss = next;
                return true;
            }
        },
        prepareSettingsDownload(preferences) {
            calls.push(["prepare", preferences]);
            return {
                preview: "Système d’unités · impérial → métrique",
                isUnchanged: () => unchanged,
                apply() {
                    calls.push("apply settings");
                    return { applied: true, needsRestart: true };
                }
            };
        },
        ui: {
            async showSheet(sheet) {
                sheets.push(sheet);
                if (sheet.options[0] === "Appliquer sur cet appareil" || sheet.options[0].startsWith("Activer ")
                    || sheet.options[0] === "Désactiver le thème de base") await afterReview?.();
                return answers.shift();
            },
            toast(message) { toasts.push(message); }
        },
        active: () => active
    };
    return {
        options, calls, sheets, toasts,
        run() { return runManualCloudDownload(options); },
        afterReview(callback) { afterReview = callback; },
        beforePayload(callback) { beforePayload = callback; },
        disable() { active = false; },
        editSettings() { unchanged = false; },
        editCss(text) { currentCss = text; },
        readCss() { return currentCss; }
    };
}

test("downloads and locally applies only the selected Settings revision and its portable fields", async () => {
    const f = fixture({ revisions: [[settings, css], [settings, entry("quickCss", 3)]], answers: [0, 0] });
    await f.run();
    assert.deepEqual(f.sheets[0].options, ["Réglages", "QuickCSS", "Annuler"]);
    assert.equal(f.sheets[1].title, "Réglages Cloud · v4");
    assert.match(f.sheets[1].text, /2026-12-11 13:14 UTC.*impérial → métrique/su);
    assert.deepEqual(f.calls, ["manifest", ["settings", settings], "decrypt",
        ["prepare", { UnitConverter: { myUnits: "metric" } }], "manifest", "apply settings"]);
    assert.match(f.toasts[0], /Réglages reçus.*v4.*Redémarre/su);
    assert.doesNotMatch(JSON.stringify(f.sheets), /hidden-fixture/);
});

test("cancel, changed revision and changed local settings prevent the apply", async () => {
    const cancelChoice = fixture({ revisions: [[settings, css]], answers: [2] });
    await cancelChoice.run();
    assert.deepEqual(cancelChoice.calls, ["manifest"]);
    const cancelReview = fixture({ answers: [1] });
    await cancelReview.run();
    assert.equal(cancelReview.calls.filter(call => call === "manifest").length, 1);
    assert.ok(!cancelReview.calls.includes("apply settings"));
    const changed = fixture({ revisions: [[settings], [entry("settings", 5)]] });
    await changed.run();
    assert.ok(!changed.calls.includes("apply settings"));
    assert.match(changed.toasts[0], /sauvegarde Cloud a changé/u);
    const localEdit = fixture();
    localEdit.afterReview(localEdit.editSettings);
    await localEdit.run();
    assert.ok(!localEdit.calls.includes("apply settings"));
    assert.match(localEdit.toasts[0], /valeurs locales ont changé/u);
});

function themeFixture({ themeSettings, ...options } = {}) {
    const f = fixture({ answers: [1, 0], ...options });
    const selected = "Forest.theme.css";
    let activeTheme = "Ocean.theme.css";
    let duplicateActiveTheme = false;
    const installed = ["Ocean.theme.css", selected, "Unrelated.theme.css"];
    f.options.installedThemes = {
        supported: () => true,
        list() {
            const themes = installed.map(id => ({ id, name: id, active: id === activeTheme }));
            if (duplicateActiveTheme && activeTheme) themes.push({ id: activeTheme, name: activeTheme, active: false });
            return themes;
        },
        apply(id) { f.calls.push(["activate theme", id]); activeTheme = id; },
        clear() { f.calls.push("clear base theme"); activeTheme = undefined; }
    };
    const data = JSON.stringify({ settings: {
        plugins: { UnitConverter: { myUnits: "metric" } },
        ...(themeSettings ?? {
            enabledThemes: [selected, "Not installed.theme.css", "../escape.theme.css", "https://example.test/Unsafe.theme.css"],
            themeLinks: ["https://example.test/link.theme.css"]
        })
    } });
    f.options.cloud.getSettings = async expected => {
        f.calls.push(["settings", expected]);
        return { entry: expected, data: "", ciphertext: Buffer.from(data) };
    };
    return {
        ...f, selected, readTheme() { return activeTheme; },
        resetTheme() { activeTheme = undefined; },
        duplicateTheme() { duplicateActiveTheme = true; },
        switchTheme() { activeTheme = "Unrelated.theme.css"; },
        removeTheme() { installed.splice(1, 1); }
    };
}

test("downloads an encrypted theme selection and only activates a verified matching local file", async () => {
    const f = themeFixture();
    assert.equal(await f.run(), undefined, "theme activation must not acknowledge a settings download");
    assert.deepEqual(f.sheets[0].options, ["Réglages", "Thèmes installés", "Annuler"]);
    assert.equal(f.sheets[1].title, "Thèmes installés Cloud · v4");
    assert.deepEqual(f.sheets[1].options, ["Activer " + f.selected, "Annuler"]);
    assert.match(f.sheets[1].text, /2026-12-11 13:14 UTC.*fichier absent.*Ocean.theme.css/su);
    assert.doesNotMatch(JSON.stringify(f.sheets), /example.test|escape.theme|Unrelated.theme/);
    assert.deepEqual(f.calls, ["manifest", ["settings", settings], "decrypt", "manifest", ["activate theme", f.selected]]);
    assert.deepEqual(f.toasts, ["Thème activé sur cet appareil · v4."]);
});

test("an explicitly disabled base theme can be restored without altering QuickCSS or settings", async () => {
    const f = themeFixture({ themeSettings: { enabledThemes: [], themeLinks: [], enabledThemeLinks: [] } });
    assert.equal(await f.run(), undefined, "theme changes must not acknowledge the settings checkpoint");
    assert.deepEqual(f.sheets[1].options, ["Désactiver le thème de base", "Annuler"]);
    assert.match(f.sheets[1].text, /conserve le QuickCSS local.*Ocean\.theme\.css/su);
    assert.deepEqual(f.calls, ["manifest", ["settings", settings], "decrypt", "manifest", "clear base theme"]);
    assert.deepEqual(f.toasts, ["Thème de base désactivé sur cet appareil · v4."]);
    assert.equal(f.readTheme(), undefined);
    assert.equal(f.readCss(), ".local { }");
});

test("an absent, malformed, filtered or online-only theme selection never clears a local theme", async t => {
    for (const [description, themeSettings] of [
        ["missing", {}],
        ["malformed", { enabledThemes: {} }],
        ["filtered", { enabledThemes: ["../unavailable.theme.css"] }],
        ["unknown", { enabledThemes: ["Uninstalled.theme.css"] }],
        ["online", { enabledThemes: [], themeLinks: ["https://example.test/online.theme.css"] }],
        ["enabled online", { enabledThemes: [], enabledThemeLinks: ["https://example.test/online.theme.css"] }],
        ["invalid links", { enabledThemes: [], enabledThemeLinks: "https://example.test/online.theme.css" }]
    ]) await t.test(description, async () => {
        const f = themeFixture({ themeSettings });
        await f.run();
        assert.equal(f.sheets.length, 1);
        assert.equal(f.readTheme(), "Ocean.theme.css");
        assert.deepEqual(f.calls, ["manifest", ["settings", settings], "decrypt"]);
        assert.doesNotMatch(JSON.stringify(f.sheets), /example\.test/);
    });
});

test("disabling a theme is scoped to the reviewed revision, active account and local theme", async t => {
    for (const reason of ["changed remotely", "account switched", "local theme changed", "local theme duplicated", "cancelled", "old host", "already disabled", "unconfirmed clear"]) {
        await t.test(reason, async () => {
            const f = themeFixture({
                themeSettings: { enabledThemes: [] },
                revisions: reason === "changed remotely" ? [[settings], [entry("settings", 5)]] : [[settings]],
                answers: reason === "cancelled" ? [1, 1] : [1, 0]
            });
            if (reason === "account switched") f.afterReview(f.disable);
            if (reason === "local theme changed") f.afterReview(f.switchTheme);
            if (reason === "local theme duplicated") f.afterReview(f.duplicateTheme);
            if (reason === "old host") delete f.options.installedThemes.clear;
            if (reason === "already disabled") f.resetTheme();
            if (reason === "unconfirmed clear") f.options.installedThemes.clear = () => {};
            await f.run();
            assert.ok(!f.calls.includes("clear base theme"));
            if (reason === "changed remotely") assert.match(f.toasts[0], /sauvegarde Cloud a changé/u);
            if (reason.startsWith("local theme")) assert.match(f.toasts[0], /thèmes locaux ont changé/u);
            if (reason === "old host") assert.match(f.toasts[0], /ne permet pas de désactiver/u);
            if (reason === "already disabled") assert.match(f.toasts[0], /Aucun thème de base n’est actif/u);
            if (reason === "unconfirmed clear") assert.match(f.toasts[0], /Impossible de confirmer la désactivation/u);
        });
    }
});

test("theme activation rechecks the same account, remote revision and local theme at the final choice", async t => {
    for (const variant of ["stale remote", "removed remote", "account switch", "switch during revision", "different local theme", "removed local theme", "cancel"]) {
        await t.test(variant, async () => {
            const f = themeFixture({
                revisions: variant === "stale remote" ? [[settings], [entry("settings", 5)]]
                    : variant === "removed remote" ? [[settings], []] : [[settings]],
                answers: variant === "cancel" ? [1, 1] : [1, 0]
            });
            if (variant === "account switch") f.afterReview(f.disable);
            if (variant === "different local theme") f.afterReview(f.switchTheme);
            if (variant === "removed local theme") f.afterReview(f.removeTheme);
            if (variant === "switch during revision") {
                const readManifest = f.options.cloud.getManifest;
                f.options.cloud.getManifest = async () => {
                    if (f.calls.includes("decrypt")) f.disable();
                    return readManifest();
                };
            }
            await f.run();
            assert.ok(!f.calls.some(call => call[0] === "activate theme"));
            if (variant.endsWith("remote")) assert.match(f.toasts[0], /sauvegarde Cloud a changé/u);
            else if (variant.endsWith("local theme")) assert.match(f.toasts[0], /thèmes locaux ont changé/u);
            else assert.deepEqual(f.toasts, []);
            if (variant === "cancel" || variant === "account switch") {
                assert.equal(f.calls.filter(call => call === "manifest").length, 1);
            }
        });
    }
});

test("a denied final theme revision check reaches the Cloud session owner", async () => {
    const f = themeFixture();
    const denied = new SunbirdCloudJsonError("unauthorized");
    const readManifest = f.options.cloud.getManifest;
    f.options.cloud.getManifest = async () => {
        if (f.calls.includes("decrypt")) throw denied;
        return readManifest();
    };
    await assert.rejects(f.run(), error => error === denied);
    assert.ok(!f.calls.some(call => call[0] === "activate theme"));
    assert.deepEqual(f.toasts, []);
});

async function checkNativeThemeDownload(t, disabled, online = false) {
    const { checksumBytes, createCloudKey, deriveCloudAuthorization, encryptCloudPayload } = classicCrypto;
    const account = "123456789012345678";
    const key = createCloudKey();
    const authorization = "Bearer " + await deriveCloudAuthorization(key);
    const candidate = "Forest.theme.css";
    const ciphertext = await encryptCloudPayload(key, JSON.stringify({
        settings: {
            enabledThemes: disabled ? [] : [candidate], plugins: { UnitConverter: { myUnits: "metric" } },
            ...(online && { enabledThemeLinks: ["https://themes.equicord.org/api/42"] })
        }
    }));
    const checksum = await checksumBytes(ciphertext);
    const reviewed = { ...settings, checksum, size: ciphertext.byteLength, etag: `"${settings.version}-${checksum}"` };
    const paths = [];
    const toasts = [];
    const applied = [];
    const installed = [];
    let activeAccount = account;
    let activeTheme = "Ocean.theme.css";
    const action = online ? "Installer le thème n°42" : disabled ? "Désactiver le thème de base" : "Activer " + candidate;
    const expectedTheme = disabled ? null : candidate;
    let keyCommand;
    const direct = registerSunbirdCloudDirect({
        commands: { register(command) { keyCommand = command; } },
        sleep: () => new Promise(() => {}),
        async fetch(url, init) {
            const target = new URL(url);
            assert.equal(target.origin, "https://api.midnightcord.fr");
            assert.equal(init.method, "GET");
            assert.equal(init.headers.Authorization, authorization);
            assert.equal(init.body, undefined);
            paths.push(target.pathname);
            const manifest = "/v1/cloud/manifest";
            if (target.pathname !== manifest) assert.equal(target.pathname, "/v1/cloud/data/settings");
            return { status: 200, ok: true, text: () => JSON.stringify(target.pathname === manifest
                ? { schema: 1, entries: [reviewed] }
                : { entry: reviewed, data: Buffer.from(ciphertext).toString("base64url") }) };
        },
        ...(online && { async fetchBytes(url, options) {
            assert.equal(url, "https://themes.equicord.org/api/download/42");
            assert.deepEqual(options, { maxBytes: 1024 * 1024 });
            return { status: 200, body: Buffer.from("body { color: red; }") };
        } }),
        themes: {
            supported: () => true,
            list: () => ["Ocean.theme.css", candidate].map(id => ({ id, name: id, active: id === activeTheme })),
            apply(id) { activeTheme = id; applied.push(id); },
            clear() { activeTheme = null; applied.push(null); },
            ...(online && { async installLocalCssForForeground(owner, filename, data) {
                installed.push([owner, filename, Buffer.from(data).toString()]);
                return "installed";
            } })
        },
        prepareSettingsDownload() { assert.fail("Only a local theme was chosen."); },
        ui: {
            currentPlace: () => ({ currentUserId: activeAccount }),
            toast: message => toasts.push(message),
            async showSheet({ options }) {
                for (const label of ["Transferts manuels", online ? "Thèmes Equicord" : "Thèmes installés", action]) {
                    if (options.includes(label)) return options.indexOf(label);
                }
                assert.fail("Unexpected Cloud dialog");
            }
        }
    }, id => id === account, () => true, () => ({}), () => assert.fail("Manual theme receipt must not reconcile settings."),
    undefined, () => assert.fail("Theme changes must not acknowledge settings."));
    t.after(() => direct.stop());
    await keyCommand.execute("", { currentUserId: account, options: { fichier: { data: Buffer.from(key) } } });
    const receive = direct.manualButtons.find(button => button.label === "Télécharger du Cloud");
    assert.ok(receive);
    assert.deepEqual(paths, []);
    await receive.onPress();
    const expectedPaths = ["/v1/cloud/manifest", "/v1/cloud/data/settings", "/v1/cloud/manifest"];
    if (online) expectedPaths.push("/v1/cloud/manifest");
    assert.deepEqual(paths, expectedPaths);
    assert.deepEqual(applied, online ? [] : [expectedTheme]);
    assert.deepEqual(installed, online ? [[account, "equicord-42.theme.css", "body { color: red; }"]] : []);
    assert.match(toasts.at(-1), online ? /Thème Equicord installé/u : disabled ? /Thème de base désactivé.*v4/u : /Thème activé.*v4/u);
    activeAccount = "223456789012345678";
    await receive.onPress();
    assert.deepEqual(paths, expectedPaths);
    assert.deepEqual(applied, online ? [] : [expectedTheme]);
}

test("the native Cloud download action restores an installed theme independently of QuickCSS and settings", async t => {
    await t.test("activates an installed theme", child => checkNativeThemeDownload(child, false));
    await t.test("clears the base theme from an authenticated disabled snapshot", child => checkNativeThemeDownload(child, true));
    await t.test("installs a published Equicord link from the encrypted Classic backup", child => checkNativeThemeDownload(child, false, true));
});

test("Cloud restores only exact Equicord references and rechecks the revision and foreground after downloading", async t => {
    const account = "123456789012345678";
    for (const mode of ["success", "cancel", "account", "revision", "invalid"]) await t.test(mode, async () => {
        const f = themeFixture({
            themeSettings: {
                enabledThemeLinks: [
                    "https://themes.equicord.org/api/42", "https://themes.equicord.org/api/download/42",
                    "https://themes.equicord.org/api/12?unsigned=fixture", "https://themes.equicord.org.evil.test/api/92",
                    "https://example.test/api/96"
                ],
                themeLinks: ["https://themes.equicord.org/api/71"]
            },
            revisions: mode === "revision" ? [[settings], [settings], [entry("settings", 5)]] : [[settings]],
            answers: [2, mode === "cancel" ? 2 : 1]
        });
        const fetched = [], installed = [];
        let foreground = true;
        f.options.accountId = account;
        f.options.onlineThemes = {
            async fetchBytes(url) {
                fetched.push(url);
                if (mode === "account") foreground = false;
                return { status: 200, body: Buffer.from(mode === "invalid" ? "<html>Error" : "body { color: red; }") };
            },
            async install(...args) { installed.push(args); return "installed"; },
            foreground: () => foreground
        };
        assert.equal(await f.run(), undefined);
        assert.deepEqual(f.sheets[1].options, ["Installer le thème n°42", "Installer le thème n°71", "Annuler"]);
        assert.deepEqual(fetched, mode === "cancel" ? [] : ["https://themes.equicord.org/api/download/71"]);
        assert.deepEqual(installed.map(([owner, filename]) => [owner, filename]), mode === "success" ? [[account, "equicord-71.theme.css"]] : []);
        assert.equal(f.readTheme(), "Ocean.theme.css");
        if (mode === "revision") assert.match(f.toasts.at(-1), /sauvegarde Cloud a changé/u);
    });
});

test("receiving QuickCSS previews the remote sheet and writes it against the original local bytes only", async () => {
    const original = "\n .local { }\n";
    const sheet = "/* A */\n" + " ".repeat(1_250) + ".tail { }";
    const f = fixture({ revisions: [[settings, css]], answers: [1, 0], localCss: original, quickCss: sheet });
    assert.deepEqual(await f.run(), { item: "quickCss", revision: css.etag, css: sheet });
    assert.equal(f.sheets[1].title, "QuickCSS Cloud · v2");
    assert.match(f.sheets[1].text, /Début du QuickCSS Cloud.*\/\* A \*\//su);
    assert.doesNotMatch(f.sheets[1].text, /\.tail/u);
    assert.deepEqual(f.calls, ["manifest", ["quickCss", css], "decrypt", "manifest", ["local CSS", sheet, original]]);
    assert.equal(f.readCss(), sheet);
    const clear = fixture({ revisions: [[css]], quickCss: "" });
    await clear.run();
    assert.match(clear.sheets[0].text, /effacera le QuickCSS local/u);
    assert.equal(clear.readCss(), "");
});

test("never overwrites local QuickCSS edits, including a change at the native compare-and-set", async () => {
    const beforeApply = fixture({ revisions: [[css]] });
    beforeApply.afterReview(() => beforeApply.editCss(".new {}"));
    await beforeApply.run();
    assert.equal(beforeApply.readCss(), ".new {}");
    assert.ok(!beforeApply.calls.some(call => call[0] === "local CSS"));
    const cas = fixture({ revisions: [[css]] });
    const write = cas.options.themes.setQuickCss;
    cas.options.themes.setQuickCss = (next, expected) => {
        cas.editCss(".concurrent {}");
        return write(next, expected);
    };
    await cas.run();
    assert.equal(cas.readCss(), ".concurrent {}");
    assert.match(cas.toasts[0], /Impossible d’appliquer/u);

    const silentWrite = fixture({ revisions: [[css]] });
    silentWrite.options.themes.setQuickCss = () => true;
    assert.equal(await silentWrite.run(), undefined);
    assert.match(silentWrite.toasts[0], /Impossible d’appliquer/u);
});

test("an account switch prevents local apply and stops late data before decryption", async () => {
    const review = fixture();
    review.afterReview(review.disable);
    await review.run();
    assert.equal(review.calls.filter(call => call === "manifest").length, 1);
    assert.ok(!review.calls.includes("apply settings"));
    assert.deepEqual(review.toasts, []);
    const fetch = fixture();
    fetch.beforePayload(fetch.disable);
    await fetch.run();
    assert.deepEqual(fetch.calls, ["manifest", ["settings", settings]]);
    assert.deepEqual(fetch.sheets, []);
    const finalCheck = fixture();
    const prepare = finalCheck.options.prepareSettingsDownload;
    finalCheck.options.prepareSettingsDownload = preferences => ({
        ...prepare(preferences),
        isUnchanged() { finalCheck.disable(); return true; }
    });
    await finalCheck.run();
    assert.ok(!finalCheck.calls.includes("apply settings"));
    assert.deepEqual(finalCheck.toasts, []);
});

test("returns only the unauthorised Cloud error to the session owner", async () => {
    const f = fixture();
    const unauthorized = new SunbirdCloudJsonError("unauthorized");
    f.options.cloud.getManifest = async () => { throw unauthorized; };
    await assert.rejects(f.run(), error => error === unauthorized);
    assert.deepEqual(f.toasts, []);
    f.options.cloud.getManifest = async () => { throw new Error("local-sensitive-fixture"); };
    await f.run();
    assert.deepEqual(f.toasts, ["Impossible de recevoir cette sauvegarde Cloud."]);
});


test("restores only the reviewed WASM volume and waits for the separate native decision", async () => {
    const f = fixture({ answers: [1, 1] });
    const data = JSON.stringify({ settings: { plugins: {
        NotificationVolume: { notificationVolume: 0 }, VoiceChannelLog: { logVideo: false },
        UnitConverter: { myUnits: "metric" }
    } } });
    f.options.cloud.getSettings = async expected => {
        f.calls.push(["settings", expected]);
        return { entry: expected, data: "", ciphertext: Buffer.from(data) };
    };
    f.options.prepareWasmRestore = preferences => {
        assert.equal(preferences.NotificationVolume.notificationVolume, 0);
        assert.equal(preferences.VoiceChannelLog.logVideo, false);
        return [{
            key: "sunbirdVoiceLogVideo",
            label: "Journal vocal · Caméras",
            preview: "Journal vocal · Caméras · activé → désactivé",
            isUnchanged: () => true,
            begin() { assert.fail("only the chosen setting should open consent"); }
        }, {
            key: "sunbirdNotificationVolume",
            label: "Volume des notifications",
            preview: "Volume des notifications · 42 % → 0 %",
            isUnchanged: () => true,
            begin() {
                f.calls.push("open native consent");
                return {
                    result: Promise.resolve("applied"),
                    close() { f.calls.push("close native consent"); }
                };
            }
        }];
    };
    f.options.setWasmCleanup = close => f.calls.push(close ? "bind native consent" : "unbind native consent");
    await f.run();
    assert.deepEqual(f.sheets[0].options, ["Réglages", "Réglages Rust", "Annuler"]);
    assert.equal(f.sheets[1].title, "Réglages Rust Cloud · v4");
    assert.deepEqual(f.sheets[1].options, ["Journal vocal · Caméras", "Volume des notifications", "Annuler"]);
    assert.match(f.sheets[1].text, /42 % → 0 %/u);
    assert.deepEqual(f.calls, ["manifest", ["settings", settings], "decrypt", "manifest",
        "open native consent", "bind native consent", "close native consent", "unbind native consent"]);
    assert.deepEqual(f.toasts, ["Le réglage du module Rust a été enregistré."]);
});

test("the manual Cloud filter carries Classic server counter settings to the selected native prompt", async () => {
    const f = fixture({ answers: [1, 0] });
    const data = JSON.stringify({ settings: { plugins: {
        ServerListIndicators: { enabled: true, mode: 3, useCompact: false, showServerListIndicators: true }
    } } });
    f.options.cloud.getSettings = async expected => ({ entry: expected, data: "", ciphertext: Buffer.from(data) });
    f.options.prepareWasmRestore = preferences => {
        assert.deepEqual(preferences, { ServerListIndicators: { mode: 3, useCompact: false } });
        return [{
            key: "sunbirdServerListIndicatorsMode",
            label: "Compteurs affichés",
            preview: "Compteurs affichés · Amis en ligne → Amis en ligne et serveurs",
            previous: 2,
            isUnchanged: () => true,
            begin() {
                f.calls.push("open manual counter choice");
                return { result: Promise.resolve("applied"), close() {} };
            }
        }];
    };
    await f.run();
    assert.match(f.sheets[1].text, /Amis en ligne → Amis en ligne et serveurs/u);
    assert.ok(f.calls.includes("open manual counter choice"));
});

test("a stale Cloud review cannot open write consent, and stopping dismisses a pending volume operation", async () => {
    const stale = fixture({ revisions: [[settings], [entry("settings", 5)]], answers: [1, 0] });
    stale.options.prepareWasmRestore = () => [{
        key: "sunbirdNotificationVolume",
        label: "Volume des notifications",
        preview: "Volume",
        isUnchanged: () => true,
        begin() { assert.fail("stale revision must not open the native dialog"); }
    }];
    await stale.run();
    assert.match(stale.toasts[0], /sauvegarde Cloud a changé/u);

    const switched = fixture({ answers: [1] });
    switched.options.prepareWasmRestore = () => { assert.fail("another account must not read the backup"); };
    switched.options.isWasmActive = () => false;
    await switched.run();
    assert.deepEqual(switched.calls, ["manifest"]);
    assert.deepEqual(switched.toasts, []);

    const waiting = fixture({ answers: [1, 0] });
    const opened = Promise.withResolvers();
    const result = Promise.withResolvers();
    let closed = false;
    waiting.options.prepareWasmRestore = () => [{
        key: "sunbirdNotificationVolume",
        label: "Volume des notifications",
        preview: "Volume",
        isUnchanged: () => true,
        begin() {
            return {
                result: result.promise,
                close() { closed = true; result.resolve("denied"); }
            };
        }
    }];
    waiting.options.setWasmCleanup = close => { if (close) opened.resolve(close); };
    const download = waiting.run();
    const close = await opened.promise;
    waiting.disable();
    close();
    await download;
    assert.equal(closed, true);
    assert.deepEqual(waiting.toasts, []);
});
