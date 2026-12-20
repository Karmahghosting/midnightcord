/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { createSunbirdCloudCrypto } from "../cloud-crypto.mts";
import { registerSunbirdCloudDirect } from "../cloud-direct-sync.mts";
import { createSunbirdNativeCloud } from "../cloud-native-entropy.mts";
import { createSunbirdRememberedCloud, maxSettingsCheckpointLength, originalCheckpointLength } from "../cloud-remembered.mts";
import { registerCloudSettingsImport } from "../cloud-settings-import.mts";
import { createUploadCheckpoint } from "../cloud-upload-checkpoint.mts";
import { tagField } from "../custom-command-tags.mts";
import { portableSettingFields } from "../portable-settings.mjs";
import { textRuleFields } from "../text-replace-rule-settings.mts";

const owner = "123456789012345678";
const other = "223456789012345678";
const manifestPath = "/v1/cloud/manifest";
const itemPath = "/v1/cloud/data/settings";
const startCommand = "midnightcord-cloud-direct";
const recoveryKeyAction = "Copier la clé de récupération";
const identityAction = "Vérifier l’identité Cloud";
const unlinkAction = "Dissocier cet appareil";
const historyAction = "Consulter l’historique Cloud";
const downloadAction = "Télécharger du Cloud";
const uploadAction = "Envoyer vers le Cloud";
const uploadCssAction = "Envoyer le QuickCSS";
const library = { url: "https://port-fixture.invalid/Midnightcord-CloudEntropy-x64.dll", sha256: "a".repeat(64) };
const blob = "af".repeat(278);
const cloudKey = cloudCrypto.createCloudKey();
const authorization = "Bearer " + await cloudCrypto.deriveCloudAuthorization(cloudKey);
const bytes = await cloudCrypto.encryptCloudPayload(cloudKey, '{"plugins":{"UnitConverter":{"myUnits":"metric"}}}');
const checksum = await cloudCrypto.checksumBytes(bytes);
const entry = { key: "settings", version: 1, checksum, size: bytes.length, etag: '"1-' + checksum + '"', updatedAt: "2026-12-11T00:00:00.000Z" };
const payload = { entry, data: Buffer.from(bytes).toString("base64url") };
const profileKey = id => "cloudDirectProfile.v1." + id;
const pause = () => new Promise(resolve => setImmediate(resolve));

function memory(entries = []) {
    const records = new Map(entries);
    return {
        records,
        get: key => records.get(key),
        set: (key, value) => records.set(key, structuredClone(value)),
        delete: key => records.delete(key),
        keys: () => [...records.keys()]
    };
}

test("forgetting an erased Cloud identity preserves a replacement profile for the same Discord user", () => {
    const stored = { mode: "receive", protectedKey: blob };
    const storage = memory([[profileKey(owner), stored]]);
    const remembered = createSunbirdRememberedCloud(storage, {
        protect: () => assert.fail("This path only removes a matching protected record"),
        unprotect: () => assert.fail("This path only compares protected records")
    }, async () => ({ id: owner }));
    const expected = remembered.read(owner);
    const replacement = { mode: "receive", protectedKey: "ff" };
    storage.set(profileKey(owner), replacement);
    assert.equal(remembered.forget(owner, expected), false);
    assert.deepEqual(remembered.read(owner), replacement);
    assert.equal(remembered.forget(owner, replacement), true);
    assert.equal(remembered.read(owner), undefined);
});

function checkpointManager(storage, getAccount = async () => ({ id: owner })) {
    return createSunbirdRememberedCloud(storage, {
        protect: () => assert.fail("checkpoint storage must leave consent protection intact"),
        unprotect: () => assert.fail("checkpoint storage must never unlock the Cloud key")
    }, getAccount);
}

test("remembering verifies the account and checks that the protected profile was stored", async () => {
    const storage = memory();
    const protection = {
        async protect() { return blob; },
        unprotect() { assert.fail("A new association must not need to unlock a saved key"); }
    };
    let active = other;
    const remembered = createSunbirdRememberedCloud(storage, protection, async () => ({ id: active }));
    assert.equal(await remembered.remember(owner, "write", cloudKey, () => true), false);
    assert.equal(storage.records.size, 0);

    active = owner;
    const dropped = createSunbirdRememberedCloud({ ...storage, set() {} }, protection, async () => ({ id: owner }));
    await assert.rejects(dropped.remember(owner, "write", cloudKey, () => true), /enregistrer/);
    assert.deepEqual(await remembered.remember(owner, "write", cloudKey, () => true), { mode: "write", protectedKey: blob });
});

test("a new recovery key cannot replace a profile that was linked during its setup", async () => {
    const storage = memory();
    const protecting = Promise.withResolvers();
    const remembered = createSunbirdRememberedCloud(storage, {
        protect: () => protecting.promise,
        unprotect() { assert.fail("A new key never unlocks the existing profile"); }
    }, async () => ({ id: owner }));
    const pending = remembered.remember(owner, "write", cloudKey, () => true, true);
    const existing = { mode: "receive", protectedKey: "ab" };
    storage.set(profileKey(owner), existing);
    protecting.resolve(blob);
    assert.equal(await pending, false);
    assert.deepEqual(remembered.read(owner), existing);
});

test("remembered profiles ignore invalid checkpoint slots without hiding the profile", async () => {
    const old = { mode: "pushCss", protectedKey: blob };
    const storage = memory([[profileKey(owner), old]]);
    const remembered = checkpointManager(storage);
    assert.deepEqual(remembered.read(owner), old);

    for (const bad of ["", "abcd\n", "é", "x".repeat(maxSettingsCheckpointLength + 1), false, [], {}]) {
        storage.set(profileKey(owner), { ...old, checkpoints: { settings: bad, quickCss: "mcp1.good" } });
        assert.deepEqual(remembered.read(owner), { ...old, checkpoints: { quickCss: "mcp1.good" } });
        assert.equal(await remembered.persistCheckpoint(owner, old, "settings", bad, () => true), false);
    }
    assert.equal(await remembered.persistCheckpoint(owner, old, "__proto__", "mcp1.bad", () => true), false);
    const oversizedCss = "a".repeat(originalCheckpointLength + 1);
    assert.equal(await remembered.persistCheckpoint(owner, old, "quickCss", oversizedCss, () => true), false);
    storage.set(profileKey(owner), { ...old, checkpoints: { quickCss: oversizedCss } });
    assert.deepEqual(remembered.read(owner), old);
    for (const mode of ["receive", "css", "write", "push"]) {
        const profile = { mode, protectedKey: blob };
        storage.set(profileKey(owner), { ...profile, checkpoints: { quickCss: "mcp1.old" } });
        assert.deepEqual(remembered.read(owner), profile);
        assert.equal(await remembered.persistCheckpoint(owner, profile, "quickCss", "mcp1.new", () => true), false);
        if (mode === "receive" || mode === "css") {
            assert.equal(await remembered.persistCheckpoint(owner, profile, "settings", "mcp1.new", () => true), false);
        }
    }
});

test("bidirectional checkpoints honor settings-only consent and reject a replaced mode", async () => {
    const stored = { mode: "write", protectedKey: blob };
    const storage = memory([[profileKey(owner), stored]]);
    const remembered = checkpointManager(storage);
    const current = () => true;
    assert.equal(await remembered.persistCheckpoint(owner, stored, "settings", "mcp1.settings", current), true);
    assert.equal(await remembered.persistCheckpoint(owner, stored, "quickCss", "mcp1.css", current), false);
    assert.deepEqual(remembered.read(owner), { ...stored, checkpoints: { settings: "mcp1.settings" } });

    const replacement = { mode: "writeCss", protectedKey: blob };
    storage.set(profileKey(owner), replacement);
    assert.equal(await remembered.persistCheckpoint(owner, stored, "settings", "mcp1.stale", current), false);
    assert.deepEqual(remembered.read(owner), replacement);
    assert.deepEqual(await Promise.all([
        remembered.persistCheckpoint(owner, replacement, "settings", "mcp1.new-settings", current),
        remembered.persistCheckpoint(owner, replacement, "quickCss", "mcp1.css", current)
    ]), [true, true]);
    assert.equal(await remembered.persistCheckpoint(owner, stored, "settings", undefined, current), false);
    assert.deepEqual(remembered.read(owner), { ...replacement, checkpoints: { settings: "mcp1.new-settings", quickCss: "mcp1.css" } });
});

test("remembered checkpoints preserve independent slots and clear without rewriting no-ops", async () => {
    const stored = { mode: "pushCss", protectedKey: blob };
    const storage = memory([[profileKey(owner), stored]]);
    const store = storage.set;
    let writes = 0;
    storage.set = (key, value) => { writes++; store(key, value); };
    const account = Promise.withResolvers();
    const remembered = checkpointManager(storage, () => account.promise);
    const expected = remembered.read(owner);
    const current = () => true;
    const maxLength = "a".repeat(maxSettingsCheckpointLength);
    const settings = remembered.persistCheckpoint(owner, expected, "settings", maxLength, current);
    const css = remembered.persistCheckpoint(owner, expected, "quickCss", "mcp1.css", current);
    account.resolve({ id: owner });

    assert.deepEqual(await Promise.all([settings, css]), [true, true]);
    assert.equal(writes, 2);
    assert.deepEqual(remembered.read(owner).checkpoints, { settings: maxLength, quickCss: "mcp1.css" });
    assert.equal(await remembered.persistCheckpoint(owner, expected, "settings", maxLength, current), true);
    assert.equal(writes, 2);
    assert.equal(await remembered.persistCheckpoint(owner, expected, "settings", undefined, current), true);
    assert.deepEqual(remembered.read(owner), { ...stored, checkpoints: { quickCss: "mcp1.css" } });
    assert.equal(await remembered.persistCheckpoint(owner, expected, "settings", undefined, current), true);
    assert.equal(writes, 3);
    assert.equal(await remembered.persistCheckpoint(owner, expected, "quickCss", undefined, current), true);
    assert.deepEqual(storage.get(profileKey(owner)), stored);
    assert.equal(writes, 4);
});

test("a delayed checkpoint cannot mutate a replaced profile or a different active account", async () => {
    const stored = { mode: "push", protectedKey: blob };
    const storage = memory([[profileKey(owner), stored], [profileKey(other), stored]]);
    const account = Promise.withResolvers();
    const remembered = checkpointManager(storage, () => account.promise);
    const expected = remembered.read(owner);
    let active = true;
    const current = () => active;
    const staleProfile = remembered.persistCheckpoint(owner, expected, "settings", "mcp1.settings", current);
    const wrongAccount = remembered.persistCheckpoint(other, stored, "settings", "mcp1.other", current);
    const replacement = { mode: "push", protectedKey: "ab" };
    storage.set(profileKey(owner), replacement);
    expected.protectedKey = replacement.protectedKey;
    account.resolve({ id: owner });

    assert.equal(await staleProfile, false);
    assert.equal(await wrongAccount, false);
    assert.deepEqual(remembered.read(owner), replacement);
    assert.deepEqual(remembered.read(other), stored);

    const staleSession = remembered.persistCheckpoint(owner, replacement, "settings", "mcp1.session", current);
    active = false;
    assert.equal(await staleSession, false);
    assert.deepEqual(remembered.read(owner), replacement);
});

test("pausing a protected profile preserves its latest checkpoints and prevents pending checkpoint updates", async () => {
    const stored = { mode: "write", protectedKey: blob, checkpoints: { settings: "mcp1.old" } };
    const storage = memory([[profileKey(owner), stored], [profileKey(other), stored]]);
    const account = Promise.withResolvers();
    const remembered = checkpointManager(storage, () => account.promise);
    const current = () => true;
    const updateBeforePause = remembered.persistCheckpoint(owner, stored, "settings", "mcp1.new", current);
    const pausing = remembered.setPaused(owner, stored, true, current);
    const updateAfterPause = remembered.persistCheckpoint(owner, stored, "settings", "mcp1.stale", current);
    account.resolve({ id: owner });
    assert.deepEqual(await Promise.all([updateBeforePause, pausing, updateAfterPause]), [true, true, false]);
    const paused = { ...stored, checkpoints: { settings: "mcp1.new" }, paused: true };
    assert.deepEqual(remembered.read(owner), paused);
    assert.deepEqual(remembered.read(other), stored);
    assert.equal(await remembered.setPaused(owner, stored, false, current), false);
    assert.equal(await remembered.setPaused(other, stored, true, current), false);
    assert.equal(await remembered.setPaused(owner, paused, false, current), true);
    assert.deepEqual(remembered.read(owner), { ...stored, checkpoints: paused.checkpoints });
});

