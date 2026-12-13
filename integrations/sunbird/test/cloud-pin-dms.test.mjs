/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { createSunbirdCloudCrypto } from "../cloud-crypto.mts";
import { registerCloudSettingsImport } from "../cloud-settings-import.mts";
import { createUploadCheckpoint } from "../cloud-upload-checkpoint.mts";
import { pinDmsCloudField } from "../pin-dms-archive.mts";
import { registerPinDms } from "../pin-dms.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const inbox = "323456789012345678";
const another = "423456789012345678";
const foreignInbox = "523456789012345678";
const categoryKey = id => "midnightcord.pin-dms.v1:" + id;
const permissionKey = id => "midnightcord.pin-dms.cloud-receive.v1:" + id;
const sendKey = id => "midnightcord.pin-dms.cloud-send.v1:" + id;
const profileKey = id => "cloudDirectProfile.v1." + id;
const cloudKey = cloudCrypto.createCloudKey();
const authorization = "Bearer " + await cloudCrypto.deriveCloudAuthorization(cloudKey);
const cloudPath = "/v1/cloud/data/settings";
const manifestPath = "/v1/cloud/manifest";
const blob = "af".repeat(278);
const local = [{ name: null, ids: [] }, { name: "Local", ids: [another] }];
const otherLocal = [{ name: null, ids: [foreignInbox] }];
const firstRows = [{ name: "Travail", id: "classic-1", color: 23, collapsed: true, channels: [inbox, another] }];
const secondRows = [{ name: "Proches", id: "classic-2", color: 31, channels: [another, inbox] }];
const foreignRows = [{ name: "Other account", id: "do-not-read", color: 45, channels: [foreignInbox] }];
const nativeRows = rows => [{ name: null, ids: [] }, ...rows.map(({ name, channels, ...classic }) => ({ name, ids: channels, classic }))];

async function snapshot(rows, version = 1, unit = "metric") {
    const body = {
        plugins: {
            PinDMs: { userBasedCategoryList: { ...(rows !== undefined && { [account]: rows }), [otherAccount]: foreignRows } },
            UnitConverter: { myUnits: unit },
            Unrelated: { preserve: "Other encrypted configuration" }
        }
    };
    const bytes = await cloudCrypto.encryptCloudPayload(cloudKey, JSON.stringify(body));
    const checksum = await cloudCrypto.checksumBytes(bytes);
    return {
        entry: { key: "settings", version, checksum, size: bytes.length, etag: `"${version}-${checksum}"`, updatedAt: "2026-12-11T00:00:00.000Z" },
        data: Buffer.from(bytes).toString("base64url"), body
    };
}

const first = await snapshot(firstRows);
const second = await snapshot(secondRows, 2);

