/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import classicCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { registerSunbirdCloudDirect } from "../cloud-direct-sync.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const ocean = "Ocean.theme.css";
const forest = "Forest.theme.css";
const plain = "Plain.theme.json";
const manifestPath = "/v1/cloud/manifest";
const settingsPath = "/v1/cloud/data/settings";
const enable = "Activer la réception automatique des thèmes";
const disable = "Arrêter la réception automatique des thèmes";
const sync = "Synchroniser maintenant";
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, { mode = "Recevoir les réglages", hasThemes = true, canClear = true } = {}) {
    const { checksumBytes, createCloudKey, deriveCloudAuthorization, encryptCloudPayload } = classicCrypto;
    const key = createCloudKey();
    const authorization = "Bearer " + await deriveCloudAuthorization(key);
    const applied = [], notices = [], requests = [], dialogs = [], sleeps = [];
    let remote, onManifest, onConfirmation, command, choice;
    let foreground = account;
    let local = ocean;
    let installed = [ocean, forest, plain];

    async function prepare(version, selection, extra = {}) {
        const ciphertext = await encryptCloudPayload(key, JSON.stringify({ settings: { plugins: {}, enabledThemes: selection, ...extra } }));
        const checksum = await checksumBytes(ciphertext);
        return {
            entry: { key: "settings", version, checksum, size: ciphertext.length, updatedAt: "2026-12-13T10:00:00.000Z",
                etag: `"${version}-${checksum}"` },
            data: Buffer.from(ciphertext).toString("base64url")
        };
    }

    async function update(version, selection, extra) { remote = await prepare(version, selection, extra); }

    await update(1, [forest]);
    const direct = registerSunbirdCloudDirect({
        commands: { register(value) { command = value; } },
        sleep: milliseconds => new Promise(resolve => sleeps.push({ milliseconds, resolve })),
        async fetch(url, init) {
            assert.equal(new URL(url).origin, "https://api.midnightcord.fr");
            assert.equal(init.method, "GET");
            assert.equal(init.headers.Authorization, authorization);
            assert.equal(init.body, undefined);
            const path = new URL(url).pathname;
            requests.push(path);
            if (path === manifestPath) await onManifest?.();
            else assert.equal(path, settingsPath);
            const result = path === manifestPath ? { schema: 1, entries: remote ? [remote.entry] : [] } : remote;
            return { status: 200, ok: true, text: () => JSON.stringify(result) };
        },
        ...(hasThemes && { themes: {
            supported: () => true,
            list: () => installed.map(id => ({ id, active: id === local, name: id })),
            apply(id) { local = id; applied.push(id); },
            ...(canClear && { clear() { local = null; applied.push(null); } }),
            quickCss() { return "body { color: red; }"; },
            setQuickCss() { assert.fail("Themes must not change the QuickCSS overlay"); },
            installLocalCssForForeground() { assert.fail("Themes must not install files automatically"); }
        } }),
        ui: {
            currentPlace: () => ({ currentUserId: foreground }),
            toast: message => notices.push(message),
            async showSheet(sheet) {
                dialogs.push(sheet);
                if (sheet.title === enable) {
                    if (onConfirmation) await onConfirmation();
                    return 0;
                }
                return sheet.options.indexOf(sheet.title === "Cloud Midnightcord" ? choice : mode);
            }
        }
    }, id => id === account, () => true, () => ({}), () => undefined);
    t.after(() => direct.stop());
    await command.execute("", { currentUserId: account, options: { fichier: { data: Buffer.from(key) } } });
    await tick();
    return {
        applied, notices, requests, dialogs, sleeps, update, prepare,
        publish(snapshot) { remote = snapshot; },
        setLocal(id) { local = id; },
        removeFile(id) { installed = installed.filter(item => item !== id); },
        switchAccount() { foreground = otherAccount; },
        removeBackup() { remote = undefined; },
        beforeManifest(fn) { onManifest = fn; },
        beforeConfirmation(fn) { onConfirmation = fn; },
        async choose(label) { choice = label; await direct.openNativeSettings(); },
        async poll() { sleeps.at(-1).resolve(); await tick(); }
    };
}