function fixture(storage, firstAccount = owner, loadGate, {
    signedMode = "receive", themes, remote = entry, includeQuickCss = false, strictForeground = false, cachedAccount, waitForSettings
} = {}) {
    const commands = new Map();
    const requests = [];
    const nativeCalls = [];
    const prompts = [];
    const toasts = [];
    let activeAccount = firstAccount;
    let units = "imperial";
    let switchListener;
    let unload;
    let usedCachedIdentity = 0;
    let loadCount = 0;
    const libraryLoading = Promise.withResolvers();
    const nativeCloud = createSunbirdNativeCloud({
        async load(url, checksum) {
            assert.deepEqual({ url, sha256: checksum }, library);
            loadCount++;
            libraryLoading.resolve();
            if (loadGate) await loadGate.promise;
            return 7;
        },
        call(id, name, argument) {
            assert.equal(id, 7);
            nativeCalls.push(name);
            if (name === "midnightcord_cloud_protect") {
                assert.equal(argument, owner + ":receive:" + cloudKey);
                return blob;
            }
            if (name === "midnightcord_cloud_unprotect") {
                assert.equal(activeAccount, owner);
                if (argument === owner + ":" + signedMode + ":" + blob) return cloudKey;
                return undefined;
            }
            assert.fail("A read-only session makes no nonce calls.");
        }
    }, library);
    const definitions = { unitConverterUnits: { title: "Unités" } };
    const settings = { get unitConverterUnits() { return units; }, set unitConverterUnits(value) { units = value; } };
    const module = registerCloudSettingsImport({
        storage, themes,
        discord: {
            ...(strictForeground && { foregroundUser() { return activeAccount; } }),
            ...(cachedAccount !== null && { async me() {
                usedCachedIdentity++;
                return { id: cachedAccount ?? activeAccount };
            } })
        },
        commands: { register(command) { commands.set(command.name, command); } },
        ui: {
            ...(strictForeground && { currentPlace() { return { currentUserId: activeAccount, channelId: null, guildId: null }; } }),
            copy() {},
            toast(value) { toasts.push(value); },
            showSheet(sheet) {
                const pending = Promise.withResolvers();
                prompts.push({ sheet, choose: pending.resolve });
                return pending.promise;
            }
        },
        async fetch(url, init) {
            const route = new URL(url);
            assert.equal(route.origin, "https://api.midnightcord.fr");
            assert.equal(init.method, "GET");
            assert.equal(init.headers.Authorization, authorization);
            assert.equal(activeAccount, owner);
            requests.push(route.pathname);
            const response = route.pathname === manifestPath ? {
                schema: 1, entries: [remote, ...(includeQuickCss ? [{ ...remote, key: "quickCss" }] : [])]
            } : { ...payload, entry: remote };
            assert.ok([manifestPath, itemPath].includes(route.pathname));
            if (route.pathname === itemPath) await waitForSettings?.();
            return { status: 200, ok: true, text: () => JSON.stringify(response) };
        },
        sleep() { return new Promise(() => {}); },
        onAccountSwitch(listener) { switchListener = listener; },
        onUnload(listener) { unload = listener; }
    }, definitions, settings, nativeCloud);
    return {
        requests, nativeCalls, prompts, toasts, settings, gifTeamsAccess: module.gifTeamsCloudAccess, libraryLoading: libraryLoading.promise,
        methods: () => [usedCachedIdentity, loadCount],
        start(data = Buffer.from(cloudKey)) {
            return commands.get(startCommand).execute("", { currentUserId: activeAccount, options: { fichier: { data } } });
        },
        switchTo(id) { activeAccount = id; switchListener(id); },
        stop: module.buttons.find(button => button.label === "Arrêter la synchro Cloud directe").onPress,
        unload
    };
}

test("a protected profile resumes only for its owner and explicit stop forgets only its key", async () => {
    const storage = memory();
    const first = fixture(storage);
    await pause();
    assert.deepEqual(first.methods(), [0, 0]);
    const pairing = first.start();
    assert.equal(first.prompts.length, 1);
    first.prompts[0].choose(0);
    await pause();
    assert.deepEqual(first.prompts[1].sheet.options, ["Pour cette session", "Reprendre sur ce PC", "Annuler"]);
    assert.deepEqual(first.requests, []);
    assert.deepEqual(first.nativeCalls, []);
    assert.equal(storage.records.size, 0);
    first.prompts[1].choose(1);
    await pairing;
    await pause();
    assert.deepEqual(first.nativeCalls, ["midnightcord_cloud_protect"]);
    assert.equal(first.settings.unitConverterUnits, "metric");
    assert.deepEqual(storage.get(profileKey(owner)), { mode: "receive", protectedKey: blob });
    assert.doesNotMatch(JSON.stringify([...storage.records]), /mcc1-|mc1\./);
    first.unload();
    assert.ok(storage.get(profileKey(owner)));

    const second = fixture(storage, other);
    await pause();
    assert.deepEqual(second.requests, []);
    assert.deepEqual(second.nativeCalls, []);
    assert.deepEqual(second.methods(), [1, 0]);
    second.switchTo(owner);
    await pause();
    assert.equal(second.prompts.length, 0);
    assert.deepEqual(second.nativeCalls, ["midnightcord_cloud_unprotect"]);
    assert.deepEqual(second.requests, [manifestPath, itemPath]);
    assert.equal(second.settings.unitConverterUnits, "metric");
    storage.set(profileKey(other), { mode: "receive", protectedKey: "ab" });
    second.stop();
    assert.equal(storage.get(profileKey(owner)), undefined);
    assert.deepEqual(storage.get(profileKey(other)), { mode: "receive", protectedKey: "ab" });
    assert.ok([...first.toasts, ...second.toasts].every(value => !value.includes(cloudKey) && !value.includes(authorization)));
    second.unload();
});

test("resumes a remembered Cloud profile using the exact foreground account without a selected channel", async t => {
    for (const [label, cachedAccount] of [["stale cache", other], ["no cache API", null]]) await t.test(label, async t => {
        const profile = { mode: "receive", protectedKey: blob };
        const storage = memory([[profileKey(owner), profile]]);
        const f = fixture(storage, owner, undefined, { strictForeground: true, cachedAccount });
        t.after(f.unload);
        await pause();
        assert.deepEqual(f.methods(), [0, 1]);
        assert.deepEqual(f.nativeCalls, ["midnightcord_cloud_unprotect"]);
        assert.deepEqual(f.requests, [manifestPath, itemPath]);
        assert.equal(f.settings.unitConverterUnits, "metric");
        assert.ok(f.gifTeamsAccess.get(owner));
        assert.equal(f.gifTeamsAccess.get(other), undefined);
        assert.deepEqual(storage.get(profileKey(owner)), profile);
        assert.equal(f.prompts.length, 0);
    });
});

test("a missing strict foreground account never resumes the cached account's Cloud profile", async t => {
    const profile = { mode: "receive", protectedKey: blob };
    const f = fixture(memory([[profileKey(owner), profile]]), null, undefined, {
        strictForeground: true, cachedAccount: owner
    });
    t.after(f.unload);
    await pause();
    assert.deepEqual(f.methods(), [0, 0]);
    assert.deepEqual(f.nativeCalls, []);
    assert.deepEqual(f.requests, []);
    f.switchTo(owner);
    await pause();
    assert.deepEqual(f.methods(), [0, 1]);
    assert.deepEqual(f.requests, [manifestPath, itemPath]);
    assert.equal(f.settings.unitConverterUnits, "metric");
});

for (const mode of ["css", "writeCss", "pushCss"]) {
    test(`a saved ${mode} profile resumes its settings direction and Teams access without QuickCSS support`, async t => {
        const crypto = createSunbirdCloudCrypto(cloudKey);
        t.after(crypto.close);
        const binding = { accountId: owner, mode, protectedKey: blob };
        const before = { mode, protectedKey: blob };
        const expectedRemote = { ...entry, version: 2, etag: '"2-' + checksum + '"' };
        let settingsCodec;
        if (mode !== "css") {
            settingsCodec = createUploadCheckpoint(crypto, binding);
            const older = '"1-' + "A".repeat(43) + '"';
            const cssCodec = createUploadCheckpoint(crypto, { ...binding, item: "quickCss" });
            const previousCss = cssCodec.fingerprint("quickCss", ".local-initial{}");
            const previous = settingsCodec.fingerprint("unitConverterUnits", "imperial");
            // Exercise the same compact receipt that a full desktop suite can write, then
            // resume under the original protected mode even though QuickCSS is absent.
            const fields = mode === "writeCss" ? Object.fromEntries([...portableSettingFields, ...textRuleFields, tagField].map(({ key }) => [
                key, { local: settingsCodec.fingerprint(key, true), remote: settingsCodec.fingerprint(key, null), conflict: true }
            ])) : {};
            fields.unitConverterUnits = { local: previous, remote: previous };
            before.checkpoints = {
                settings: settingsCodec.encode({ etag: older, fields }),
                quickCss: cssCodec.encode({ etag: older, fields: { quickCss: { local: previousCss, remote: previousCss } } })
            };
            assert.equal(JSON.parse(before.checkpoints.settings).version, mode === "writeCss" ? 3 : 1);
        }

        const storage = memory([[profileKey(owner), before]]);
        const f = fixture(storage, owner, undefined, {
            signedMode: mode, remote: expectedRemote, includeQuickCss: true,
            themes: mode === "pushCss" ? undefined : { supported: () => true, quickCss: () => assert.fail("requires a QuickCSS setter") }
        });
        t.after(f.unload);
        await pause();
        assert.deepEqual(f.prompts, []);
        assert.deepEqual(f.nativeCalls, ["midnightcord_cloud_unprotect"]);
        assert.deepEqual(f.requests, [manifestPath, itemPath]);
        assert.equal(f.settings.unitConverterUnits, mode === "pushCss" ? "imperial" : "metric");
        const teams = f.gifTeamsAccess.get(owner);
        assert.equal(teams?.persistent, true);
        assert.equal(teams.authorization(), crypto.getGifTeamsAuthorization(owner));
        assert.equal(teams.signConsent("read"), crypto.signGifTeamsConsent(owner, "read"));
        assert.equal(f.gifTeamsAccess.get(other), undefined);
        assert.match(f.toasts.at(-1), /La synchronisation du QuickCSS nécessite/);

        const saved = storage.get(profileKey(owner));
        assert.equal(saved.mode, mode);
        assert.equal(saved.protectedKey, blob);
        if (settingsCodec) {
            assert.equal(saved.checkpoints.quickCss, before.checkpoints.quickCss);
            assert.equal(settingsCodec.decode(saved.checkpoints.settings)?.etag, expectedRemote.etag);
        } else {
            assert.deepEqual(saved, before);
        }
    });
}

test("switching accounts while the native library is loading prevents key access and Cloud requests", async () => {
    const storage = memory([[profileKey(owner), { mode: "receive", protectedKey: blob }]]);
    const gate = Promise.withResolvers();
    const f = fixture(storage, owner, gate);
    await f.libraryLoading;
    f.switchTo(other);
    gate.resolve();
    await pause();
    assert.deepEqual(f.nativeCalls, []);
    assert.deepEqual(f.requests, []);
    assert.equal(f.settings.unitConverterUnits, "imperial");
    assert.ok(storage.get(profileKey(owner)));
    f.unload();
});

test("a locally edited profile mode does not turn a remembered read into a write session", async () => {
    const storage = memory([[profileKey(owner), { mode: "write", protectedKey: blob }]]);
    const f = fixture(storage);
    await pause();
    assert.deepEqual(f.nativeCalls, ["midnightcord_cloud_unprotect"]);
    assert.deepEqual(f.requests, []);
    assert.equal(f.settings.unitConverterUnits, "imperial");
    assert.match(f.toasts.at(-1), /n’a pas pu reprendre/);
    f.unload();
});