function fixture(t, { records = new Map(), backup = first, beforeFetch, beforeIdentity } = {}) {
    const switches = [], unloads = [], prompts = [], queued = [], requests = [], uploads = [], toasts = [];
    let active = account;
    let units = "imperial";
    let nonce = 0;
    let remote = backup;
    let schema;
    const host = {
        storage: {
            get: key => records.get(key),
            set: (key, value) => records.set(key, structuredClone(value)),
            delete: key => records.delete(key),
            keys: () => [...records.keys()]
        },
        stores: { sql: () => assert.fail("Receiving pins does not read DM contents") },
        discord: { async me() { await beforeIdentity?.(); return { id: active }; } },
        settings: {
            define(value) {
                schema = value;
                return { pinDmsEnabled: true, pinDmsPinOrder: "0" };
            }
        },
        commands: { register() {} },
        sleep: () => new Promise(() => {}),
        async fetch(url, init) {
            const path = new URL(url).pathname;
            requests.push({ path, method: init.method, authorization: init.headers.Authorization });
            await beforeFetch?.(path, init.method);
            let body;
            let status = 200;
            if (init.method === "GET" && path === manifestPath) body = { schema: 1, entries: remote ? [remote.entry] : [] };
            else if (init.method === "GET" && path === cloudPath) body = { entry: remote.entry, data: remote.data };
            else {
                assert.equal(path, cloudPath);
                assert.equal(init.method, "PUT");
                assert.equal(init.headers["If-Match"], remote?.entry.etag ?? "*");
                const { data } = JSON.parse(init.body);
                const decoded = Buffer.from(data, "base64url");
                const decodedBody = JSON.parse(await cloudCrypto.decryptCloudPayload(cloudKey, decoded));
                const checksum = await cloudCrypto.checksumBytes(decoded);
                const version = (remote?.entry.version ?? 0) + 1;
                const entry = { ...first.entry, version, checksum, size: decoded.length, etag: `"${version}-${checksum}"` };
                if (!remote) status = 201;
                uploads.push(decodedBody);
                remote = { entry, data, body: decodedBody };
                body = { entry };
            }
            return { status, ok: true, text: () => JSON.stringify(body) };
        },
        ui: {
            supportsRevocablePageOnClose: true,
            currentPlace: () => ({ currentUserId: active }),
            openRevocablePage: () => assert.fail("Cloud does not open the DM browser"),
            openUrl: () => assert.fail("Restoring does not open a link"),
            chooseLocalFile: () => new TextEncoder().encode(cloudKey),
            copy: () => assert.fail("Cloud receive does not copy private data"),
            showSheet(sheet) {
                prompts.push(sheet);
                const selection = queued.shift();
                if (typeof selection === "function") return selection(sheet);
                const index = selection === undefined ? -1 : sheet.options.indexOf(selection);
                if (selection !== undefined) assert.notEqual(index, -1, "Missing " + selection + " in " + sheet.title);
                return Promise.resolve(index);
            },
            toast: value => toasts.push(value)
        },
        onAccountSwitch: listener => switches.push(listener),
        onUnload: listener => unloads.push(listener)
    };
    const native = {
        async protect(id, mode, key, valid) {
            assert.equal(id, account);
            assert.equal(key, cloudKey);
            assert.ok(valid());
            assert.ok(["receive", "write", "push"].includes(mode));
            return blob;
        },
        async unprotect(id, mode, protectedKey, valid) {
            assert.equal(id, account);
            assert.equal(protectedKey, blob);
            assert.ok(valid());
            assert.ok(["receive", "write", "push"].includes(mode));
            return cloudKey;
        },
        async prepareNonceSource() { return () => Uint8Array.from({ length: 12 }, (_, index) => nonce++ + index); }
    };
    const settings = { get unitConverterUnits() { return units; }, set unitConverterUnits(value) { units = value; } };
    const pins = registerPinDms(host);
    const cloud = registerCloudSettingsImport(host, { unitConverterUnits: { title: "Unités" } }, settings,
        native, undefined, {}, undefined, undefined, undefined, pins.cloudPins);
    const stop = () => { for (const unload of unloads.splice(0)) unload(); };
    t.after(stop);
    async function select(...choices) {
        queued.push(...choices);
        await cloud.openCloudSettings();
        await setImmediate();
        assert.deepEqual(queued, []);
    }

    return {
        records, prompts, requests, uploads, toasts, pins: pins.cloudPins, stop, select,
        getUnits: () => units,
        setUnits: value => { units = value; },
        setBackup: value => { remote = value; },
        switchTo(id) { active = id; switches.forEach(switcher => switcher(id)); },
        async consent(choice, send = false) {
            queued.push(choice);
            schema[send ? "pinDmsCloudSend" : "pinDmsCloud"].onPress();
            await setImmediate();
            assert.deepEqual(queued, []);
        },
        start(mode = "Recevoir les réglages") { return select("Associer une clé existante", mode, "Reprendre sur ce PC"); }
    };
}

