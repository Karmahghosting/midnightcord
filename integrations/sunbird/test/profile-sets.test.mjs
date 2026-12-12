/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { maxProfileSetsFileBytes } from "../profile-sets-import.mts";
import { registerProfileSets } from "../profile-sets.mts";

const A = "123456789012345678";
const B = "223456789012345678";
const prefix = "midnightcord.profile-images.v1:";
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=";
const image = { name: "Jour", avatar: png, banner: png };
const file = value => new TextEncoder().encode(JSON.stringify(value));
const exportClassic = file([{ name: "Jour", avatarDataUrl: png, bannerDataUrl: png, bio: "fixture-ignored" }]);
const tick = () => new Promise(resolve => setImmediate(resolve));
const profile = (account, fields = {}, status = 200) =>
    ({ status, ok: status === 200, text: () => JSON.stringify({ id: account, avatar: "a".repeat(32), banner: null, ...fields }) });

function fixture(options = {}) {
    const pages = [], choices = [], notices = [], gets = [], patches = [], writes = [], files = [];
    const storage = options.storage ?? new Map();
    let actor = A, define, onSwitch, dispose;
    let read = account => profile(account);
    let update = (account, body) => profile(account, Object.hasOwn(body, "avatar") ? { avatar: "b".repeat(32) } : { banner: "b".repeat(32) });
    let localFile = () => exportClassic.slice();
    const host = {
        storage: {
            get(key) { return storage.get(key); },
            set(key, data) {
                const cloned = structuredClone(data);
                writes.push([key, cloned]);
                storage.set(key, cloned);
            }
        },
        discord: {
            async getForForeground(account, route) {
                gets.push([account, route]);
                return read(account);
            },
            async patchForForeground(account, route, body) {
                patches.push([account, route, body]);
                return update(account, body);
            }
        },
        settings: { define(schema) { define = schema; } },
        ui: {
            currentPlace: () => ({ currentUserId: actor }),
            supportsRevocablePageOnClose: true,
            openRevocablePage(options) {
                const page = { ...options, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; page.onClose(); } };
            },
            async chooseLocalFile(options) {
                assert.equal(options.maxBytes, maxProfileSetsFileBytes);
                const bytes = await localFile();
                if (bytes) files.push(bytes);
                return bytes;
            },
            showSheet(options) {
                const { promise, resolve } = Promise.withResolvers();
                choices.push({ ...options, resolve });
                return promise;
            },
            toast(message) { notices.push(message); }
        },
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { dispose = fn; }
    };
    const module = registerProfileSets(host);
    function button(label) {
        const match = pages.at(-1)?.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
        assert.ok(match, label);
        return match;
    }
    return {
        module, save: storage, pages, choices, gets, patches, writes, files, notices, button, host,
        open() { define.profileSetsOpen.onPress(); },
        async press(label) { button(label).onPress(); await tick(); },
        async answer(choice) { choices.at(-1).resolve(choice); await tick(); },
        move(id, signal = true) { actor = id; if (signal) onSwitch(id); },
        unload() { dispose(); },
        onGet(fn) { read = fn; },
        onPatch(fn) { update = fn; },
        onFile(fn) { localFile = fn; }
    };
}

test("imports a Classic image preset through native settings without any request, and applies one image explicitly", async () => {
    const f = fixture();
    f.open();
    assert.equal(f.pages.at(-1).title, "Profils d’images enregistrés");
    await f.press("Importer des profils Classic");
    assert.ok(f.files[0].every(byte => byte === 0));
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.patches, []);
    await f.answer(0);
    assert.deepEqual(f.save.get(prefix + A), [image]);
    assert.deepEqual(f.gets, []);
    await f.press("Jour");
    await f.press("Appliquer la bannière");
    assert.deepEqual(f.gets, [[A, "/users/@me"]]);
    assert.deepEqual(f.patches, []);
    assert.match(f.choices.at(-1).text, /Bannière/);
    await f.answer(0);
    assert.deepEqual(f.gets, [[A, "/users/@me"], [A, "/users/@me"]]);
    assert.deepEqual(f.patches, [[A, "/users/@me", { banner: png }]]);
    assert.match(f.notices.at(-1), /Bannière mise à jour/);
});