function nativeRecovery(t, waitForNonceSource = async () => {}, sharedStorage, identity = {}) {
    const crypto = createSunbirdCloudCrypto(cloudKey);
    const mode = "write";
    const codec = createUploadCheckpoint(crypto, { accountId: owner, mode, protectedKey: blob });
    const stored = { mode, protectedKey: blob, checkpoints: { settings: codec.encode({ etag: entry.etag, fields: {} }) } };
    const storage = sharedStorage ?? memory([[profileKey(owner), stored]]);
    const prompts = [], toasts = [], accesses = [], requests = [];
    let activeAccount = owner;
    let canUnlock = false;
    const remembered = createSunbirdRememberedCloud({ ...storage, set(...args) { storage.set(...args); } }, {
        protect: () => assert.fail("Retrying Cloud must not replace the protected record"),
        async unprotect(accountId, currentMode, protectedKey) {
            accesses.push({ accountId, currentMode, protectedKey });
            if (!canUnlock) throw new Error("Unlock unavailable");
            await identity.beforeUnlock?.();
            return cloudKey;
        }
    }, identity.cached ?? (async () => ({ id: activeAccount })));
    const direct = registerSunbirdCloudDirect({
        remembered, themes: identity.themes, prepareSettingsDownload: identity.prepareSettingsDownload,
        prepareInitialSettings: identity.prepareInitialSettings,
        prepareWasmRestore: identity.prepareWasmRestore, pinDmsReceiveEnabled: identity.pinDmsReceiveEnabled,
        createKey: () => assert.fail("Retrying Cloud must not generate a key"),
        async prepareNonceSource() {
            await waitForNonceSource();
            return identity.nonceSource ?? (() => assert.fail("No nonce is needed for an unchanged backup"));
        },
        commands: { register() {} },
        async fetch(url, init) {
            const route = new URL(url);
            requests.push({ path: route.pathname, method: init.method, authorization: init.headers.Authorization });
            const response = { status: 200, ok: true, text: () => JSON.stringify(route.pathname === manifestPath ? { schema: 1, entries: [entry] } : payload) };
            return identity.respond?.(route.pathname, response, init) ?? response;
        },
        sleep: identity.sleep ?? (() => new Promise(() => {})),
        ui: {
            currentPlace: identity.currentPlace ?? (() => ({ currentUserId: activeAccount })),
            chooseLocalFile: () => assert.fail("Retrying Cloud must not select a replacement key"),
            showSheet(sheet) {
                const pending = Promise.withResolvers();
                prompts.push({ sheet, choose: pending.resolve });
                return pending.promise;
            },
            toast: value => toasts.push(value),
            copy: identity.copy ?? (() => assert.fail("Retrying Cloud must not expose the recovery key"))
        }
    }, id => id === activeAccount, identity.canBegin ?? (() => true), identity.capture ?? (() => ({})),
    identity.reconcileSettings ?? (() => undefined), identity.recordSettingsUpload, identity.recordSettingsDownload);
    t.after(() => { direct.stop(); crypto.close(); });
    return {
        direct, crypto, stored, storage, prompts, toasts, accesses, requests,
        allowUnlock: () => { canUnlock = true; },
        setAccount: id => { activeAccount = id; }
    };
}

test("startup ignores paused and invalid associations without treating them as a first install", () => {
    const profile = { mode: "write", protectedKey: blob };
    const storage = memory([[profileKey(owner), { ...profile, paused: true }], [profileKey(other), {}]]);
    const manager = createSunbirdRememberedCloud(storage, {}, async () => null);
    assert.equal(manager.anyConfigured(), true);
    assert.equal(manager.anyConfigured({ activeOnly: true }), false);
    storage.set(profileKey(owner), profile);
    assert.equal(manager.anyConfigured({ activeOnly: true }), true);
});

function controlledRecovery(t) {
    const timers = [];
    const f = nativeRecovery(t, undefined, undefined, {
        sleep(ms) { return new Promise(resolve => timers.push({ ms, resolve })); }
    });
    f.allowUnlock();
    return {
        ...f, timers,
        async advance(ms) {
            const timer = timers.shift();
            assert.equal(timer?.ms, ms);
            timer.resolve();
            await pause();
        }
    };
}

test("the first foreground account can appear after the startup window without a switch event", async t => {
    const f = controlledRecovery(t);
    f.setAccount(undefined);
    const startup = f.direct.resumeOnStartup();
    await pause();
    for (const delay of [1_000, 3_000, 10_000, 20_000, 30_000, 60_000]) await f.advance(delay);
    assert.deepEqual(f.accesses, []);
    assert.deepEqual(f.requests, []);
    f.setAccount(owner);
    await f.advance(60_000);
    await startup;
    assert.deepEqual(f.accesses, [{ accountId: owner, currentMode: "write", protectedKey: blob }]);
    assert.deepEqual(f.requests.map(({ path }) => path), [manifestPath, itemPath]);
    assert.equal(f.direct.gifTeamsCloudAccess.get(owner)?.persistent, true);
    assert.deepEqual(f.prompts, []);
    assert.deepEqual(f.timers.map(timer => timer.ms), [60_000]);
});

test("a slow startup check cannot outlive an unload, a pause or the next account switch", async t => {
    for (const change of ["unload", "pause", "switch"]) await t.test(change, async t => {
        const f = controlledRecovery(t);
        f.setAccount(undefined);
        const startup = f.direct.resumeOnStartup();
        await pause();
        for (const delay of [1_000, 3_000, 10_000, 20_000, 30_000]) await f.advance(delay);
        if (change === "pause") f.storage.set(profileKey(owner), { ...f.stored, paused: true });
        else f.direct.stop();
        if (change === "switch") {
            f.setAccount(other);
            await f.direct.resumeOnStartup(other);
        }
        if (change !== "pause") f.setAccount(owner);
        await f.advance(60_000);
        await startup;
        assert.deepEqual(f.accesses, []);
        assert.deepEqual(f.requests, []);
        assert.deepEqual(f.timers, []);
    });
});

test("a missing foreground account closes the old Cloud session and restores only its owner", async t => {
    for (const trigger of ["poll", "status"]) await t.test(trigger, async t => {
        const f = controlledRecovery(t);
        const events = [];
        t.after(f.direct.gifTeamsCloudAccess.onSession(id => events.push(["open", id])));
        t.after(f.direct.gifTeamsCloudAccess.onSessionEnd(id => events.push(["close", id])));
        await f.direct.resumeOnStartup();
        await pause();
        const original = f.direct.gifTeamsCloudAccess.get(owner);
        f.setAccount(undefined);
        if (trigger === "status") assert.equal(f.direct.isActive(), false);
        await f.advance(60_000);
        assert.equal(original.authorization(), null);
        assert.deepEqual(events, [["open", owner], ["close", owner]]);
        f.storage.set(profileKey(other), { mode: "receive", protectedKey: "ff" });
        f.setAccount(other);
        await f.advance(1_000);
        assert.equal(f.accesses.length, 1);
        assert.equal(f.requests.length, 2);
        f.setAccount(owner);
        await f.advance(3_000);
        assert.deepEqual(events, [["open", owner], ["close", owner], ["open", owner]]);
        assert.deepEqual(f.requests.map(({ path }) => path), [manifestPath, itemPath, manifestPath, itemPath]);
        assert.equal(original.authorization(), null);
        assert.equal(f.direct.gifTeamsCloudAccess.get(owner)?.persistent, true);
        assert.deepEqual(f.timers.map(timer => timer.ms), [60_000]);
    });
});

test("recovery after a foreground interruption respects stop, pause, unlink and profile replacement", async t => {
    for (const change of ["stop", "pause", "unlink", "replace"]) await t.test(change, async t => {
        const f = controlledRecovery(t);
        await f.direct.resumeOnStartup();
        await pause();
        f.setAccount(undefined);
        await f.advance(60_000);
        if (change === "stop") f.direct.stop();
        if (change === "pause") f.storage.set(profileKey(owner), { ...f.stored, paused: true });
        if (change === "unlink") f.storage.delete(profileKey(owner));
        if (change === "replace") f.storage.set(profileKey(owner), { ...f.stored, protectedKey: "ff" });
        f.setAccount(owner);
        await f.advance(1_000);
        assert.equal(f.direct.isActive(), false);
        assert.equal(f.accesses.length, 1);
        assert.equal(f.requests.length, 2);
        assert.deepEqual(f.timers, []);
    });
});

test("a saved Cloud profile waits for both native account views after the switch callback", async t => {
    let cached = other;
    let foreground = other;
    const delays = [];
    const f = nativeRecovery(t, undefined, undefined, {
        cached: async () => ({ id: cached }),
        currentPlace: () => ({ currentUserId: foreground }),
        sleep(delay) {
            if (delay >= 60_000) return new Promise(() => {});
            delays.push(delay);
            assert.deepEqual(f.accesses, []);
            assert.deepEqual(f.requests, []);
            if (delays.length === 1) cached = owner;
            else if (delays.length === 2) foreground = owner;
            return Promise.resolve();
        }
    });
    f.allowUnlock();

    await f.direct.resumeOnStartup(owner);
    await pause();
    assert.deepEqual(delays, [1_000, 3_000]);
    assert.deepEqual(f.accesses, [{ accountId: owner, currentMode: "write", protectedKey: blob }]);
    assert.deepEqual(f.requests, [manifestPath, itemPath].map(path => ({ path, method: "GET", authorization })));
    assert.deepEqual(f.storage.get(profileKey(owner)), f.stored);
    assert.ok(f.direct.gifTeamsCloudAccess.get(owner)?.persistent);
});

test("Cloud startup retries when native readiness drops after the first matching account", async t => {
    for (const phase of ["foreground", "cache before unlock", "cache after unlock", "busy controller"]) {
        await t.test(phase, async t => {
            let foreground = owner;
            let lookups = 0;
            let preparations = 0;
            let ready = phase !== "busy controller";
            const delays = [], resumed = [];
            const f = nativeRecovery(t, async () => {
                if (++preparations === 1 && phase === "foreground") foreground = undefined;
            }, undefined, {
                async cached() {
                    lookups++;
                    if (lookups === 2 && phase === "cache before unlock") throw new Error("Cache warming");
                    if (lookups === 3 && phase === "cache after unlock") return { id: other };
                    return { id: owner };
                },
                currentPlace: () => ({ currentUserId: foreground }),
                canBegin: () => ready,
                sleep(delay) {
                    if (delay >= 60_000) return new Promise(() => {});
                    delays.push(delay);
                    assert.deepEqual(f.requests, []);
                    assert.deepEqual(resumed, []);
                    assert.equal(f.accesses.length, phase === "cache after unlock" ? 1 : 0);
                    foreground = owner;
                    ready = true;
                    return Promise.resolve();
                }
            });
            f.allowUnlock();
            t.after(f.direct.gifTeamsCloudAccess.onSession(id => resumed.push(id)));
            await f.direct.resumeOnStartup(owner);
            await pause();

            assert.deepEqual(delays, [1_000]);
            assert.deepEqual(resumed, [owner]);
            assert.equal(f.accesses.length, phase === "cache after unlock" ? 2 : 1);
            assert.ok(f.accesses.every(access => access.accountId === owner && access.protectedKey === blob));
            assert.deepEqual(f.requests, [manifestPath, itemPath].map(path => ({ path, method: "GET", authorization })));
            assert.deepEqual(f.storage.get(profileKey(owner)), f.stored);
            assert.deepEqual(f.toasts, []);
        });
    }
});

test("an open native Settings dialog defers startup recovery until the user dismisses it", async t => {
    const timerStarted = Promise.withResolvers();
    const timer = Promise.withResolvers();
    const f = nativeRecovery(t, undefined, undefined, {
        sleep(delay) {
            if (delay >= 60_000) return new Promise(() => {});
            timerStarted.resolve(delay);
            return timer.promise;
        }
    });
    f.allowUnlock();
    const setup = f.direct.openNativeSettings();
    const startup = f.direct.resumeOnStartup();
    assert.equal(await timerStarted.promise, 1_000);
    assert.deepEqual(f.accesses, []);
    assert.deepEqual(f.requests, []);
    assert.equal(f.prompts.length, 1);

    f.prompts[0].choose(f.prompts[0].sheet.options.indexOf("Fermer"));
    await setup;
    timer.resolve();
    await startup;
    await pause();
    assert.equal(f.accesses.length, 1);
    assert.deepEqual(f.requests, [manifestPath, itemPath].map(path => ({ path, method: "GET", authorization })));
    assert.deepEqual(f.storage.get(profileKey(owner)), f.stored);
});

test("startup recovery stops when the observed protected binding is replaced, paused, or revoked", async t => {
    for (const change of ["replaced", "paused", "stopped"]) {
        await t.test(change, async t => {
            let lookups = 0;
            const delays = [];
            const f = nativeRecovery(t, undefined, undefined, {
                async cached() { return { id: ++lookups === 2 ? other : owner }; },
                sleep(delay) {
                    delays.push(delay);
                    if (change === "replaced") f.storage.set(profileKey(owner), { ...f.stored, protectedKey: "ff" });
                    if (change === "paused") f.storage.set(profileKey(owner), { ...f.stored, paused: true });
                    if (change === "stopped") f.direct.stop();
                    return Promise.resolve();
                }
            });
            f.allowUnlock();
            await f.direct.resumeOnStartup();
            assert.deepEqual(delays, [1_000]);
            assert.deepEqual(f.accesses, []);
            assert.deepEqual(f.requests, []);
            assert.deepEqual(f.toasts, []);
            assert.equal(f.direct.gifTeamsCloudAccess.get(owner), undefined);
        });
    }
});