test("native PinDMs consent restores only the active account and resumes receipt against an authenticated prior revision", async t => {
    const records = new Map([[categoryKey(otherAccount), otherLocal]]);
    const f = fixture(t, { records });
    await f.start();
    assert.equal(records.has(categoryKey(account)), false);
    assert.equal(f.pins.acceptsAutomaticReceive(account), false);
    assert.equal(f.pins.read(otherAccount), undefined);
    await f.consent("Annuler");
    assert.equal(records.has(permissionKey(account)), false);
    await f.consent("Activer la réception");
    await f.select("Synchroniser maintenant");
    assert.deepEqual(records.get(categoryKey(account)), nativeRows(firstRows));
    assert.deepEqual(records.get(categoryKey(otherAccount)), otherLocal);
    assert.equal(records.get(permissionKey(account)), true);
    assert.equal(records.get(permissionKey(otherAccount)), undefined);
    assert.deepEqual(f.requests.map(({ path }) => path), [manifestPath, cloudPath, manifestPath]);
    const { checkpoints } = records.get(profileKey(account));
    assert.deepEqual(Object.keys(checkpoints), ["pinDms"]);
    assert.doesNotMatch(checkpoints.pinDms, /Travail|Other account|mcc1-|323456789012345678/);
    f.stop();

    const resumed = fixture(t, { records, backup: second });
    await setImmediate();
    assert.deepEqual(records.get(categoryKey(account)), nativeRows(secondRows));
    assert.deepEqual(resumed.requests, [manifestPath, cloudPath].map(path => ({ path, method: "GET", authorization })));
    assert.deepEqual(resumed.uploads, []);
    await resumed.consent("Arrêter la réception");
    resumed.setBackup(await snapshot([], 3));
    await resumed.select("Synchroniser maintenant");
    assert.deepEqual(records.get(categoryKey(account)), nativeRows(secondRows));
    assert.equal(records.get(permissionKey(account)), false);
});

test("a known local PinDMs edit and a new remote revision are retained until a reviewed manual download", async t => {
    const records = new Map([[permissionKey(account), true], [categoryKey(otherAccount), otherLocal]]);
    const f = fixture(t, { records });
    await f.start();
    const firstReceipt = records.get(profileKey(account)).checkpoints.pinDms;
    f.stop();
    records.set(categoryKey(account), local);
    const resumed = fixture(t, { records, backup: second });
    await setImmediate();
    assert.deepEqual(records.get(categoryKey(account)), local);
    assert.match(resumed.toasts.at(-1), /modifiés des deux côtés/);

    await resumed.select("Télécharger du Cloud", "Annuler");
    assert.deepEqual(records.get(categoryKey(account)), local);
    await resumed.select("Télécharger du Cloud", "Appliquer sur cet appareil");
    assert.match(resumed.prompts.at(-1).text, /Conversations épinglées · 1 → 1 catégorie\(s\) · 1 → 2 épingle\(s\)/);
    assert.doesNotMatch(resumed.prompts.at(-1).text, /Proches|323456789012345678|Other account/);
    assert.deepEqual(records.get(categoryKey(account)), nativeRows(secondRows));
    assert.deepEqual(records.get(categoryKey(otherAccount)), otherLocal);
    assert.notEqual(records.get(profileKey(account)).checkpoints.pinDms, firstReceipt);
});

test("bidirectional Cloud updates unrelated settings while retaining every remote PinDMs account", async t => {
    const records = new Map([[permissionKey(account), true]]);
    const f = fixture(t, { records });
    await f.start("Envoyer et recevoir les réglages");
    assert.deepEqual(records.get(categoryKey(account)), nativeRows(firstRows));
    records.set(categoryKey(account), local);
    f.setUnits("imperial");
    await f.select("Synchroniser maintenant");

    assert.equal(f.uploads.length, 1);
    assert.deepEqual(f.uploads[0].plugins.PinDMs.userBasedCategoryList, first.body.plugins.PinDMs.userBasedCategoryList);
    assert.equal(f.uploads[0].plugins.UnitConverter.myUnits, "imperial");
    assert.deepEqual(f.uploads[0].plugins.Unrelated, first.body.plugins.Unrelated);
    assert.deepEqual(records.get(categoryKey(account)), local);
    await f.select("Synchroniser maintenant");
    assert.equal(f.uploads.length, 1);
});