test("does not apply against a changed profile or a different account during confirmation", async () => {
    const f = fixture({ storage: new Map([[prefix + A, [image]]]) });
    f.open();
    await f.press("Jour");
    await f.press("Appliquer l’avatar");
    f.onGet(account => profile(account, { avatar: "c".repeat(32) }));
    await f.answer(0);
    assert.deepEqual(f.patches, []);
    assert.match(f.notices.at(-1), /profil a changé/);
    await f.press("Appliquer l’avatar");
    f.move(B);
    await f.answer(0);
    assert.deepEqual(f.patches, []);
    assert.equal(f.pages.at(-1).revoked, true);
    f.open();
    assert.match(f.pages.at(-1).sections[0].text, /Aucun profil/);
    assert.deepEqual(f.save.get(prefix + A), [image]);
});

test("dismissal and account changes revoke file consent and wipe bytes when a choice returns", async () => {
    const f = fixture();
    const deferred = Promise.withResolvers();
    const bytes = exportClassic.slice();
    f.onFile(() => deferred.promise);
    f.open();
    await f.press("Importer des profils Classic");
    f.move(B, false);
    deferred.resolve(bytes);
    await tick();
    assert.ok(bytes.every(byte => byte === 0));
    assert.deepEqual(f.choices, []);
    assert.deepEqual(f.writes, []);
    f.move(A);
    f.onFile(() => exportClassic.slice());
    f.open();
    await f.press("Importer des profils Classic");
    f.pages.at(-1).onClose();
    await f.answer(0);
    assert.deepEqual(f.writes, []);
});

test("bound preset merge and remove actions preserve account scopes", async () => {
    const night = { name: "Nuit", avatar: png };
    const f = fixture({ storage: new Map([[prefix + A, [night]], [prefix + B, [image]]]) });
    f.open();
    await f.press("Importer des profils Classic");
    assert.deepEqual(f.choices.at(-1).options, ["Fusionner", "Remplacer la collection", "Annuler"]);
    await f.answer(0);
    assert.deepEqual(f.save.get(prefix + A), [night, image]);
    await f.press("Nuit");
    await f.press("Retirer ce profil");
    await f.answer(1);
    assert.deepEqual(f.save.get(prefix + A), [night, image]);
    await f.press("Retirer ce profil");
    await f.answer(0);
    assert.deepEqual(f.save.get(prefix + A), [image]);
    assert.deepEqual(f.save.get(prefix + B), [image]);
    assert.deepEqual(f.gets, []);
});

test("reports a failed or rate limited write once without publishing a second image", async () => {
    const f = fixture({ storage: new Map([[prefix + A, [image]]]) });
    f.open();
    await f.press("Jour");
    f.onPatch(account => profile(account, {}, 429));
    await f.press("Appliquer l’avatar");
    await f.answer(0);
    assert.deepEqual(f.patches, [[A, "/users/@me", { avatar: png }]]);
    assert.match(f.notices.at(-1), /limite/);
    f.onPatch(() => profile(B, { avatar: "a".repeat(32) }));
    await f.press("Appliquer l’avatar");
    await f.answer(0);
    assert.equal(f.patches.length, 2);
    assert.match(f.notices.at(-1), /n’a pas confirmé/);
});

test("does not register an unsupported action without the foreground write API", () => {
    const f = fixture();
    const unsupported = {
        ...f.host,
        discord: { getForForeground: f.host.discord.getForForeground },
        settings: { define() { assert.fail("Unsupported native profile manager must stay absent"); } }
    };
    assert.equal(registerProfileSets(unsupported), undefined);
});