test("startup readiness retries stay pinned to the first observed account", async t => {
    let cached = owner;
    let foreground = owner;
    let preparations = 0;
    const delays = [];
    const f = nativeRecovery(t, async () => {
        if (++preparations === 1) foreground = undefined;
    }, undefined, {
        cached: async () => ({ id: cached }),
        currentPlace: () => ({ currentUserId: foreground }),
        sleep(delay) {
            if (delay >= 60_000) return new Promise(() => {});
            delays.push(delay);
            assert.deepEqual(f.accesses, []);
            assert.deepEqual(f.requests, []);
            cached = foreground = delays.length === 1 ? other : owner;
            f.setAccount(foreground);
            return Promise.resolve();
        }
    });
    const otherProfile = { mode: "receive", protectedKey: "ff" };
    f.storage.set(profileKey(other), otherProfile);
    f.allowUnlock();

    await f.direct.resumeOnStartup();
    await pause();
    assert.deepEqual(delays, [1_000, 3_000]);
    assert.deepEqual(f.accesses, [{ accountId: owner, currentMode: "write", protectedKey: blob }]);
    assert.deepEqual(f.storage.get(profileKey(other)), otherProfile);
    assert.equal(f.direct.gifTeamsCloudAccess.get(other), undefined);
});

test("native Cloud settings can retry an unlock without replacing the identity or its settings receipt", async t => {
    const f = nativeRecovery(t);
    await f.direct.resumeOnStartup();
    assert.equal(f.direct.isActive(), false);
    assert.equal(f.accesses.length, 1);
    assert.match(f.toasts.at(-1), /n’a pas pu reprendre/);
    assert.deepEqual(f.requests, []);

    const setup = f.direct.openNativeSettings();
    const { sheet, choose } = f.prompts.at(-1);
    assert.deepEqual(sheet.options, ["Reprendre la synchronisation", "Associer une autre clé", recoveryKeyAction, unlinkAction, identityAction, historyAction, downloadAction, uploadAction, "Fermer"]);
    await f.direct.openNativeSettings();
    assert.equal(f.prompts.length, 1);
    assert.equal(f.accesses.length, 1);
    const signedTeams = [];
    const unsubscribe = f.direct.gifTeamsCloudAccess.onSession(id => signedTeams.push(id));
    t.after(unsubscribe);

    f.allowUnlock();
    choose(0);
    await setup;
    await pause();
    assert.equal(f.direct.isActive(), true);
    assert.deepEqual(f.accesses, Array(2).fill({ accountId: owner, currentMode: "write", protectedKey: blob }));
    assert.deepEqual(f.storage.get(profileKey(owner)), f.stored);
    assert.deepEqual(f.requests, [manifestPath, itemPath].map(path => ({ path, method: "GET", authorization })));
    assert.deepEqual(signedTeams, [owner]);
    const access = f.direct.gifTeamsCloudAccess.get(owner);
    assert.equal(access?.persistent, true);
    assert.equal(access.authorization(), f.crypto.getGifTeamsAuthorization(owner));
    assert.equal(access.signConsent("read"), f.crypto.signGifTeamsConsent(owner, "read"));
    const importReceipt = { teamId: "T".repeat(22), viewerId: "V".repeat(24), scope: "read" };
    assert.equal(access.signGifImport(importReceipt), f.crypto.signGifTeamsImport(owner, importReceipt));
    assert.equal(f.direct.gifTeamsCloudAccess.get(other), undefined);
    assert.doesNotMatch(JSON.stringify([f.prompts, f.toasts]), /mcc1-|Bearer /);
    f.direct.stop();
    assert.equal(access.signGifImport(importReceipt), null);
});

test("a stale recovery action cannot use a different account or a replaced protected record", async t => {
    for (const change of ["account", "reopened", "replaced", "pending"]) {
        const preparing = Promise.withResolvers();
        const f = nativeRecovery(t, () => preparing.promise);
        const setup = f.direct.openNativeSettings();
        const replacement = { ...f.stored, protectedKey: "ab" };
        if (change === "account" || change === "reopened") f.setAccount(other);
        if (change === "reopened") {
            f.direct.stop();
            f.setAccount(owner);
        }
        if (change === "replaced") f.storage.set(profileKey(owner), replacement);
        f.allowUnlock();
        f.prompts.at(-1).choose(0);
        if (change === "pending") {
            await pause();
            assert.equal(f.direct.isActive(), true);
            f.storage.set(profileKey(owner), replacement);
        }
        preparing.resolve();
        await setup;
        assert.deepEqual(f.accesses, [], change);
        assert.deepEqual(f.requests, [], change);
        assert.equal(f.direct.isActive(), false);
        assert.equal(f.direct.gifTeamsCloudAccess.get(owner), undefined);
        assert.deepEqual(f.storage.get(profileKey(owner)), ["replaced", "pending"].includes(change) ? replacement : f.stored);
    }
});

test("the native Cloud panel copies the saved recovery key only after consent for an active or paused profile", async t => {
    for (const paused of [false, true]) {
        const copied = [];
        const f = nativeRecovery(t, undefined, undefined, { copy: key => copied.push(key) });
        f.allowUnlock();
        const profile = paused ? { ...f.stored, paused: true } : f.stored;
        f.storage.set(profileKey(owner), profile);
        await f.direct.resumeOnStartup();
        await pause();
        const priorAccesses = f.accesses.length;
        const priorRequests = f.requests.slice();
        assert.equal(f.direct.isActive(), !paused);

        for (const choice of [1, 0]) {
            const open = f.direct.openNativeSettings();
            const menu = f.prompts.at(-1);
            assert.ok(menu.sheet.options.includes(recoveryKeyAction));
            menu.choose(menu.sheet.options.indexOf(recoveryKeyAction));
            await pause();
            const confirmation = f.prompts.at(-1);
            assert.equal(confirmation.sheet.title, recoveryKeyAction);
            assert.deepEqual(confirmation.sheet.options, ["Copier la clé", "Annuler"]);
            assert.equal(f.accesses.length, priorAccesses);
            await f.direct.openNativeSettings();
            assert.equal(f.prompts.at(-1), confirmation, "the existing prompt owns this action");
            confirmation.choose(choice);
            await open;
            assert.equal(f.accesses.length, priorAccesses + (choice === 0 ? 1 : 0));
            assert.deepEqual(copied, choice === 0 ? [cloudKey] : []);
            assert.equal(f.direct.isActive(), !paused);
            assert.deepEqual(f.storage.get(profileKey(owner)), profile);
            assert.deepEqual(f.requests, priorRequests);
        }
        assert.doesNotMatch(JSON.stringify([f.prompts, f.toasts]), /mcc1-|Bearer /);
    }
});

test("native Cloud settings show the Classic identity without restarting or exposing the key", async t => {
    const fingerprint = await cloudCrypto.getCloudFingerprint(cloudKey);
    for (const paused of [true, false]) {
        const f = nativeRecovery(t);
        f.allowUnlock();
        const profile = paused ? { ...f.stored, paused: true } : f.stored;
        f.storage.set(profileKey(owner), profile);
        await f.direct.resumeOnStartup();
        await pause();
        const accesses = f.accesses.length;
        const requests = f.requests.slice();
        const open = f.direct.openNativeSettings();
        const menu = f.prompts.at(-1);
        if (paused) {
            assert.ok(menu.sheet.options.includes(identityAction));
            assert.equal(f.accesses.length, accesses);
            menu.choose(menu.sheet.options.indexOf(identityAction));
            await pause();
            const identity = f.prompts.at(-1);
            assert.equal(identity.sheet.title, "Identité Cloud");
            assert.ok(identity.sheet.text.includes(fingerprint));
            assert.deepEqual(identity.sheet.options, ["Fermer"]);
            assert.equal(f.accesses.length, accesses + 1);
            identity.choose(0);
        } else {
            assert.ok(menu.sheet.text.includes(fingerprint));
            assert.equal(f.accesses.length, accesses);
            menu.choose(menu.sheet.options.length - 1);
        }
        await open;
        assert.doesNotMatch(JSON.stringify(f.prompts), /mcc1-|mc1\./);
        assert.equal(f.direct.isActive(), !paused);
        assert.deepEqual(f.storage.get(profileKey(owner)), profile);
        assert.deepEqual(f.requests, requests);
    }
});

test("an obsolete protected link cannot show its Cloud identity after an asynchronous unlock", async t => {
    const fingerprint = await cloudCrypto.getCloudFingerprint(cloudKey);
    for (const change of ["foreground", "cached account", "profile", "closed"]) {
        const started = Promise.withResolvers();
        const unlocked = Promise.withResolvers();
        let cached = owner;
        const f = nativeRecovery(t, undefined, undefined, {
            cached: async () => ({ id: cached }),
            beforeUnlock() { started.resolve(); return unlocked.promise; }
        });
        f.allowUnlock();
        const open = f.direct.openNativeSettings();
        const menu = f.prompts.at(-1);
        menu.choose(menu.sheet.options.indexOf(identityAction));
        await started.promise;
        if (change === "foreground") f.setAccount(other);
        if (change === "cached account") cached = other;
        if (change === "profile") f.storage.set(profileKey(owner), { ...f.stored, protectedKey: "ab" });
        if (change === "closed") f.direct.stop();
        unlocked.resolve();
        await open;
        assert.equal(f.prompts.length, 1, change);
        assert.ok(!JSON.stringify(f.prompts).includes(fingerprint), change);
        assert.deepEqual(f.requests, [], change);
        assert.equal(f.direct.isActive(), false, change);
    }
});

test("native Cloud settings can read settings and QuickCSS history without resuming sync", async t => {
    for (const [mode, key, keyName] of [
        ["receive", "settings", "Réglages"], ["push", "settings", "Réglages"], ["cssOnly", "quickCss", "QuickCSS"]
    ]) {
        const latest = { ...entry, key, version: 2, etag: '"2-' + checksum + '"', updatedAt: "2026-12-12T00:00:00.000Z" };
        const historyPath = "/v1/cloud/history/" + key;
        const f = nativeRecovery(t, undefined, undefined, {
            respond(path) {
                assert.ok(path === manifestPath || path === historyPath);
                const body = path === manifestPath ? { schema: 1, entries: [latest] } : { key, entries: [{ ...entry, key }] };
                return { status: 200, ok: true, text: () => JSON.stringify(body) };
            }
        });
        const profile = { ...f.stored, mode, paused: true };
        f.storage.set(profileKey(owner), profile);
        f.allowUnlock();

        const open = f.direct.openNativeSettings();
        const menu = f.prompts.at(-1);
        menu.choose(menu.sheet.options.indexOf(historyAction));
        await pause();
        const picker = f.prompts.at(-1);
        assert.deepEqual(picker.sheet.options, mode === "cssOnly" ? ["QuickCSS", "Annuler"] : ["Réglages", "QuickCSS", "Annuler"]);
        assert.deepEqual(f.accesses, []);
        picker.choose(picker.sheet.options.indexOf(keyName));
        await pause();
        const history = f.prompts.at(-1);
        assert.equal(history.sheet.title, "Historique Cloud · " + keyName);
        assert.match(history.sheet.text, /Version actuelle · v2 · 2026-12-12 00:00 UTC\n\nv1 · 2026-12-11 00:00 UTC/);
        assert.deepEqual(history.sheet.options, ["Fermer"]);
        history.choose(0);
        await open;

        assert.equal(f.direct.isActive(), false);
        assert.deepEqual(f.storage.get(profileKey(owner)), profile);
        assert.deepEqual(f.requests, [manifestPath, historyPath].map(path => ({ path, method: "GET", authorization })));
    }
});

function historyResponse(body, status = 200) {
    return { status, ok: status === 200, text: () => JSON.stringify(body) };
}

async function openRememberedRestore(f, label) {
    const finished = f.direct.openNativeSettings();
    const menu = f.prompts.at(-1);
    menu.choose(menu.sheet.options.indexOf(historyAction));
    await pause();
    const scope = f.prompts.at(-1);
    scope.choose(scope.sheet.options.indexOf(label));
    await pause();
    const revisions = f.prompts.at(-1);
    assert.ok(revisions.sheet.options[0].startsWith("v1 ·"));
    revisions.choose(0);
    await pause();
    const confirmation = f.prompts.at(-1);
    assert.deepEqual(confirmation.sheet.options, ["Restaurer", "Annuler"]);
    assert.match(confirmation.sheet.text, /synchronisation automatique reste arrêtée/);
    return { finished, confirmation };
}

