/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerSaveProfile } from "../save-profile.mts";

const account = "123456789012345679";
const alternate = "223456789012345679";
const avatar = "0123456789abcdef0123456789abcdef";
const banner = "a_fedcba9876543210fedcba9876543210";
const started = Date.parse("2026-12-11T12:00:00Z");
const profile = { id: account, global_name: "Élodie 🌙", avatar, banner, accent_color: 0x6bb2f1 };

function fixture({ enabled = true, nativeInputs = true, localFilePicker = true, commands = true } = {}) {
    let now = started, selected = account, cached = profile, schema, switchAccount, unload, readGate, saveGate;
    const pages = [], confirmations = [], offers = [], notices = [], sleeps = [], writes = [], reads = [];
    const storage = new Map();
    const settings = { saveProfileEnabled: enabled };
    const host = {
        platform: "windows",
        storage: {
            get(key) { reads.push(key); return storage.get(key); },
            set(key, wire) { writes.push({ key, wire }); storage.set(key, wire); }
        },
        discord: { async me() {
            const gate = readGate;
            readGate = undefined;
            return gate ? await gate : cached;
        } },
        ...(commands && { commands: { register() { } } }),
        settings: { define(spec) { schema = spec; return settings; } },
        ui: {
            ...(nativeInputs && { supportsRevocablePageInput: true }),
            currentPlace: () => ({ currentUserId: selected, channelId: null }),
            openRevocablePage(spec) {
                const shown = { ...spec, revoked: false };
                pages.push(shown);
                return { revoke() { shown.revoked = true; } };
            },
            showSheet(options) {
                const { promise, resolve } = Promise.withResolvers();
                confirmations.push({ ...options, resolve });
                return promise;
            },
            ...(localFilePicker && { async offerFileDownload(file) {
                offers.push({ ...file, bytes: Buffer.from(file.data) });
                const gate = saveGate;
                saveGate = undefined;
                return gate ? await gate : "saved";
            } }),
            toast: text => notices.push(text)
        },
        sleep(milliseconds) {
            assert.ok(milliseconds > 0 && milliseconds <= 1000);
            const { promise, resolve } = Promise.withResolvers();
            sleeps.push(resolve);
            return promise;
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    const descriptor = registerSaveProfile(host, { enabled }, () => now);
    const last = () => pages.at(-1);
    return {
        schema, descriptor, pages, storage, confirmations, offers, notices, sleeps, writes, reads, last,
        manage() { schema.saveProfileManage?.onPress(); },
        click(label, page = last()) {
            const action = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(action, "Unknown button: " + label);
            action.onPress();
        },
        submit(label, text, page = last()) {
            const action = page.sections.find(section => section.type === "input" && section.label === label);
            assert.ok(action, "Unknown input: " + label);
            action.onSubmit(text);
        },
        async save(name) { this.submit("Enregistrer mon profil sous un nom", name); await setImmediate(); },
        setEnabled(value) { settings.saveProfileEnabled = value; schema.saveProfileEnabled.onChange(); },
        switchTo(id) { selected = id; switchAccount(id); },
        setCache(value) { cached = value; },
        pauseRead() {
            const { promise, resolve } = Promise.withResolvers();
            readGate = promise;
            return resolve;
        },
        pauseSave() {
            const { promise, resolve } = Promise.withResolvers();
            saveGate = promise;
            return resolve;
        },
        advance(milliseconds) { now += milliseconds; },
        unload
    };
}

test("the native profile manager does not require the command API or a file picker", async () => {
    const f = fixture({ localFilePicker: false, commands: false });
    f.manage();
    await setImmediate();
    await f.save("Exemple");
    f.click("Ouvrir Exemple");
    assert.ok(f.last().sections.some(section => section.title === "Exemple"));
    assert.equal(f.last().sections.flatMap(section => section.buttons ?? []).some(action => action.label === "Exporter le JSON"), false);
    assert.equal(f.offers.length, 0);
});

test("creates, compares, renames, exports and removes named self-cache profiles from native settings", async () => {
    const f = fixture({ enabled: false });
    assert.equal(f.schema.saveProfileManage.type, "button");
    f.manage();
    assert.equal(f.pages.length, 0);
    f.setEnabled(true);
    const untrusted = { ...profile };
    for (const key of ["email", "token", "mfa_enabled", "phone", "bio", "nickname", "status"]) {
        Object.defineProperty(untrusted, key, { get() { assert.fail("must not read " + key); } });
    }
    f.setCache(untrusted);
    f.manage();
    await setImmediate();
    assert.match(f.last().sections[0].text, /Aucun profil/);
    const empty = f.last();
    await f.save("  E\u0301té ");
    assert.ok(empty.revoked);
    assert.equal(f.writes.length, 1);
    const first = f.writes[0];
    assert.match(first.key, new RegExp(account + "$"));
    assert.deepEqual(JSON.parse(first.wire), {
        version: 1, accountId: account, presets: [{ name: "Été", savedAt: started,
            profile: { globalName: "Élodie 🌙", avatarHash: avatar, bannerHash: banner, accentColor: 0x6bb2f1 } }]
    });

    await f.save("été");
    assert.equal(f.writes.length, 1);
    assert.match(f.notices.at(-1), /déjà ce nom/);
    f.click("Ouvrir Été");
    const initial = f.last();
    assert.equal(initial.sections.find(row => row.title === "Couleur d’accent").text, "#6BB2F1");
    f.setCache({ id: account, global_name: "Changement", avatar, banner: null, accent_color: 0x0000ff });
    f.click("Comparer avec mon profil actuel");
    await setImmediate();
    assert.ok(initial.revoked);
    assert.equal(f.last().sections.find(row => row.title === "Nom d’affichage").text, "Sauvegarde · Élodie 🌙\nProfil actuel · Changement");
    assert.equal(f.last().sections.find(row => row.title === "Empreinte de la bannière").text, "Sauvegarde · " + banner + "\nProfil actuel · Absent");
    assert.equal(f.writes.length, 1);

    f.submit("Renommer le profil", "Soirée");
    await setImmediate();
    assert.equal(f.writes.length, 2);
    f.click("Ouvrir Soirée");
    f.click("Exporter le JSON");
    await setImmediate();
    const exported = f.offers[0];
    assert.equal(exported.filename, "midnightcord-profil-2026-12-11.json");
    assert.deepEqual(JSON.parse(exported.bytes.toString("utf8")), {
        version: 1, source: "sunbird-profile-preset", accountId: account, name: "Soirée", savedAt: "2026-12-11T12:00:00.000Z",
        exportedAt: "2026-12-11T12:00:00.000Z", profile: { globalName: "Élodie 🌙", avatarHash: avatar, bannerHash: banner, accentColor: 0x6bb2f1 }
    });
    assert.ok(exported.data.every(byte => byte === 0));
    assert.deepEqual(f.confirmations, []);

    f.click("Supprimer le profil");
    f.confirmations.at(-1).resolve(1);
    await setImmediate();
    assert.equal(f.writes.length, 2);
    f.click("Supprimer le profil");
    f.confirmations.at(-1).resolve(0);
    await setImmediate();
    assert.deepEqual(JSON.parse(f.writes.at(-1).wire).presets, []);
    assert.match(f.last().sections[0].text, /Aucun profil/);
});

test("rejects account mismatches and stale profile reads, and revokes suspended pages and pickers", async () => {
    const f = fixture();
    f.setCache({ ...profile, id: alternate });
    f.manage();
    await setImmediate();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.reads, []);
    f.setCache(profile);
    f.manage();
    await setImmediate();
    const stale = f.last();
    const resume = f.pauseRead();
    f.submit("Enregistrer mon profil sous un nom", "Interrompu");
    f.switchTo(alternate);
    f.switchTo(account);
    resume(profile);
    await setImmediate();
    assert.ok(stale.revoked);
    assert.deepEqual(f.writes, []);
    f.submit("Enregistrer mon profil sous un nom", "Périmé", stale);
    await setImmediate();
    assert.deepEqual(f.writes, []);

    f.manage();
    await setImmediate();
    await f.save("À exporter");
    f.click("Ouvrir À exporter");
    const visible = f.last();
    const picker = f.pauseSave();
    f.click("Exporter le JSON");
    await setImmediate();
    assert.equal(f.offers.length, 1);
    f.switchTo(alternate);
    f.setCache({ ...profile, id: alternate });
    f.manage();
    await setImmediate();
    assert.match(f.last().sections[0].text, /Aucun profil/);
    assert.ok(f.reads.at(-1).endsWith(alternate));
    const statusCount = f.notices.length;
    picker("saved");
    await setImmediate();
    assert.ok(visible.revoked);
    assert.equal(f.notices.length, statusCount);
    assert.ok(f.offers[0].data.every(byte => byte === 0));

    const expires = f.last();
    f.advance(5 * 60_000);
    f.sleeps.at(-1)();
    await setImmediate();
    assert.ok(expires.revoked);
    f.unload();
});

test("handles a concurrent revision without deleting the replacement or silently repairing malformed storage", async () => {
    const f = fixture();
    f.manage();
    await setImmediate();
    await f.save("Initial");
    const key = f.writes[0].key;
    f.click("Ouvrir Initial");
    f.click("Supprimer le profil");
    const recent = JSON.parse(f.writes[0].wire);
    recent.presets[0].name = "Modifié ailleurs";
    f.storage.set(key, JSON.stringify(recent));
    f.confirmations.at(-1).resolve(0);
    await setImmediate();
    assert.equal(f.writes.length, 1);
    assert.match(f.notices.at(-1), /ont changé/);
    f.click("Ouvrir Modifié ailleurs");
    assert.equal(f.last().sections[0].title, "Modifié ailleurs");

    const details = f.last();
    f.storage.set(key, JSON.stringify({ ...recent, accountId: alternate }));
    f.click("Retour aux profils");
    assert.equal(f.last(), details);
    assert.equal(f.writes.length, 1);
    f.unload();
});

test("hides the preset manager on older hosts and rejects sensitive or overlong preset names", async () => {
    const stock = fixture({ nativeInputs: false });
    assert.equal(stock.schema.saveProfileManage, undefined);
    assert.equal(stock.descriptor.buttons, undefined);
    const f = fixture();
    f.manage();
    await setImmediate();
    for (const bad of [" ", "+33 6 12 34 56 78", "hello@example.invalid", "a".repeat(65), "\u202Emirage", "token = SomeSecretTkgd37Lk1"]) {
        await f.save(bad);
    }
    assert.equal(f.writes.length, 0);
    assert.match(f.notices.at(-1), /Saisis un nom de 1 à 64/);
});
