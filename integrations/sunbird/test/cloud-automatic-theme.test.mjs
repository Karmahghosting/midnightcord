/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import classicCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { createSunbirdCloudCrypto } from "../cloud-crypto.mts";
import { registerSunbirdCloudDirect } from "../cloud-direct-sync.mts";
import { createSunbirdRememberedCloud } from "../cloud-remembered.mts";
import { createCloudThemeCheckpoint } from "../cloud-theme-checkpoint.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const ocean = "Ocean.theme.css";
const forest = "Forest.theme.css";
const plain = "Plain.theme.json";
const manifestPath = "/v1/cloud/manifest";
const settingsPath = "/v1/cloud/data/settings";
const enable = "Activer la réception automatique des thèmes";
const disable = "Arrêter la réception automatique des thèmes";
const resumeThemes = "Reprendre les thèmes sur ce PC";
const sync = "Synchroniser maintenant";
const tick = () => new Promise(resolve => setImmediate(resolve));
const profileKey = "cloudDirectProfile.v1." + account;

function localState() {
    return { key: classicCrypto.createCloudKey(), local: ocean, data: new Map(), bindings: new Map() };
}

async function fixture(t, { mode = "Recevoir les réglages", hasThemes = true, canClear = true, state, resume = false, rememberThemes = true } = {}) {
    const { checksumBytes, createCloudKey, deriveCloudAuthorization, encryptCloudPayload } = classicCrypto;
    const key = state?.key ?? createCloudKey();
    const authorization = "Bearer " + await deriveCloudAuthorization(key);
    const applied = [], notices = [], requests = [], dialogs = [], sleeps = [];
    let remote = state?.remote;
    let onManifest, onConfirmation, onNativeApply, command, choice;
    let foreground = account;
    let local = state ? state.local : ocean;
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

    function publish(snapshot) {
        remote = snapshot;
        if (state) state.remote = remote;
    }

    async function update(version, selection, extra) { publish(await prepare(version, selection, extra)); }

    function setLocal(id) {
        local = id;
        if (state) state.local = id;
    }

    if (!remote) await update(1, [forest]);
    const remembered = state ? createSunbirdRememberedCloud({
        get: key => state.data.get(key),
        set(key, value) { if (state.allowStore?.(value) !== false) state.data.set(key, structuredClone(value)); },
        delete: key => state.data.delete(key),
        keys: () => [...state.data.keys()]
    }, {
        async protect(owner, mode, raw) {
            const blob = (state.bindings.size + 1).toString(16).padStart(4, "0");
            state.bindings.set(blob, { owner, mode, raw });
            return blob;
        },
        async unprotect(owner, mode, blob) {
            const decoded = state.bindings.get(blob);
            assert.equal(decoded.owner, owner);
            assert.equal(decoded.mode, mode);
            return decoded.raw;
        }
    }, async () => ({ id: foreground })) : undefined;
    const direct = registerSunbirdCloudDirect({
        commands: { register(value) { command = value; } },
        remembered,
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
            apply(id) {
                if (onNativeApply?.(id) === false) return;
                setLocal(id);
                applied.push(id);
            },
            ...(canClear && { clear() { setLocal(null); applied.push(null); } }),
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
                    return state && rememberThemes ? sheet.options.indexOf(resumeThemes) : 0;
                }
                if (state && sheet.options.includes("Reprendre sur ce PC")) return sheet.options.indexOf("Reprendre sur ce PC");
                return sheet.options.indexOf(sheet.title === "Cloud Midnightcord" ? choice : mode);
            }
        }
    }, id => id === account, () => true, () => ({}), () => undefined);
    t.after(() => direct.stop());
    if (resume) await direct.resumeOnStartup(account);
    else await command.execute("", { currentUserId: account, options: { fichier: { data: Buffer.from(key) } } });
    await tick();
    return {
        applied, notices, requests, dialogs, sleeps, update, prepare, publish, setLocal,
        stop: direct.stop,
        removeFile(id) { installed = installed.filter(item => item !== id); },
        switchAccount() { foreground = otherAccount; },
        removeBackup() { publish(undefined); },
        beforeManifest(fn) { onManifest = fn; },
        beforeConfirmation(fn) { onConfirmation = fn; },
        beforeNativeApply(fn) { onNativeApply = fn; },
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

    await f.update(3, ["Forest.css"]);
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

test("the remembered theme choice resumes by exact version and survives confirmed native updates", async t => {
    const state = localState();
    const first = await fixture(t, { state });
    assert.equal(state.data.get(profileKey).checkpoints?.baseTheme, undefined);
    await first.choose(enable);
    const saved = state.data.get(profileKey).checkpoints.baseTheme;
    assert.match(saved, /^1\.1-/u);
    assert.doesNotMatch(saved, /Ocean|Forest/u);
    assert.deepEqual(first.applied, []);
    first.stop();

    await first.update(2, [forest]);
    const restored = await fixture(t, { state, resume: true });
    assert.deepEqual(restored.applied, [forest]);
    assert.match(state.data.get(profileKey).checkpoints.baseTheme, /^1\.2-/u);
    restored.stop();

    const sameVersion = await fixture(t, { state, resume: true });
    assert.deepEqual(sameVersion.applied, []);
    await sameVersion.choose(disable);
    assert.equal(state.data.get(profileKey).checkpoints?.baseTheme, undefined);
    sameVersion.stop();
    await first.update(3, [plain]);
    const disabled = await fixture(t, { state, resume: true });
    assert.deepEqual(disabled.applied, []);
});

test("older remembered profiles, a session-only choice and a changed local theme do not arm an update after restart", async t => {
    for (const reason of ["legacy", "session only", "local edit"]) await t.test(reason, async child => {
        const state = localState();
        const first = await fixture(child, { state, rememberThemes: reason !== "session only" });
        if (reason !== "legacy") await first.choose(enable);
        first.stop();
        if (reason === "local edit") first.setLocal(plain);
        await first.update(2, [forest]);
        const restored = await fixture(child, { state, resume: true });
        assert.deepEqual(restored.applied, []);
        assert.equal(state.data.get(profileKey).checkpoints?.baseTheme, undefined);
        if (reason === "local edit") assert.ok(restored.notices.some(message => /Le thème local a changé/u.test(message)));
    });
});

test("a restart after dispatch never replays a possibly incomplete native theme write", async t => {
    for (const applied of [true, false]) await t.test(String(applied), async child => {
        const state = localState();
        const first = await fixture(child, { state });
        await first.choose(enable);
        await first.update(2, [forest]);
        first.beforeNativeApply(id => {
            assert.match(state.data.get(profileKey).checkpoints.baseTheme, /^1\.2-/u);
            if (applied) first.setLocal(id);
            first.stop();
            return false;
        });
        await first.poll();
        const restored = await fixture(child, { state, resume: true });
        assert.deepEqual(restored.applied, []);
        await restored.update(3, [plain]);
        await restored.poll();
        assert.deepEqual(restored.applied, applied ? [plain] : []);
    });
});

test("a failed save prevents writing and a newer manifest unwinds an undispatched checkpoint", async t => {
    const state = localState();
    const f = await fixture(t, { state });
    await f.choose(enable);
    const saved = state.data.get(profileKey).checkpoints.baseTheme;
    await f.update(2, [forest]);
    state.allowStore = () => false;
    await f.poll();
    assert.deepEqual(f.applied, []);
    assert.equal(state.data.get(profileKey).checkpoints.baseTheme, saved);

    delete state.allowStore;
    const next = await f.prepare(3, [plain]);
    let manifests = 0;
    f.beforeManifest(() => { if (++manifests === 2) f.publish(next); });
    await f.poll();
    assert.deepEqual(f.applied, []);
    assert.equal(state.data.get(profileKey).checkpoints.baseTheme, saved);
    await f.poll();
    assert.deepEqual(f.applied, [plain]);
    assert.match(state.data.get(profileKey).checkpoints.baseTheme, /^1\.3-/u);
});

test("a theme checkpoint cannot be transplanted or edited after consent", t => {
    const crypto = createSunbirdCloudCrypto(classicCrypto.createCloudKey());
    t.after(() => crypto.close());
    const profile = { mode: "receive", protectedKey: "ab" };
    const original = createCloudThemeCheckpoint(crypto, account, profile);
    const receipt = original.encode({ version: 3, etag: '"3-' + "A".repeat(43) + '"' }, forest);
    assert.ok(receipt);
    assert.equal(original.matchesLocal(receipt, forest), true);
    assert.equal(original.matchesLocal(receipt, plain), false);
    assert.deepEqual(original.decode(receipt.checkpoint), receipt);
    assert.equal(original.decode(receipt.checkpoint.replace("1.3-", "1.4-")), undefined);
    for (const changed of [
        createCloudThemeCheckpoint(crypto, otherAccount, profile),
        createCloudThemeCheckpoint(crypto, account, { ...profile, mode: "write" }),
        createCloudThemeCheckpoint(crypto, account, { ...profile, protectedKey: "cd" })
    ]) assert.equal(changed.decode(receipt.checkpoint), undefined);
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
        ["multiple aliases of a destination", f => f.update(2, ["Forest.css", forest])],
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