test("a confirmed settings restore authenticates the historical payload while automatic sync is stopped", async t => {
    for (const decision of ["cancel", "confirmed", "stalled", "conflict", "replaced"]) {
        const latest = { ...entry, version: 2, etag: '"2-' + checksum + '"' };
        const restored = { ...entry, version: 3, etag: '"3-' + checksum + '"' };
        let reconciliations = 0;
        const f = nativeRecovery(t, () => assert.fail("History reuses the authenticated revision without creating a nonce"), undefined, {
            respond(path, _response, init) {
                if (path === manifestPath) return historyResponse({ schema: 1, entries: [latest] });
                if (path === "/v1/cloud/history/settings") return historyResponse({ key: "settings", entries: [entry] });
                if (path === "/v1/cloud/history/settings/1") return historyResponse(payload);
                assert.equal(path, itemPath);
                assert.equal(init.method, "PUT");
                assert.equal(init.headers["If-Match"], latest.etag);
                assert.equal(init.headers["X-Midnightcord-Checksum"], entry.checksum);
                assert.deepEqual(JSON.parse(init.body), { data: payload.data });
                return historyResponse(restored, decision === "conflict" ? 412 : 200);
            },
            capture(uploadOnly, accountId) {
                assert.equal(uploadOnly, false);
                assert.equal(accountId, owner);
                return { units: "imperial" };
            },
            reconcileSettings(preferences, baseline, canWrite, apply, _checkpoint, _queueWasm, _unsupported, historical) {
                assert.deepEqual({ ...preferences.UnitConverter }, { myUnits: "metric" });
                assert.deepEqual(baseline, { units: "imperial" });
                assert.equal(canWrite, false);
                assert.equal(apply, true);
                assert.equal(historical, true);
                reconciliations++;
            }
        });
        const inactive = decision === "stalled" ? f.stored : { ...f.stored, paused: true };
        f.storage.set(profileKey(owner), inactive);
        f.allowUnlock();

        const { finished, confirmation } = await openRememberedRestore(f, "Réglages");
        assert.deepEqual(f.requests.map(({ method }) => method), ["GET", "GET"]);
        const replacement = { ...inactive, protectedKey: "ab" };
        if (decision === "replaced") f.storage.set(profileKey(owner), replacement);
        confirmation.choose(decision === "cancel" ? 1 : 0);
        await finished;
        assert.equal(f.direct.isActive(), false);
        assert.equal(f.direct.gifTeamsCloudAccess.get(owner), undefined);
        assert.ok(f.requests.every(request => request.authorization === authorization));
        if (decision === "confirmed" || decision === "stalled") {
            assert.equal(reconciliations, 1);
            assert.deepEqual(f.requests.map(({ method }) => method), ["GET", "GET", "GET", "PUT"]);
            const profile = f.storage.get(profileKey(owner));
            const codec = createUploadCheckpoint(f.crypto, { accountId: owner, mode: profile.mode, protectedKey: blob, item: "settings" });
            assert.equal(codec.decode(profile.checkpoints.settings)?.etag, restored.etag);
            assert.equal(profile.paused, inactive.paused);
            assert.match(f.toasts.at(-1), /Version Cloud restaurée · v3/);
        } else {
            assert.equal(reconciliations, 0);
            assert.deepEqual(f.storage.get(profileKey(owner)), decision === "replaced" ? replacement : inactive);
            if (decision === "conflict") assert.match(f.toasts.at(-1), /sauvegarde a changé sur un autre appareil/);
            else assert.deepEqual(f.requests.map(({ method }) => method), ["GET", "GET"]);
        }
    }
});

test("a paused QuickCSS-only restore writes only QuickCSS and preserves an edit made during the request", async t => {
    const encrypted = await cloudCrypto.encryptCloudPayload(cloudKey, ".historique{}");
    const cssChecksum = await cloudCrypto.checksumBytes(encrypted);
    const historical = { ...entry, key: "quickCss", size: encrypted.length, checksum: cssChecksum, etag: '"1-' + cssChecksum + '"' };
    const latest = { ...historical, version: 2, etag: '"2-' + cssChecksum + '"' };
    const restored = { ...historical, version: 3, etag: '"3-' + cssChecksum + '"' };
    for (const localEdited of [false, true]) {
        let local = ".locale{}";
        const f = nativeRecovery(t, () => assert.fail("History needs no nonce"), undefined, {
            themes: {
                supported: () => true,
                quickCss: () => local,
                setQuickCss(css, expected) {
                    if (expected !== local) return false;
                    local = css;
                    return true;
                }
            },
            respond(path, _response, init) {
                if (path === manifestPath) return historyResponse({ schema: 1, entries: [entry, latest] });
                if (path === "/v1/cloud/history/quickCss") return historyResponse({ key: "quickCss", entries: [historical] });
                if (path === "/v1/cloud/history/quickCss/1") {
                    return historyResponse({ entry: historical, data: Buffer.from(encrypted).toString("base64url") });
                }
                assert.equal(path, "/v1/cloud/data/quickCss");
                assert.equal(init.method, "PUT");
                assert.equal(init.headers["If-Match"], latest.etag);
                if (localEdited) local = ".edit{}";
                return historyResponse(restored);
            },
            capture: () => assert.fail("QuickCSS-only restore cannot read settings"),
            reconcileSettings: () => assert.fail("QuickCSS-only restore cannot apply settings")
        });
        const paused = { mode: "writeCssOnly", protectedKey: blob, paused: true };
        f.storage.set(profileKey(owner), paused);
        f.allowUnlock();
        const { finished, confirmation } = await openRememberedRestore(f, "QuickCSS");
        confirmation.choose(0);
        await finished;

        assert.equal(f.direct.isActive(), false);
        assert.deepEqual(f.requests.map(({ path }) => path), [
            manifestPath, "/v1/cloud/history/quickCss", "/v1/cloud/history/quickCss/1", "/v1/cloud/data/quickCss"
        ]);
        assert.equal(local, localEdited ? ".edit{}" : ".historique{}");
        const profile = f.storage.get(profileKey(owner));
        const codec = createUploadCheckpoint(f.crypto, { accountId: owner, mode: profile.mode, protectedKey: blob, item: "quickCss" });
        const checkpoint = codec.decode(profile.checkpoints.quickCss);
        assert.equal(checkpoint?.etag, restored.etag);
        assert.equal(checkpoint?.fields.quickCss.conflict === true, localEdited);
        assert.equal(profile.paused, true);
        if (localEdited) assert.match(f.toasts.at(-1), /QuickCSS modifié pendant la restauration est conservé/);
    }
});

test("native Cloud history discards a pending manifest after the cached Discord account changes", async t => {
    const started = Promise.withResolvers();
    const respond = Promise.withResolvers();
    let cached = owner;
    const f = nativeRecovery(t, undefined, undefined, {
        cached: async () => ({ id: cached }),
        respond(path, response) {
            assert.equal(path, manifestPath);
            started.resolve();
            return respond.promise.then(() => response);
        }
    });
    const profile = { ...f.stored, paused: true };
    f.storage.set(profileKey(owner), profile);
    f.allowUnlock();
    const open = f.direct.openNativeSettings();
    const menu = f.prompts.at(-1);
    menu.choose(menu.sheet.options.indexOf(historyAction));
    await pause();
    f.prompts.at(-1).choose(0);
    await started.promise;
    cached = other;
    respond.resolve();
    await open;
    assert.equal(f.prompts.length, 2);
    assert.deepEqual(f.requests, [{ path: manifestPath, method: "GET", authorization }]);
    assert.equal(f.direct.isActive(), false);
    assert.deepEqual(f.storage.get(profileKey(owner)), profile);
});

test("a delayed recovery-key unlock cannot disclose a key after account, storage, or session changes", async t => {
    for (const change of ["account", "cached account", "replacement", "closed"]) {
        const started = Promise.withResolvers();
        const unlock = Promise.withResolvers();
        const copied = [];
        let cached = owner;
        const f = nativeRecovery(t, undefined, undefined, {
            copy: key => copied.push(key), cached: async () => ({ id: cached }),
            beforeUnlock() { started.resolve(); return unlock.promise; }
        });
        f.allowUnlock();
        const opened = f.direct.openNativeSettings();
        const menu = f.prompts.at(-1);
        menu.choose(menu.sheet.options.indexOf(recoveryKeyAction));
        await pause();
        f.prompts.at(-1).choose(0);
        await started.promise;
        if (change === "account") f.setAccount(other);
        if (change === "cached account") cached = other;
        if (change === "replacement") f.storage.set(profileKey(owner), { ...f.stored, protectedKey: "ab" });
        if (change === "closed") f.direct.stop();
        unlock.resolve();
        await opened;
        assert.deepEqual(copied, [], change);
        assert.deepEqual(f.requests, [], change);
        assert.doesNotMatch(JSON.stringify([f.prompts, f.toasts]), /mcc1-|Bearer /);
    }
});

test("native Cloud settings report an interrupted automatic check and retry immediately in the existing mode", async t => {
    let remote = "offline";
    const delays = [];
    const f = nativeRecovery(t, undefined, undefined, {
        sleep(ms) {
            delays.push(ms);
            return new Promise(() => {});
        },
        respond(path, response) {
            if (remote === "offline") throw new Error("Offline fixture");
            if (remote === "empty" && path === manifestPath) {
                return { ...response, text: () => JSON.stringify({ schema: 1, entries: [] }) };
            }
            return response;
        }
    });
    f.allowUnlock();
    await f.direct.resumeOnStartup();
    await pause();

    const interrupted = f.direct.openNativeSettings();
    const menu = f.prompts.at(-1);
    assert.match(menu.sheet.text, /Envoi et réception automatiques · réglages/);
    assert.match(menu.sheet.text, /Dernière vérification incomplète/);
    assert.doesNotMatch(menu.sheet.text, /Dernière vérification réussie/);
    assert.deepEqual(delays, [120_000]);
    assert.deepEqual(f.requests.map(({ path }) => path), [manifestPath]);
    remote = "available";
    menu.choose(menu.sheet.options.indexOf("Synchroniser maintenant"));
    await interrupted;

    assert.equal(f.toasts.at(-1), "Vérification Cloud terminée.");
    assert.deepEqual(f.requests.map(({ path }) => path), [manifestPath, manifestPath, itemPath]);
    assert.ok(f.requests.every(request => request.method === "GET" && request.authorization === authorization));
    assert.deepEqual(f.storage.get(profileKey(owner)), f.stored);
    const successful = f.direct.openNativeSettings();
    const success = f.prompts.at(-1);
    assert.match(success.sheet.text, /Dernière vérification réussie · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);
    assert.doesNotMatch(success.sheet.text, /incomplète|Aucune sauvegarde/);

    remote = "empty";
    success.choose(success.sheet.options.indexOf("Synchroniser maintenant"));
    await successful;
    assert.match(f.toasts.at(-1), /Aucune sauvegarde disponible/);
    const noBackup = f.direct.openNativeSettings();
    assert.match(f.prompts.at(-1).sheet.text, /Aucune sauvegarde disponible/);
    f.prompts.at(-1).choose(-1);
    await noBackup;
    assert.deepEqual(f.requests.map(({ path }) => path), [manifestPath, manifestPath, itemPath, manifestPath]);
    assert.doesNotMatch(JSON.stringify([f.prompts, f.toasts]), /mcc1-|Bearer /);
});

test("a resumed receive discards in-flight settings when its protected association changes", async t => {
    const profile = { mode: "receive", protectedKey: blob };
    for (const [change, next] of [
        ["pause", { ...profile, paused: true }], ["unlink", undefined], ["replacement", { ...profile, protectedKey: "ff" }]
    ]) await t.test(change, async t => {
        const storage = memory([[profileKey(owner), profile]]);
        const pending = Promise.withResolvers();
        const f = fixture(storage, owner, undefined, { strictForeground: true, waitForSettings: () => pending.promise });
        t.after(f.unload);
        await pause();
        assert.deepEqual(f.requests, [manifestPath, itemPath]);
        assert.equal(f.settings.unitConverterUnits, "imperial");
        if (next) storage.set(profileKey(owner), next);
        else storage.delete(profileKey(owner));
        pending.resolve();
        await pause();
        assert.equal(f.settings.unitConverterUnits, "imperial");
        assert.deepEqual(storage.get(profileKey(owner)), next);
        assert.equal(f.gifTeamsAccess.get(owner), undefined);
        assert.deepEqual(f.requests, [manifestPath, itemPath]);
    });
});

test("the combined receive mode discards QuickCSS if the profile is paused during download", async t => {
    const profile = { mode: "css", protectedKey: blob };
    const storage = memory([[profileKey(owner), profile]]);
    const cssPath = "/v1/cloud/data/quickCss";
    const bytes = await cloudCrypto.encryptCloudPayload(cloudKey, "body { color: red; }");
    const checksum = await cloudCrypto.checksumBytes(bytes);
    const css = { ...entry, key: "quickCss", size: bytes.length, checksum, etag: '"1-' + checksum + '"' };
    const writes = [];
    const pending = Promise.withResolvers();
    const f = nativeRecovery(t, undefined, storage, {
        themes: {
            supported: () => true,
            quickCss: () => "body { color: blue; }",
            setQuickCss(value) { writes.push(value); return true; }
        },
        async respond(path, response) {
            if (path === cssPath) await pending.promise;
            const body = path === manifestPath ? { schema: 1, entries: [css] } : { entry: css, data: Buffer.from(bytes).toString("base64url") };
            return { ...response, text: () => JSON.stringify(body) };
        }
    });
    f.allowUnlock();
    await f.direct.resumeOnStartup();
    await pause();
    assert.deepEqual(f.requests.map(({ path }) => path), [manifestPath, cssPath]);
    storage.set(profileKey(owner), { ...profile, paused: true });
    pending.resolve();
    await pause();
    assert.deepEqual(writes, []);
    assert.equal(f.direct.isActive(), false);
    assert.deepEqual(storage.get(profileKey(owner)), { ...profile, paused: true });
});