test("the separate send consent inserts named PinDMs categories with stable Classic metadata and never projects ungrouped pins", async t => {
    const records = new Map([
        [categoryKey(account), [{ name: null, ids: [foreignInbox] }, ...local.slice(1)]],
        [categoryKey(otherAccount), otherLocal]
    ]);
    const f = fixture(t, { records, backup: await snapshot(undefined) });
    await f.start("Envoyer et recevoir les réglages");
    await f.consent("Annuler", true);
    await f.select("Synchroniser maintenant");
    assert.deepEqual(f.uploads, []);
    assert.equal(records.has(sendKey(account)), false);
    await f.consent("Activer l’envoi", true);
    assert.equal(records.get(sendKey(account)), true);
    assert.equal(records.has(permissionKey(account)), false);
    const [ungrouped, named] = records.get(categoryKey(account));
    assert.match(named.classic.id, /^midnightcord-[A-Za-z0-9_-]{24}$/);
    assert.deepEqual(ungrouped.ids, [foreignInbox]);
    await f.select("Synchroniser maintenant");
    assert.equal(f.uploads.length, 1);
    const expected = [{ id: named.classic.id, color: 10070709, collapsed: false, name: "Local", channels: [another] }];
    assert.deepEqual(f.uploads[0].plugins.PinDMs.userBasedCategoryList, { [account]: expected, [otherAccount]: foreignRows });
    assert.deepEqual(records.get(categoryKey(otherAccount)), otherLocal);

    records.set(categoryKey(account), [ungrouped, { ...named, name: "Renommée", ids: [inbox, another] }]);
    await f.select("Synchroniser maintenant");
    assert.equal(f.uploads.length, 2);
    assert.deepEqual(f.uploads[1].plugins.PinDMs.userBasedCategoryList[account], [
        { ...expected[0], name: "Renommée", channels: [inbox, another] }
    ]);
    await f.select("Synchroniser maintenant");
    assert.equal(f.uploads.length, 2);
    assert.deepEqual(records.get(categoryKey(account))[0], ungrouped);
});

test("a newer Cloud category with a concurrent local edit requires a reviewed named-only upload", async t => {
    const records = new Map([
        [permissionKey(account), true], [sendKey(account), true],
        [categoryKey(account), [{ name: null, ids: [foreignInbox] }, ...nativeRows(firstRows).slice(1)]]
    ]);
    const f = fixture(t, { records });
    await f.start("Envoyer et recevoir les réglages");
    const [ungrouped, named] = records.get(categoryKey(account));
    const edited = { ...named, name: "Ma version", ids: [another, inbox] };
    records.set(categoryKey(account), [ungrouped, edited]);
    f.setBackup(second);
    await f.select("Synchroniser maintenant");
    assert.deepEqual(f.uploads, []);
    assert.deepEqual(records.get(categoryKey(account)), [ungrouped, edited]);
    assert.ok(f.toasts.some(value => value.includes("modifiés des deux côtés")));
    await f.select("Envoyer vers le Cloud", "Réglages modifiés", "Confirmer l’envoi");
    assert.match(f.prompts.at(-1).text, /1 catégorie\(s\) nommée\(s\)/);
    assert.doesNotMatch(f.prompts.at(-1).text, /Ma version|323456789012345678|Other account/);
    assert.equal(f.uploads.length, 1);
    assert.deepEqual(f.uploads[0].plugins.PinDMs.userBasedCategoryList, {
        [account]: [{ ...firstRows[0], name: edited.name, channels: edited.ids }], [otherAccount]: foreignRows
    });
    assert.deepEqual(records.get(categoryKey(account))[0], ungrouped);
});

test("the first Cloud backup requires manual confirmation and writes only the selected account's named pins", async t => {
    const records = new Map([
        [sendKey(account), true],
        [categoryKey(account), [{ name: null, ids: [foreignInbox] }, ...local.slice(1)]]
    ]);
    const f = fixture(t, { records, backup: null });
    await f.start("Envoyer uniquement les réglages");
    await f.select("Synchroniser maintenant");
    assert.deepEqual(f.uploads, []);
    await f.select("Envoyer vers le Cloud", "Réglages modifiés", "Confirmer l’envoi");
    assert.equal(f.uploads.length, 1);
    const categories = f.uploads[0].settings.plugins.PinDMs.userBasedCategoryList;
    assert.deepEqual(Object.keys(categories), [account]);
    assert.deepEqual(categories[account].map(({ name, channels }) => ({ name, channels })), [{ name: "Local", channels: [another] }]);
    assert.deepEqual(records.get(categoryKey(account))[0].ids, [foreignInbox]);
});

