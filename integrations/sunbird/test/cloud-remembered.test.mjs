/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { createSunbirdNativeCloud } from "../cloud-native-entropy.mts";
import { createSunbirdRememberedCloud } from "../cloud-remembered.mts";
import { registerCloudSettingsImport } from "../cloud-settings-import.mts";

const owner = "123456789012345678";
const other = "223456789012345678";
const manifestPath = "/v1/cloud/manifest";
const itemPath = "/v1/cloud/data/settings";
const startCommand = "midnightcord-cloud-direct";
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

function fixture(storage, firstAccount = owner, loadGate) {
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
                if (argument === owner + ":write:" + blob) return undefined;
                assert.equal(argument, owner + ":receive:" + blob);
                assert.equal(activeAccount, owner);
                return cloudKey;
            }
            assert.fail("A read-only session makes no nonce calls.");
        }
    }, library);
    const definitions = { unitConverterUnits: { title: "Unités" } };
    const settings = { get unitConverterUnits() { return units; }, set unitConverterUnits(value) { units = value; } };
    const module = registerCloudSettingsImport({
        storage,
        discord: { async me() { usedCachedIdentity++; return { id: activeAccount }; } },
        commands: { register(command) { commands.set(command.name, command); } },
        ui: {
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
            const response = route.pathname === manifestPath ? { schema: 1, entries: [entry] } : payload;
            assert.ok([manifestPath, itemPath].includes(route.pathname));
            return { status: 200, ok: true, text: () => JSON.stringify(response) };
        },
        sleep() { return new Promise(() => {}); },
        onAccountSwitch(listener) { switchListener = listener; },
        onUnload(listener) { unload = listener; }
    }, definitions, settings, nativeCloud);
    return {
        requests, nativeCalls, prompts, toasts, settings, libraryLoading: libraryLoading.promise,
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