test("a paused bidirectional profile stops before the next automatic manifest request", async t => {
    const wake = Promise.withResolvers();
    const delays = [];
    const f = nativeRecovery(t, undefined, undefined, {
        sleep(ms) {
            delays.push(ms);
            return delays.length === 1 ? wake.promise : new Promise(() => {});
        }
    });
    f.allowUnlock();
    await f.direct.resumeOnStartup();
    await pause();
    assert.deepEqual(delays, [60_000]);
    const paused = { ...f.stored, paused: true };
    f.storage.set(profileKey(owner), paused);
    wake.resolve();
    await pause();
    assert.deepEqual(f.requests.map(({ path }) => path), [manifestPath, itemPath]);
    assert.deepEqual(delays, [60_000]);
    assert.equal(f.direct.isActive(), false);
    assert.deepEqual(f.storage.get(profileKey(owner)), paused);
});

test("an immediate native Cloud check reuses the active poll and reports only for the same foreground account", async t => {
    for (const change of ["same account", "switch during request", "switch before selection", "replacement profile"]) {
        await t.test(change, async t => {
            const pending = Promise.withResolvers();
            const f = nativeRecovery(t, undefined, undefined, {
                async respond(path, response) {
                    if (path === manifestPath) await pending.promise;
                    return response;
                }
            });
            f.allowUnlock();
            await f.direct.resumeOnStartup();
            await pause();
            const opening = f.direct.openNativeSettings();
            const menu = f.prompts.at(-1);
            assert.match(menu.sheet.text, /Vérification Cloud en cours/);

            if (change === "switch before selection") f.setAccount(other);
            const replacement = { ...f.stored, protectedKey: "ff" };
            if (change === "replacement profile") f.storage.set(profileKey(owner), replacement);
            menu.choose(menu.sheet.options.indexOf("Synchroniser maintenant"));
            await pause();
            assert.deepEqual(f.requests.map(({ path }) => path), [manifestPath]);
            if (change === "switch during request") f.setAccount(other);
            pending.resolve();
            await opening;
            await pause();

            if (change === "same account") assert.equal(f.toasts.at(-1), "Vérification Cloud terminée.");
            else assert.doesNotMatch(f.toasts.join("\n"), /Vérification Cloud terminée/);
            assert.deepEqual(f.requests.map(({ path }) => path),
                change === "same account" ? [manifestPath, itemPath] : [manifestPath]);
            if (change === "replacement profile") assert.equal(f.direct.isActive(), false);
            assert.deepEqual(f.storage.get(profileKey(owner)), change === "replacement profile" ? replacement : f.stored);
            assert.equal(f.storage.get(profileKey(other)), undefined);
        });
    }
});

test("native pause preserves one linked account and its signed Teams choices across restart", async t => {
    const f = nativeRecovery(t);
    f.allowUnlock();
    await f.direct.resumeOnStartup();
    await pause();
    const events = [];
    t.after(f.direct.gifTeamsCloudAccess.onSession(id => events.push(["open", id])));
    t.after(f.direct.gifTeamsCloudAccess.onSessionEnd(id => events.push(["close", id])));
    t.after(f.direct.gifTeamsCloudAccess.onPublicationRevoked(id => events.push(["revoke", id])));
    const access = f.direct.gifTeamsCloudAccess.get(owner);
    const purpose = { teamId: "T".repeat(22), viewerId: "V".repeat(24), scope: "read" };
    const proof = access.signGifImport(purpose);
    assert.ok(proof);
    const first = f.direct.openNativeSettings();
    const option = "Mettre la synchronisation en pause";
    const select = f.prompts.at(-1);
    assert.equal(select.sheet.title, "Cloud Midnightcord");
    assert.ok(select.sheet.options.includes(option));
    select.choose(select.sheet.options.indexOf(option));
    await pause();
    assert.deepEqual(f.prompts.at(-1).sheet.options, ["Mettre en pause", "Annuler"]);
    f.prompts.at(-1).choose(0);
    await first;

    const paused = { ...f.stored, paused: true };
    assert.equal(f.direct.isActive(), false);
    assert.equal(f.direct.gifTeamsCloudAccess.get(owner), undefined);
    assert.equal(access.authorization(), null);
    assert.deepEqual(events, [["open", owner], ["close", owner]]);
    assert.deepEqual(f.storage.get(profileKey(owner)), paused);
    assert.deepEqual(f.requests, [manifestPath, itemPath].map(path => ({ path, method: "GET", authorization })));

    const restarted = nativeRecovery(t, undefined, f.storage);
    await restarted.direct.resumeOnStartup();
    await restarted.direct.resume(owner);
    assert.equal(restarted.direct.isActive(), false);
    assert.deepEqual(restarted.accesses, []);
    assert.deepEqual(restarted.requests, []);
    const failed = restarted.direct.openNativeSettings();
    const { sheet, choose } = restarted.prompts.at(-1);
    assert.deepEqual(sheet.options, ["Reprendre la synchronisation", "Associer une autre clé", recoveryKeyAction, unlinkAction, identityAction, historyAction, downloadAction, uploadAction, "Fermer"]);
    assert.match(sheet.text, /en pause/);
    choose(0);
    await failed;
    assert.equal(restarted.direct.isActive(), false);
    assert.deepEqual(restarted.storage.get(profileKey(owner)), paused);
    assert.deepEqual(restarted.requests, []);

    restarted.allowUnlock();
    const resume = restarted.direct.openNativeSettings();
    restarted.prompts.at(-1).choose(0);
    await resume;
    await pause();
    assert.equal(restarted.direct.isActive(), true);
    assert.deepEqual(restarted.storage.get(profileKey(owner)), f.stored);
    assert.equal(restarted.direct.gifTeamsCloudAccess.get(owner).signGifImport(purpose), proof);
    assert.deepEqual(restarted.requests, [manifestPath, itemPath].map(path => ({ path, method: "GET", authorization })));
    assert.doesNotMatch(JSON.stringify([f.prompts, f.toasts, restarted.prompts, restarted.toasts]), /mcc1-|Bearer /);
});

test("cancelled or stale pause confirmations do not change another account or a replacement profile", async t => {
    for (const change of ["cancel", "account", "replacement", "failed write"]) {
        const f = nativeRecovery(t);
        f.allowUnlock();
        await f.direct.resumeOnStartup();
        await pause();
        const open = f.direct.openNativeSettings();
        const action = f.prompts.at(-1);
        action.choose(action.sheet.options.indexOf("Mettre la synchronisation en pause"));
        await pause();
        const replacement = { ...f.stored, protectedKey: "ab" };
        if (change === "account") f.setAccount(other);
        if (change === "replacement") f.storage.set(profileKey(owner), replacement);
        if (change === "failed write") f.storage.set = () => {};
        f.prompts.at(-1).choose(change === "cancel" ? 1 : 0);
        await open;
        assert.deepEqual(f.storage.get(profileKey(owner)), change === "replacement" ? replacement : f.stored);
        assert.equal(f.storage.get(profileKey(other)), undefined);
        assert.equal(f.direct.isActive(), change !== "account");
        if (change === "failed write") assert.match(f.toasts.at(-1), /pause n’a pas pu être enregistrée/);
    }
});

test("a paused device can be unlinked without opening its key or deleting another profile", async t => {
    const f = nativeRecovery(t);
    const paused = { ...f.stored, paused: true };
    f.storage.set(profileKey(owner), paused);
    const sibling = { mode: "receive", protectedKey: "ab" };
    f.storage.set(profileKey(other), sibling);
    const revoked = [];
    t.after(f.direct.gifTeamsCloudAccess.onPublicationRevoked(id => revoked.push(id)));
    for (const choice of [1, 0]) {
        const open = f.direct.openNativeSettings();
        const menu = f.prompts.at(-1);
        menu.choose(menu.sheet.options.indexOf(unlinkAction));
        await pause();
        assert.equal(f.prompts.at(-1).sheet.title, unlinkAction);
        f.prompts.at(-1).choose(choice);
        await open;
        assert.deepEqual(f.storage.get(profileKey(other)), sibling);
        assert.deepEqual(f.storage.get(profileKey(owner)), choice === 1 ? paused : undefined);
        assert.deepEqual(revoked, choice === 1 ? [] : [owner]);
        assert.deepEqual(f.requests, []);
        assert.deepEqual(f.accesses, []);
    }
});

test("native settings confirm unlink for active devices and after an unavailable startup", async t => {
    for (const active of [true, false]) {
        const f = nativeRecovery(t);
        const sibling = { mode: "receive", protectedKey: "ab" };
        f.storage.set(profileKey(other), sibling);
        if (active) f.allowUnlock();
        await f.direct.resumeOnStartup();
        await pause();
        assert.equal(f.direct.isActive(), active);
        const access = f.direct.gifTeamsCloudAccess.get(owner);
        const revoked = [], closed = [];
        t.after(f.direct.gifTeamsCloudAccess.onPublicationRevoked(id => revoked.push(id)));
        t.after(f.direct.gifTeamsCloudAccess.onSessionEnd(id => closed.push(id)));
        const priorRequests = f.requests.slice();
        const priorAccesses = f.accesses.slice();

        for (const confirm of [false, true]) {
            const opened = f.direct.openNativeSettings();
            const menu = f.prompts.at(-1);
            assert.ok(menu.sheet.options.includes(unlinkAction));
            assert.ok(!menu.sheet.options.includes("Arrêter la synchro Cloud directe"));
            menu.choose(menu.sheet.options.indexOf(unlinkAction));
            await pause();
            const dialog = f.prompts.at(-1);
            assert.deepEqual(dialog.sheet.options, [unlinkAction, "Annuler"]);
            assert.deepEqual(f.storage.get(profileKey(owner)), f.stored);
            await f.direct.openNativeSettings();
            assert.equal(f.prompts.at(-1), dialog);
            dialog.choose(confirm ? 0 : 1);
            await opened;
            assert.equal(f.direct.isActive(), !confirm && active);
            assert.deepEqual(f.storage.get(profileKey(owner)), confirm ? undefined : f.stored);
            assert.deepEqual(f.storage.get(profileKey(other)), sibling);
            assert.deepEqual(f.requests, priorRequests);
            assert.deepEqual(f.accesses, priorAccesses);
            assert.deepEqual(revoked, confirm ? [owner] : []);
            assert.deepEqual(closed, confirm && active ? [owner] : []);
            if (confirm && access) assert.equal(access.authorization(), null);
        }
    }
});

test("unlink never removes a replaced profile or a different foreground or cached account", async t => {
    for (const changed of ["replaced", "paused", "cache", "foreground"]) {
        let cached = owner;
        const lookup = Promise.withResolvers();
        const reading = Promise.withResolvers();
        let holdLookup = false;
        const f = nativeRecovery(t, undefined, undefined, {
            async cached() {
                if (holdLookup) {
                    reading.resolve();
                    await lookup.promise;
                }
                return { id: cached };
            }
        });
        const opened = f.direct.openNativeSettings();
        const menu = f.prompts.at(-1);
        menu.choose(menu.sheet.options.indexOf(unlinkAction));
        await pause();
        holdLookup = true;
        f.prompts.at(-1).choose(0);
        await reading.promise;
        let profile = f.stored;
        if (changed === "replaced") profile = { ...f.stored, protectedKey: "ab" };
        if (changed === "paused") profile = { ...f.stored, paused: true };
        if (changed === "cache") cached = other;
        if (changed === "foreground") f.setAccount(other);
        f.storage.set(profileKey(owner), profile);
        lookup.resolve();
        await opened;
        assert.deepEqual(f.storage.get(profileKey(owner)), profile, changed);
        assert.deepEqual(f.requests, [], changed);
        assert.deepEqual(f.accesses, [], changed);
    }
});

test("invalid or stale protected records are ignored without persisting plaintext", async () => {
    const storage = memory([[profileKey(owner), { mode: "receive", protectedKey: cloudKey }]]);
    const manager = createSunbirdRememberedCloud(storage, {
        async protect() { return blob; },
        async unprotect() { assert.fail("No malformed data reaches the credential provider."); }
    }, async () => ({ id: owner }));
    assert.equal(manager.read(owner), undefined);
    assert.equal(manager.read(owner + "\n"), undefined);
    assert.equal(await manager.remember(owner, "receive", cloudKey, () => false), false);
    assert.deepEqual(storage.get(profileKey(owner)), { mode: "receive", protectedKey: cloudKey });
    await assert.rejects(manager.remember(owner, "receive", "invalid", () => true));
});