test("receiving never moves an ungrouped local pin into a Cloud category", async t => {
    const ungrouped = { name: null, ids: [inbox, foreignInbox] };
    const records = new Map([[permissionKey(account), true], [categoryKey(account), [ungrouped]]]);
    const f = fixture(t, { records });
    await f.start();
    assert.deepEqual(records.get(categoryKey(account)), [ungrouped]);
    assert.match(f.toasts.join("\n"), /déjà dans « Sans catégorie »/);
    await f.select("Télécharger du Cloud");
    assert.deepEqual(records.get(categoryKey(account)), [ungrouped]);

    records.set(categoryKey(account), [{ ...ungrouped, ids: [foreignInbox] }]);
    await f.select("Télécharger du Cloud", "Appliquer sur cet appareil");
    assert.deepEqual(records.get(categoryKey(account)), [{ ...ungrouped, ids: [foreignInbox] }, ...nativeRows(firstRows).slice(1)]);
    assert.deepEqual(f.uploads, []);
});

test("upgrading a remembered receiver retains independent choices and confirms the existing pins before any upload", async t => {
    const records = new Map([[permissionKey(account), true], [sendKey(otherAccount), true]]);
    const f = fixture(t, { records });
    await f.start();
    assert.deepEqual(Object.keys(records.get(profileKey(account)).checkpoints), ["pinDms"]);
    assert.deepEqual(records.get(categoryKey(account)), nativeRows(firstRows));
    await f.select("Dissocier cet appareil", "Dissocier cet appareil");
    await f.start("Envoyer et recevoir les réglages");
    assert.equal(records.get(permissionKey(account)), true);
    assert.equal(records.has(sendKey(account)), false);
    assert.equal(records.get(sendKey(otherAccount)), true);
    assert.deepEqual(f.uploads, []);
    await f.consent("Activer l’envoi", true);
    await f.select("Synchroniser maintenant");
    assert.deepEqual(f.uploads, []);
    assert.deepEqual(Object.keys(records.get(profileKey(account)).checkpoints), ["settings"]);
    await f.consent("Arrêter l’envoi", true);
    await f.consent("Arrêter la réception");
    f.stop();

    const restarted = fixture(t, { records, backup: second });
    await setImmediate();
    assert.equal(records.get(permissionKey(account)), false);
    assert.equal(records.get(sendKey(account)), false);
    assert.deepEqual(records.get(categoryKey(account)), nativeRows(firstRows));
    assert.deepEqual(restarted.uploads, []);
});

test("a legacy receive receipt still verifies the named categories when ungrouped pins changed locally", async t => {
    const crypto = createSunbirdCloudCrypto(cloudKey);
    t.after(() => crypto.close());
    const codec = createUploadCheckpoint(crypto, { accountId: account, mode: "receive", protectedKey: blob, item: "pinDms" });
    const proof = codec.fingerprint(pinDmsCloudField.key, JSON.stringify(nativeRows(firstRows)));
    const receipt = codec.encode({ etag: first.entry.etag, fields: { [pinDmsCloudField.key]: { local: proof, remote: proof } } });
    const ungrouped = { name: null, ids: [foreignInbox] };
    const records = new Map([
        [profileKey(account), { mode: "receive", protectedKey: blob, checkpoints: { pinDms: receipt } }],
        [permissionKey(account), true], [categoryKey(account), [ungrouped, ...nativeRows(firstRows).slice(1)]]
    ]);
    const f = fixture(t, { records, backup: second });
    await setImmediate();
    assert.deepEqual(records.get(categoryKey(account)), [ungrouped, ...nativeRows(secondRows).slice(1)]);
    assert.deepEqual(f.uploads, []);
    assert.notEqual(records.get(profileKey(account)).checkpoints.pinDms, receipt);
});