test("native settings opt in to higher confirmed theme revisions and leave the current revision intact", async t => {
    const f = await fixture(t);
    assert.deepEqual(f.applied, []);
    await f.update(2, [plain]);
    await f.poll();
    assert.deepEqual(f.applied, []);
    await f.choose(enable);
    assert.match(f.dialogs.at(-1).text, /après v2/u);
    await f.choose(sync);
    assert.deepEqual(f.applied, []);

    await f.update(3, [forest]);
    const after = f.requests.length;
    await f.poll();
    assert.deepEqual(f.requests.slice(after), [manifestPath, settingsPath, manifestPath]);
    assert.deepEqual(f.applied, [forest]);
    await f.poll();
    assert.deepEqual(f.applied, [forest]);
    await f.update(4, [], { themeLinks: [], enabledThemeLinks: [] });
    await f.choose(sync);
    assert.deepEqual(f.applied, [forest, null]);
    assert.ok(f.notices.some(message => /désactivé · Cloud v4/u.test(message)));
    await f.choose(disable);
    await f.update(5, [plain]);
    await f.poll();
    assert.deepEqual(f.applied, [forest, null]);
});

test("a local edit or an account change during the final verification preserves the local theme", async t => {
    for (const reason of ["local", "account", "removed", "revision"]) await t.test(reason, async child => {
        const f = await fixture(child);
        await f.choose(enable);
        await f.update(2, [forest]);
        const next = reason === "revision" ? await f.prepare(3, [plain]) : undefined;
        let manifests = 0;
        f.beforeManifest(() => {
            if (++manifests !== 2) return;
            if (reason === "local") f.setLocal(plain);
            if (reason === "account") f.switchAccount();
            if (reason === "removed") f.removeFile(forest);
            if (reason === "revision") f.publish(next);
        });
        await f.poll();
        assert.deepEqual(f.applied, []);
        if (reason === "revision") {
            await f.poll();
            assert.deepEqual(f.applied, [plain]);
        }
    });
});

test("replaced, missing, ambiguous or nonlocal snapshots never change the theme", async t => {
    const cases = [
        ["rollback", f => f.update(2, [forest])],
        ["same revision new proof", async f => { await f.update(1, [plain]); }],
        ["absent backup", f => f.removeBackup()],
        ["multiple", f => f.update(2, [plain, forest])],
        ["invalid alongside one", f => f.update(2, [plain, "../unknown.theme.css"])],
        ["online", f => f.update(2, [forest], { enabledThemeLinks: ["https://themes.equicord.org/api/42"] })],
        ["missing file", async f => { f.removeFile(forest); await f.update(2, [forest]); }]
    ];
    for (const [reason, replace] of cases) await t.test(reason, async child => {
        const f = await fixture(child);
        if (reason === "rollback") {
            await f.update(3, [plain]);
            await f.poll();
        }
        await f.choose(enable);
        await replace(f);
        await f.poll();
        assert.deepEqual(f.applied, []);
        assert.match(f.notices.at(-1), /Réception des thèmes arrêtée/u);
        await f.update(4, [forest]);
        await f.poll();
        assert.deepEqual(f.applied, []);
    });
});

test("only receiving settings exposes the action, and a changed confirmation cannot arm it", async t => {
    for (const options of [{ mode: "Transferts manuels" }, { mode: "Recevoir uniquement le QuickCSS" }, { hasThemes: false }]) {
        await t.test(JSON.stringify(options), async child => {
            const f = await fixture(child, options);
            await f.choose(enable);
            assert.ok(!f.dialogs.at(-1).options.includes(enable));
            assert.deepEqual(f.applied, []);
        });
    }
    await t.test("confirmation races", async child => {
        const f = await fixture(child);
        f.beforeConfirmation(() => f.update(2, [forest]));
        await f.choose(enable);
        assert.match(f.notices.at(-1), /a changé/u);
        await f.update(3, [forest]);
        await f.poll();
        assert.deepEqual(f.applied, []);
    });
    await t.test("clear is unavailable", async child => {
        const f = await fixture(child, { canClear: false });
        await f.choose(enable);
        await f.update(2, []);
        await f.poll();
        assert.deepEqual(f.applied, []);
        assert.match(f.notices.at(-1), /n’a pas confirmé le changement/u);
    });
});