test("all six persistent modes retain their exact DPAPI consent binding", async () => {
    const modes = ["receive", "css", "write", "writeCss", "push", "pushCss"];
    const legacy = new Map(modes.slice(0, 4).map((mode, index) => [mode, (index + 1).toString(16).padStart(2, "0")]));
    const protectedModes = new Map(legacy);
    const storage = memory();
    const nativeCalls = [];
    const nativeCloud = createSunbirdNativeCloud({
        async load() { return 7; },
        call(id, name, argument) {
            assert.equal(id, 7);
            const [accountId, mode, value] = argument.split(":");
            nativeCalls.push({ name, mode });
            if (accountId !== owner) return undefined;
            if (name === "midnightcord_cloud_protect" && value === cloudKey) {
                const protectedKey = protectedModes.get(mode) ?? (protectedModes.size + 1).toString(16).padStart(2, "0");
                protectedModes.set(mode, protectedKey);
                return protectedKey;
            }
            if (name === "midnightcord_cloud_unprotect" && value === protectedModes.get(mode)) return cloudKey;
        }
    }, library);
    const manager = createSunbirdRememberedCloud(storage, nativeCloud, async () => ({ id: owner }));

    for (const [mode, protectedKey] of legacy) {
        const previous = { mode, protectedKey };
        storage.set(profileKey(owner), previous);
        assert.deepEqual(manager.read(owner), previous);
        assert.equal(await manager.unlock(owner, previous, () => true), cloudKey);
    }
    for (const mode of modes.slice(4)) {
        const saved = await manager.remember(owner, mode, cloudKey, () => true);
        const profile = manager.read(owner);
        assert.deepEqual(saved, profile);
        assert.deepEqual(profile, { mode, protectedKey: protectedModes.get(mode) });
        assert.equal(await manager.unlock(owner, profile, () => true), cloudKey);
        for (const swapped of modes.filter(other => other !== mode)) {
            await assert.rejects(manager.unlock(owner, { ...profile, mode: swapped }, () => true), /déverrouiller/);
        }
        await assert.rejects(manager.unlock(other, profile, () => true), /déverrouiller/);
    }

    assert.ok(nativeCalls.some(call => call.name === "midnightcord_cloud_protect" && call.mode === "push"));
    assert.ok(nativeCalls.some(call => call.name === "midnightcord_cloud_protect" && call.mode === "pushCss"));
    assert.doesNotMatch(JSON.stringify([...storage.records]), /mcc1-|mc1\./);
});

test("an older DLL cannot persist or unlock a new mode by falling back to an old one", async () => {
    const before = { mode: "write", protectedKey: blob };
    const storage = memory([[profileKey(owner), before]]);
    const calls = [];
    const nativeCloud = createSunbirdNativeCloud({
        async load() { return 7; },
        call(id, name, argument) {
            assert.equal(id, 7);
            const mode = argument.split(":")[1];
            calls.push([name, mode]);
            if (mode === "write") return name === "midnightcord_cloud_protect" ? blob : cloudKey;
        }
    }, library);
    const manager = createSunbirdRememberedCloud(storage, nativeCloud, async () => ({ id: owner }));

    for (const mode of ["push", "pushCss"]) {
        await assert.rejects(manager.remember(owner, mode, cloudKey, () => true), /protéger/);
        assert.deepEqual(manager.read(owner), before);
        await assert.rejects(manager.unlock(owner, { ...before, mode }, () => true), /déverrouiller/);
    }
    assert.deepEqual(calls, [
        ["midnightcord_cloud_protect", "push"], ["midnightcord_cloud_unprotect", "push"],
        ["midnightcord_cloud_protect", "pushCss"], ["midnightcord_cloud_unprotect", "pushCss"]
    ]);
});

test("manual and misspelled modes are rejected before reaching the native provider", async () => {
    let calls = 0;
    const nativeCloud = createSunbirdNativeCloud({
        async load() { calls++; return 7; },
        call() { calls++; }
    }, library);
    const storage = memory();
    const manager = createSunbirdRememberedCloud(storage, nativeCloud, async () => ({ id: owner }));

    for (const mode of ["manual", "pushcss", "Push", "pushCss\n", "", null]) {
        const invalid = { mode, protectedKey: blob };
        storage.set(profileKey(owner), invalid);
        assert.equal(manager.read(owner), undefined);
        await assert.rejects(manager.remember(owner, mode, cloudKey, () => true), /invalide/);
        await assert.rejects(manager.unlock(owner, invalid, () => true), /invalide/);
        await assert.rejects(nativeCloud.protect(owner, mode, cloudKey, () => true), /invalide/);
        await assert.rejects(nativeCloud.unprotect(owner, mode, blob, () => true), /invalide/);
    }
    assert.equal(calls, 0);
});

test("a stale local account cannot publish a protected profile or obtain its key", async () => {
    let loads = 0;
    let active = false;
    const nativeCloud = createSunbirdNativeCloud({
        async load() { loads++; return 7; },
        call(_id, name) {
            active = false;
            return name === "midnightcord_cloud_protect" ? blob : cloudKey;
        }
    }, library);
    const storage = memory();
    const manager = createSunbirdRememberedCloud(storage, nativeCloud, async () => ({ id: owner }));
    const current = () => active;
    const profile = { mode: "push", protectedKey: blob };
    assert.equal(await manager.remember(owner, "push", cloudKey, current), false);
    await assert.rejects(manager.unlock(owner, profile, current), /annulée/);
    assert.equal(loads, 0);

    active = true;
    await assert.rejects(manager.remember(owner, "push", cloudKey, current), /annulée/);
    assert.equal(storage.records.size, 0);
    active = true;
    await assert.rejects(manager.unlock(owner, profile, current), /annulée/);
    assert.equal(loads, 1);
});

function startRememberedDownload(f) {
    const finished = f.direct.openNativeSettings();
    const menu = f.prompts.at(-1);
    assert.ok(menu.sheet.options.includes(downloadAction));
    menu.choose(menu.sheet.options.indexOf(downloadAction));
    return finished;
}

test("receives evaluated settings while paused or stalled without starting sync or writing to Cloud", async t => {
    for (const paused of [true, false]) {
        let local = "imperial";
        const baseline = { units: "imperial" };
        const unrelated = { mode: "receive", protectedKey: "ab" };
        const f = nativeRecovery(t, () => assert.fail("Manual reception needs no encryption nonce"), undefined, {
            capture(uploadOnly, accountId) {
                assert.equal(uploadOnly, false);
                assert.equal(accountId, owner);
                return baseline;
            },
            prepareSettingsDownload(preferences, accountId) {
                assert.equal(accountId, owner);
                assert.deepEqual({ ...preferences.UnitConverter }, { myUnits: "metric" });
                return {
                    preview: "Système d’unités · impérial → métrique",
                    isUnchanged: () => local === "imperial",
                    apply() {
                        local = "metric";
                        return { applied: true, needsRestart: false, settings: [{ key: "unitConverterUnits", value: local }] };
                    }
                };
            },
            recordSettingsDownload(changes, initial, progress) {
                assert.equal(initial, baseline);
                assert.deepEqual(changes, [{ key: "unitConverterUnits", value: "metric" }]);
                progress.record("unitConverterUnits", local);
            }
        });
        const profile = { ...f.stored, ...(paused && { paused: true }),
            checkpoints: { baseTheme: "mcp1.fixture-theme" } };
        f.storage.set(profileKey(owner), profile);
        f.storage.set(profileKey(other), unrelated);
        f.allowUnlock();
        const finished = startRememberedDownload(f);
        await pause();
        const preview = f.prompts.at(-1);
        assert.equal(preview.sheet.title, "Réglages Cloud · v1");
        assert.deepEqual(preview.sheet.options, ["Appliquer sur cet appareil", "Annuler"]);
        assert.equal(local, "imperial");
        preview.choose(0);
        await finished;
        assert.equal(local, "metric");
        assert.deepEqual(f.requests, [manifestPath, itemPath, manifestPath].map(path => ({ path, method: "GET", authorization })));
        assert.equal(f.direct.isActive(), false);
        assert.equal(f.direct.gifTeamsCloudAccess.get(owner), undefined);
        assert.equal(f.direct.isSetupOpen(), false);

        const saved = f.storage.get(profileKey(owner));
        assert.deepEqual(f.storage.get(profileKey(other)), unrelated);
        assert.equal(saved.paused, profile.paused);
        assert.equal(saved.protectedKey, blob);
        assert.equal(saved.checkpoints.baseTheme, "mcp1.fixture-theme");
        const codec = createUploadCheckpoint(f.crypto, { accountId: owner, mode: "write", protectedKey: blob, item: "settings" });
        assert.equal(codec.decode(saved.checkpoints.settings)?.etag, entry.etag);
        assert.ok(codec.decode(saved.checkpoints.settings)?.fields.unitConverterUnits);
        assert.match(f.toasts.at(-1), /Réglages reçus/);
    }
});

test("cancelled or stale remembered downloads preserve the local and recorded settings", async t => {
    for (const decision of ["cancel", "remote", "local", "account", "profile"]) {
        const profile = { mode: "receive", protectedKey: blob, paused: true };
        let latest = entry;
        let cached = owner;
        let unchanged = true;
        const f = nativeRecovery(t, undefined, undefined, {
            cached: async () => ({ id: cached }),
            respond(path, response) {
                return path === manifestPath ? historyResponse({ schema: 1, entries: [latest] }) : response;
            },
            prepareSettingsDownload: () => ({
                preview: "Réglages",
                isUnchanged: () => unchanged,
                apply: () => assert.fail(decision)
            }),
            recordSettingsDownload: () => assert.fail("A failed review cannot update the checkpoint")
        });
        f.storage.set(profileKey(owner), profile);
        f.allowUnlock();
        const finished = startRememberedDownload(f);
        await pause();
        const preview = f.prompts.at(-1);
        assert.equal(preview.sheet.title, "Réglages Cloud · v1");
        if (decision === "remote") latest = { ...entry, version: 2, etag: '"2-' + checksum + '"' };
        if (decision === "account") cached = other;
        if (decision === "local") unchanged = false;
        const replacement = { ...profile, protectedKey: "ab" };
        if (decision === "profile") f.storage.set(profileKey(owner), replacement);
        preview.choose(decision === "cancel" ? 1 : 0);
        await finished;

        assert.deepEqual(f.storage.get(profileKey(owner)), decision === "profile" ? replacement : profile);
        assert.equal(f.direct.isActive(), false);
        assert.ok(f.requests.every(request => request.method === "GET"));
        assert.equal(f.requests.length, decision === "remote" || decision === "local" ? 3 : 2);
        if (decision === "remote") assert.match(f.toasts.at(-1), /sauvegarde Cloud a changé/);
        if (decision === "local") assert.match(f.toasts.at(-1), /valeurs locales ont changé/);
    }
});

test("paused QuickCSS reception preserves the profile scope and records the reviewed revision", async t => {
    const cssPath = "/v1/cloud/data/quickCss";
    const css = ".distant{}";
    const encrypted = await cloudCrypto.encryptCloudPayload(cloudKey, css);
    const cssChecksum = await cloudCrypto.checksumBytes(encrypted);
    const cssEntry = { ...entry, key: "quickCss", size: encrypted.length, checksum: cssChecksum, etag: '"1-' + cssChecksum + '"' };
    for (const mode of ["cssOnly", "writeCssOnly"]) {
        let local = ".locale{}";
        const f = nativeRecovery(t, () => assert.fail("Manual reception needs no encryption nonce"), undefined, {
            themes: {
                supported: () => true,
                quickCss: () => local,
                setQuickCss(value, expected) {
                    if (expected !== local) return false;
                    local = value;
                    return true;
                }
            },
            respond(path, _response, init) {
                assert.equal(init.method, "GET");
                if (path === manifestPath) return historyResponse({ schema: 1, entries: [entry, cssEntry] });
                assert.equal(path, cssPath);
                return historyResponse({ entry: cssEntry, data: Buffer.from(encrypted).toString("base64url") });
            },
            capture: () => assert.fail("QuickCSS-only association cannot capture local settings"),
            prepareSettingsDownload: () => assert.fail("QuickCSS-only association cannot read remote settings")
        });
        f.storage.set(profileKey(owner), { mode, protectedKey: blob, paused: true });
        f.allowUnlock();
        const finished = startRememberedDownload(f);
        await pause();
        const preview = f.prompts.at(-1);
        assert.equal(preview.sheet.title, "QuickCSS Cloud · v1");
        assert.equal(local, ".locale{}");
        preview.choose(0);
        await finished;

        assert.equal(local, css);
        assert.deepEqual(f.requests, [manifestPath, cssPath, manifestPath].map(path => ({ path, method: "GET", authorization })));
        const profile = f.storage.get(profileKey(owner));
        assert.equal(profile.paused, true);
        assert.equal(profile.mode, mode);
        const codec = createUploadCheckpoint(f.crypto, { accountId: owner, mode, protectedKey: blob, item: "quickCss" });
        assert.equal(codec.decode(profile.checkpoints.quickCss)?.etag, cssEntry.etag);
        assert.equal(f.direct.isActive(), false);
    }
});