test("manual PinDMs upload rechecks the send consent at dispatch after the native account lookup", async t => {
    const records = new Map([[sendKey(account), true], [categoryKey(account), local]]);
    let staging = false;
    let cancelOnIdentity = false;
    const f = fixture(t, {
        records, beforeFetch(path, method) {
            if (staging && path === cloudPath && method === "GET") cancelOnIdentity = true;
        },
        beforeIdentity() {
            if (cancelOnIdentity) {
                cancelOnIdentity = false;
                records.set(sendKey(account), false);
            }
        }
    });
    await f.start("Envoyer et recevoir les réglages");
    staging = true;
    await f.select("Envoyer vers le Cloud", "Réglages modifiés", "Confirmer l’envoi");
    assert.equal(records.get(sendKey(account)), false);
    assert.deepEqual(f.uploads, []);
    assert.match(f.toasts.at(-1), /valeurs locales ont changé pendant l’opération/);
});

test("an account switch or send revocation during the compare-and-set read cancels the queued PinDMs upload", async t => {
    for (const change of ["disable", "switch", "edit"]) {
        await t.test(change, async t => {
            const records = new Map([[sendKey(account), true], [categoryKey(account), nativeRows(firstRows)]]);
            let beforeWrite;
            const f = fixture(t, { records, beforeFetch(path, method) {
                if (path === cloudPath && method === "GET") beforeWrite?.();
            } });
            await f.start("Envoyer et recevoir les réglages");
            const [ungrouped, pinned] = records.get(categoryKey(account));
            const next = [ungrouped, { ...pinned, name: "Changement local" }];
            const recent = [ungrouped, { ...pinned, name: "Nouveau changement" }];
            records.set(categoryKey(account), next);
            beforeWrite = () => {
                beforeWrite = undefined;
                if (change === "disable") records.set(sendKey(account), false);
                else if (change === "switch") f.switchTo(otherAccount);
                else records.set(categoryKey(account), recent);
            };
            await f.select("Synchroniser maintenant");
            assert.deepEqual(f.uploads, []);
            assert.deepEqual(records.get(categoryKey(account)), change === "edit" ? recent : next);
            assert.equal(records.has(categoryKey(otherAccount)), false);
        });
    }
});

test("absent or invalid account categories neither replace existing pins nor block unrelated settings", async t => {
    for (const rows of [undefined, [{ ...firstRows[0], channels: [inbox, inbox] }]]) {
        const remote = await snapshot(rows);
        const records = new Map([[permissionKey(account), true], [categoryKey(account), local], [categoryKey(otherAccount), otherLocal]]);
        const f = fixture(t, { records, backup: remote });
        await f.start();
        assert.deepEqual(records.get(categoryKey(account)), local);
        assert.deepEqual(records.get(categoryKey(otherAccount)), otherLocal);
        assert.equal(records.get(profileKey(account)).checkpoints, undefined);
        assert.equal(f.getUnits(), "metric");
        assert.deepEqual(f.requests, [manifestPath, cloudPath].map(path => ({ path, method: "GET", authorization })));
        assert.deepEqual(f.uploads, []);
    }
});

test("the PinDMs download preview cannot overwrite a concurrent local edit or another account", async t => {
    for (const change of ["concurrent edit", "account switch"]) {
        await t.test(change, async t => {
            const records = new Map([[categoryKey(account), local], [categoryKey(otherAccount), otherLocal]]);
            const f = fixture(t, { records });
            await f.start();
            const displayed = Promise.withResolvers();
            const confirmation = Promise.withResolvers();
            const downloading = f.select("Télécharger du Cloud", sheet => {
                displayed.resolve(sheet);
                return confirmation.promise;
            });
            const sheet = await displayed.promise;
            assert.match(sheet.text, /Conversations épinglées/);
            const revised = [{ name: null, ids: [another] }, { name: "Local modifié", ids: [] }];
            if (change === "concurrent edit") records.set(categoryKey(account), revised);
            else f.switchTo(otherAccount);
            confirmation.resolve(sheet.options.indexOf("Appliquer sur cet appareil"));
            await downloading;
            assert.deepEqual(records.get(categoryKey(account)), change === "concurrent edit" ? revised : local);
            assert.deepEqual(records.get(categoryKey(otherAccount)), otherLocal);
            assert.equal(records.get(profileKey(account)).checkpoints, undefined);
            assert.equal(records.has(profileKey(otherAccount)), false);
        });
    }
});