test("an upload-only remembered association offers no one-time download", async t => {
    for (const mode of ["push", "pushCss", "pushCssOnly"]) {
        const f = nativeRecovery(t);
        const profile = { mode, protectedKey: blob, paused: true };
        f.storage.set(profileKey(owner), profile);
        f.allowUnlock();
        const finished = f.direct.openNativeSettings();
        const menu = f.prompts.at(-1);
        assert.equal(menu.sheet.options.includes(downloadAction), false);
        menu.choose(menu.sheet.options.indexOf("Fermer"));
        await finished;
        assert.deepEqual(f.accesses, []);
        assert.deepEqual(f.requests, []);
        assert.deepEqual(f.storage.get(profileKey(owner)), profile);
    }
});

function startRememberedUpload(f, action = uploadAction) {
    const finished = f.direct.openNativeSettings();
    const menu = f.prompts.at(-1);
    assert.ok(menu.sheet.options.includes(action));
    menu.choose(menu.sheet.options.indexOf(action));
    return finished;
}

test("one-time settings uploads preserve the existing Cloud backup and association without starting sync", async t => {
    const preferences = { UnitConverter: { myUnits: "imperial" } };
    const original = {
        settings: { plugins: { UnitConverter: { myUnits: "metric" }, ClassicOnly: { enabled: true } }, enabledThemes: ["other.theme.css"] }
    };
    const encrypted = await cloudCrypto.encryptCloudPayload(cloudKey, JSON.stringify(original));
    const originalChecksum = await cloudCrypto.checksumBytes(encrypted);
    const existing = { ...entry, size: encrypted.length, checksum: originalChecksum, etag: '"1-' + originalChecksum + '"' };
    for (const mode of ["write", "push"]) {
        let revision;
        const f = nativeRecovery(t, undefined, undefined, {
            nonceSource: () => randomBytes(12),
            themes: { quickCss: () => assert.fail("A settings-only mode cannot read QuickCSS") },
            capture(uploadOnly, accountId) {
                assert.equal(uploadOnly, mode === "push");
                assert.equal(accountId, owner);
                return {};
            },
            prepareInitialSettings(accountId) {
                assert.equal(accountId, owner);
                return { all: { preferences, preview: "Système d’unités · impérial", isUnchanged: () => true } };
            },
            prepareSettingsDownload: () => assert.fail("An upload does not stage a settings download"),
            reconcileSettings: () => assert.fail("An upload is not an automatic sync"),
            recordSettingsUpload(sent, progress, initial) {
                assert.deepEqual(sent, preferences);
                assert.equal(initial, undefined);
                progress.record("unitConverterUnits", sent.UnitConverter.myUnits);
            },
            async respond(path, _response, init) {
                if (path === manifestPath) return historyResponse({ schema: 1, entries: [existing] });
                assert.equal(path, itemPath);
                if (init.method === "GET") return historyResponse({ entry: existing, data: Buffer.from(encrypted).toString("base64url") });
                assert.equal(init.method, "PUT");
                assert.equal(init.headers["If-Match"], existing.etag);
                const ciphertext = Buffer.from(JSON.parse(init.body).data, "base64url");
                const updated = JSON.parse(await cloudCrypto.decryptCloudPayload(cloudKey, ciphertext));
                const sentChecksum = await cloudCrypto.checksumBytes(ciphertext);
                assert.equal(init.headers["X-Midnightcord-Checksum"], sentChecksum);
                assert.deepEqual(updated, {
                    settings: { plugins: { UnitConverter: { myUnits: "imperial" }, ClassicOnly: { enabled: true } }, enabledThemes: ["other.theme.css"] }
                });
                revision = '"2-' + sentChecksum + '"';
                return historyResponse({ ...existing, version: 2, size: ciphertext.length, checksum: sentChecksum, etag: revision });
            }
        });
        const profile = { mode, protectedKey: blob, ...(mode === "write" && { paused: true }),
            ...(mode === "write" && { checkpoints: { baseTheme: "mcp1.fixture-theme" } }) };
        f.storage.set(profileKey(owner), profile);
        f.allowUnlock();

        const finished = startRememberedUpload(f);
        await pause();
        const review = f.prompts.at(-1);
        assert.match(review.sheet.text, /Système d’unités · impérial/);
        assert.deepEqual(review.sheet.options, ["Confirmer l’envoi", "Annuler"]);
        assert.deepEqual(f.requests, [{ path: manifestPath, method: "GET", authorization }]);
        review.choose(0);
        await finished;

        assert.deepEqual(f.requests, [[manifestPath, "GET"], [itemPath, "GET"], [itemPath, "PUT"]]
            .map(([path, method]) => ({ path, method, authorization })));
        assert.equal(f.direct.isActive(), false);
        assert.equal(f.direct.gifTeamsCloudAccess.get(owner), undefined);
        const saved = f.storage.get(profileKey(owner));
        assert.equal(saved.paused, profile.paused);
        assert.equal(saved.protectedKey, blob);
        assert.equal(saved.checkpoints.baseTheme, profile.checkpoints?.baseTheme);
        const codec = createUploadCheckpoint(f.crypto, { accountId: owner, mode, protectedKey: blob, item: "settings" });
        assert.equal(codec.decode(saved.checkpoints.settings)?.etag, revision);
        assert.ok(codec.decode(saved.checkpoints.settings)?.fields.unitConverterUnits);
        assert.match(f.toasts.at(-1), /Sauvegarde chiffrée envoyée/);
    }
});

test("a one-time upload rejects stale consent, edits and competing Cloud revisions", async t => {
    for (const decision of ["cancel", "account", "profile", "local", "conflict"]) {
        const profile = { mode: "write", protectedKey: blob, paused: true };
        let cached = owner, unchanged = true, readComplete = false, checksAfterRead = 0;
        const f = nativeRecovery(t, undefined, undefined, {
            nonceSource: () => randomBytes(12),
            async cached() {
                if (readComplete && ++checksAfterRead === 2 && decision === "local") unchanged = false;
                return { id: cached };
            },
            prepareInitialSettings: () => ({
                all: { preferences: { UnitConverter: { myUnits: "imperial" } }, preview: "Système d’unités", isUnchanged: () => unchanged }
            }),
            recordSettingsUpload: () => assert.fail("A rejected write must not update the sync checkpoint"),
            respond(path, response, init) {
                if (path === itemPath && init.method === "GET") readComplete = true;
                if (init.method === "PUT") {
                    assert.equal(decision, "conflict");
                    assert.equal(init.headers["If-Match"], entry.etag);
                    return historyResponse({}, 412);
                }
                return response;
            }
        });
        f.storage.set(profileKey(owner), profile);
        f.allowUnlock();
        const finished = startRememberedUpload(f);
        await pause();
        const review = f.prompts.at(-1);
        const replacement = { ...profile, protectedKey: "ab" };
        if (decision === "account") cached = other;
        if (decision === "profile") f.storage.set(profileKey(owner), replacement);
        review.choose(decision === "cancel" ? 1 : 0);
        await finished;

        assert.deepEqual(f.storage.get(profileKey(owner)), decision === "profile" ? replacement : profile);
        assert.equal(f.direct.isActive(), false);
        assert.deepEqual(f.requests.map(({ method }) => method), decision === "conflict" ? ["GET", "GET", "PUT"]
            : decision === "local" ? ["GET", "GET"] : ["GET"]);
        if (decision === "conflict") assert.match(f.toasts.at(-1), /sauvegarde a changé/);
        if (decision === "local") assert.match(f.toasts.at(-1), /valeurs locales ont changé/);
    }
});

test("QuickCSS-only uploads create an encrypted CSS revision and receive-only modes offer no upload", async t => {
    const cssPath = "/v1/cloud/data/quickCss";
    const css = ".ma-classe {}";
    for (const mode of ["writeCssOnly", "pushCssOnly", "cssOnly", "receive", "css"]) {
        let revision;
        const f = nativeRecovery(t, undefined, undefined, {
            nonceSource: () => randomBytes(12),
            themes: { quickCss: () => css },
            prepareInitialSettings: () => assert.fail("QuickCSS-only does not read settings"),
            capture: () => assert.fail("QuickCSS-only does not capture settings"),
            async respond(path, _response, init) {
                if (path === manifestPath) return historyResponse({ schema: 1, entries: [entry] });
                assert.equal(path, cssPath);
                assert.equal(init.method, "PUT");
                assert.equal(init.headers["If-Match"], "*");
                const ciphertext = Buffer.from(JSON.parse(init.body).data, "base64url");
                assert.equal(await cloudCrypto.decryptCloudPayload(cloudKey, ciphertext), css);
                const sentChecksum = await cloudCrypto.checksumBytes(ciphertext);
                revision = '"1-' + sentChecksum + '"';
                const created = { ...entry, key: "quickCss", size: ciphertext.length, checksum: sentChecksum, etag: revision };
                return { status: 201, ok: true, text: () => JSON.stringify(created) };
            }
        });
        const profile = { mode, protectedKey: blob, paused: true };
        f.storage.set(profileKey(owner), profile);
        f.allowUnlock();
        if (mode === "writeCssOnly" || mode === "pushCssOnly") {
            const finished = startRememberedUpload(f, uploadCssAction);
            await pause();
            const review = f.prompts.at(-1);
            assert.match(review.sheet.text, /ma-classe/);
            review.choose(0);
            await finished;
            assert.deepEqual(f.requests, [{ path: manifestPath, method: "GET", authorization }, { path: cssPath, method: "PUT", authorization }]);
            const saved = f.storage.get(profileKey(owner));
            const codec = createUploadCheckpoint(f.crypto, { accountId: owner, mode, protectedKey: blob, item: "quickCss" });
            assert.equal(codec.decode(saved.checkpoints.quickCss)?.etag, revision);
            assert.equal(saved.paused, true);
            assert.equal(f.direct.isActive(), false);
        } else {
            const finished = f.direct.openNativeSettings();
            const menu = f.prompts.at(-1);
            assert.ok(!menu.sheet.options.includes(uploadAction) && !menu.sheet.options.includes(uploadCssAction));
            menu.choose(menu.sheet.options.indexOf("Fermer"));
            await finished;
            assert.deepEqual(f.requests, []);
            assert.deepEqual(f.storage.get(profileKey(owner)), profile);
        }
    }
});

test("stopping Cloud closes a pending Rust settings confirmation in a remembered download", async t => {
    const data = await cloudCrypto.encryptCloudPayload(cloudKey, JSON.stringify({
        plugins: { NotificationVolume: { notificationVolume: 30 } }
    }));
    const sum = await cloudCrypto.checksumBytes(data);
    const latest = { ...entry, checksum: sum, size: data.length, etag: '"1-' + sum + '"' };
    const nativeStarted = Promise.withResolvers();
    const nativeResult = Promise.withResolvers();
    let closed = false;
    const profile = { mode: "receive", protectedKey: blob, paused: true };
    const f = nativeRecovery(t, undefined, undefined, {
        respond(path) {
            if (path === manifestPath) return historyResponse({ schema: 1, entries: [latest] });
            assert.equal(path, itemPath);
            return historyResponse({ entry: latest, data: Buffer.from(data).toString("base64url") });
        },
        prepareWasmRestore(preferences) {
            assert.equal(preferences.NotificationVolume.notificationVolume, 30);
            return [{
                key: "sunbirdNotificationVolume",
                label: "Volume des notifications",
                preview: "100 % → 30 %",
                isUnchanged: () => true,
                begin() {
                    nativeStarted.resolve();
                    return { result: nativeResult.promise, close() { closed = true; nativeResult.resolve("denied"); } };
                }
            }];
        },
        prepareSettingsDownload: () => assert.fail("The Rust download must use the sidecar")
    });
    f.storage.set(profileKey(owner), profile);
    f.allowUnlock();
    const finished = startRememberedDownload(f);
    await pause();
    const selection = f.prompts.at(-1);
    assert.deepEqual(selection.sheet.options, ["Réglages", "Réglages Rust", "Annuler"]);
    selection.choose(1);
    await pause();
    const review = f.prompts.at(-1);
    assert.equal(review.sheet.title, "Réglages Rust Cloud · v1");
    review.choose(0);
    await nativeStarted.promise;
    assert.equal(closed, false);
    f.direct.stop();
    assert.equal(closed, true);
    await finished;

    assert.equal(f.direct.isActive(), false);
    assert.equal(f.direct.isSetupOpen(), false);
    assert.deepEqual(f.requests.map(({ method }) => method), ["GET", "GET", "GET"]);
    assert.deepEqual(f.storage.get(profileKey(owner)), profile);
});
