/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { unzipSync } from "fflate";

import { parseProfileSetsArchive } from "../profile-sets-archive.mts";
import { maxProfileSetsImageBytes } from "../profile-sets-import.mts";
import { registerSaveProfile } from "../save-profile.mts";

const account = "123456789012345679";
const alternate = "223456789012345679";
const avatar = "0123456789abcdef0123456789abcdef";
const banner = "a_fedcba9876543210fedcba9876543210";
const started = Date.parse("2026-12-11T12:00:00Z");
const profile = { id: account, global_name: "Élodie 🌙", avatar, banner, accent_color: 0x6bb2f1 };
const timestamp = new Date(started).toISOString();
const storeKey = "midnightcord.profile-presets.v1:" + account;
const importLabel = "Enregistrer l’importation sous ce nom";
const avatarLabel = "Exporter mon profil et mon avatar";
const imagesLabel = "Exporter mon profil avec ses images";
const restorableLabel = "Exporter des images réutilisables dans ProfileSets";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9W8Fo1sAAAAASUVORK5CYII=", "base64");
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const exportedProfile = {
    version: 1, source: "sunbird-profile-preset", accountId: account, name: "Profil original",
    savedAt: timestamp, exportedAt: timestamp, profile: { globalName: "Profil restauré", avatarHash: avatar, accentColor: 0xea8b52 }
};

function backup(data = exportedProfile) {
    return new TextEncoder().encode(JSON.stringify(data));
}

function fixture({
    enabled = true, nativeInputs = true, localFilePicker = true, nativeClose = true, commands = true,
    imageReads = false, bannerBytes = false, imageReply
} = {}) {
    let now = started, selected = account, cached = profile, schema, switchAccount, unload, readGate, saveGate, pickGate, imageGate;
    const pages = [], confirmations = [], offers = [], notices = [], sleeps = [], writes = [], reads = [], picks = [], fetches = [], bodies = [];
    const storage = new Map();
    const settings = { saveProfileEnabled: enabled };
    const host = {
        platform: "windows",
        ...(bannerBytes && { supportsDiscordBannerBytes: true }),
        ...(imageReads && { async fetchBytes(url, options) {
            fetches.push({ url, options });
            const gate = imageGate;
            imageGate = undefined;
            if (gate) await gate;
            const response = imageReply ? imageReply(url, options) : {
                status: 200, body: new Uint8Array(url.includes(".gif?") ? gif : png)
            };
            bodies.push(response.body);
            return response;
        } }),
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
            ...(nativeClose && { supportsRevocablePageOnClose: true }),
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
            ...(localFilePicker && {
                async offerFileDownload(file) {
                    offers.push({ ...file, bytes: Buffer.from(file.data) });
                    const gate = saveGate;
                    saveGate = undefined;
                    return gate ? await gate : "saved";
                },
                async chooseLocalFile(options) {
                    picks.push(options);
                    const gate = pickGate;
                    pickGate = undefined;
                    return gate ? await gate : null;
                }
            }),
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
        schema, descriptor, pages, storage, confirmations, offers, notices, sleeps, writes, reads, picks, fetches, bodies, last,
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
        async pick(data) {
            const finish = this.pausePick();
            this.click("Importer un profil");
            finish(data);
            await setImmediate();
        },
        setEnabled(value) { settings.saveProfileEnabled = value; schema.saveProfileEnabled.onChange(); },
        switchTo(id) { selected = id; switchAccount(id); },
        setCache(value) { cached = value; },
        pauseImage() {
            const { promise, resolve } = Promise.withResolvers();
            imageGate = promise;
            return resolve;
        },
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
        pausePick() {
            const { promise, resolve } = Promise.withResolvers();
            pickGate = promise;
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
    assert.equal(f.last().sections.flatMap(section => section.buttons ?? []).some(action => action.label === "Importer un profil"), false);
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

test("reviews and imports the actual named preset export and the current-user export format", async () => {
    const source = fixture();
    source.manage();
    await setImmediate();
    await source.save("Été");
    source.click("Ouvrir Été");
    source.click("Exporter le JSON");
    await setImmediate();

    const f = fixture({ nativeClose: false });
    f.manage();
    await setImmediate();
    const named = Uint8Array.from(source.offers[0].bytes);
    await f.pick(named);
    assert.deepEqual(f.picks, [{ maxBytes: 16_384 }]);
    assert.equal(f.last().sections.find(section => section.label === importLabel).initial, "Été");
    assert.equal(f.last().sections.find(section => section.title === "Nom d’affichage").text, "Élodie 🌙");
    assert.equal(f.writes.length, 0);
    assert.ok(named.every(byte => byte === 0));
    f.submit(importLabel, "Été retrouvé");
    await setImmediate();
    assert.deepEqual(JSON.parse(f.storage.get(storeKey)), {
        version: 1, accountId: account, presets: [{ name: "Été retrouvé", savedAt: started,
            profile: { globalName: "Élodie 🌙", avatarHash: avatar, bannerHash: banner, accentColor: 0x6bb2f1 } }]
    });

    const later = "2026-12-11T13:00:00.000Z";
    await f.pick(backup({
        version: 1, source: "sunbird-current-user-cache", accountId: account, exportedAt: later,
        profile: { globalName: "Élodie", avatarHash: null }
    }));
    assert.equal(f.last().sections.find(section => section.label === importLabel).initial, "Profil importé");
    assert.equal(f.last().sections.find(section => section.title === "Empreinte de l’avatar").text, "Absent");
    f.submit(importLabel, "Profil importé");
    await setImmediate();
    assert.deepEqual(JSON.parse(f.storage.get(storeKey)).presets[0], {
        name: "Profil importé", savedAt: Date.parse(later), profile: { globalName: "Élodie", avatarHash: null }
    });
    assert.deepEqual(f.confirmations, []);
});

test("rejects foreign, incompatible, oversized and sensitive profile imports without storing or displaying them", async () => {
    const f = fixture();
    f.manage();
    await setImmediate();
    const list = f.last();
    const invalid = [
        new Uint8Array([0xc3, 0x28]),
        new Uint8Array(16_385).fill(0x20),
        backup({ ...exportedProfile, accountId: alternate }),
        backup({ ...exportedProfile, version: 2 }),
        backup({ ...exportedProfile, name: "  Import non canonique  " }),
        backup({ ...exportedProfile, exportedAt: "2026-12-11T12:00:00Z" }),
        backup({ ...exportedProfile, secret: "Extra field" }),
        backup({ ...exportedProfile, profile: { ...exportedProfile.profile, email: "private@example.invalid" } }),
        backup({ ...exportedProfile, profile: { ...exportedProfile.profile, avatarHash: "https://example.invalid/avatar.png" } }),
        backup({ ...exportedProfile, profile: { globalName: null, avatarHash: null } }),
        backup([{ id: "local-preset", name: "Legacy", timestamp: started, bio: "Legacy data" }])
    ];
    for (const file of invalid) {
        await f.pick(file);
        assert.ok(file.every(byte => byte === 0));
        assert.equal(f.last(), list);
        assert.match(f.notices.at(-1), /sauvegarde Sunbird valide/);
    }
    assert.equal(f.writes.length, 0);
    assert.equal(f.confirmations.length, 0);
    const notices = f.notices.length;
    await f.pick(null);
    assert.equal(f.notices.length, notices);
});

test("import is revoked on user dismissal, account changes and cache mismatch after the picker", async () => {
    const f = fixture();
    f.manage();
    await setImmediate();
    let resolve = f.pausePick();
    f.click("Importer un profil");
    const dismissed = f.last();
    dismissed.onClose();
    assert.ok(dismissed.revoked);
    f.manage();
    await setImmediate();
    const resumed = f.last();
    f.click("Importer un profil");
    assert.equal(f.picks.length, 1, "do not open another dialog while the revoked picker resolves");
    const stale = backup();
    resolve(stale);
    await setImmediate();
    assert.equal(f.last(), resumed);
    assert.ok(stale.every(byte => byte === 0));

    resolve = f.pausePick();
    f.click("Importer un profil");
    f.setCache({ ...profile, id: alternate });
    resolve(backup());
    await setImmediate();
    assert.equal(f.last(), resumed);
    assert.match(f.notices.at(-1), /compte Discord actif/);

    f.setCache(profile);
    resolve = f.pausePick();
    f.click("Importer un profil");
    f.switchTo(alternate);
    f.switchTo(account);
    resolve(backup());
    await setImmediate();
    assert.equal(f.last(), resumed);
    assert.ok(resumed.revoked);
    assert.equal(f.writes.length, 0);
});

test("an import overwrite requires approval and preserves changes made during confirmation", async () => {
    const f = fixture();
    f.manage();
    await setImmediate();
    await f.save("Profil original");
    await f.pick(backup());
    const review = f.last();
    f.submit(importLabel, "profil original");
    assert.match(f.confirmations.at(-1).text, /Remplacer la sauvegarde locale « Profil original »/);
    assert.equal(f.writes.length, 1);
    f.confirmations.at(-1).resolve(1);
    await setImmediate();
    assert.equal(f.last(), review);
    assert.equal(f.writes.length, 1);

    f.submit(importLabel, "Profil original");
    const concurrent = JSON.parse(f.storage.get(storeKey));
    concurrent.presets[0].profile.globalName = "Modifié ailleurs";
    f.storage.set(storeKey, JSON.stringify(concurrent));
    f.confirmations.at(-1).resolve(0);
    await setImmediate();
    assert.equal(f.writes.length, 1);
    assert.match(f.notices.at(-1), /ont changé/);
    assert.deepEqual(JSON.parse(f.storage.get(storeKey)), concurrent);

    await f.pick(backup());
    f.submit(importLabel, "Profil original");
    f.confirmations.at(-1).resolve(0);
    await setImmediate();
    assert.equal(f.writes.length, 2);
    assert.deepEqual(JSON.parse(f.storage.get(storeKey)).presets, [
        { name: "Profil original", savedAt: started, profile: exportedProfile.profile }
    ]);

    await f.pick(backup());
    f.submit(importLabel, "Profil original");
    const abandoned = f.confirmations.at(-1);
    f.last().onClose();
    abandoned.resolve(0);
    await setImmediate();
    assert.equal(f.writes.length, 2);
});

test("exports verified avatar and banner bytes only after native confirmation on a capable host", async () => {
    const f = fixture({ imageReads: true, bannerBytes: true });
    f.manage();
    await setImmediate();
    f.click(imagesLabel);
    await setImmediate();
    assert.match(f.confirmations[0].text, /avatar et bannière/u);
    assert.deepEqual(f.fetches, []);
    assert.deepEqual(f.offers, []);
    f.confirmations[0].resolve(0);
    await setImmediate();
    assert.deepEqual(f.fetches, [
        { url: "https://cdn.discordapp.com/avatars/" + account + "/" + avatar + ".png?size=1024", options: { maxBytes: 7 * 1024 * 1024 } },
        { url: "https://cdn.discordapp.com/banners/" + account + "/" + banner + ".gif?size=1024", options: { maxBytes: 7 * 1024 * 1024 - png.length } }
    ]);
    const result = f.offers[0];
    assert.equal(result.filename, "midnightcord-profil-2026-12-11.zip");
    const archive = unzipSync(result.bytes);
    assert.deepEqual(Object.keys(archive).sort(), ["avatar.png", "banniere.gif", "profil.json"]);
    assert.deepEqual(Buffer.from(archive["avatar.png"]), png);
    assert.deepEqual(Buffer.from(archive["banniere.gif"]), gif);
    assert.deepEqual(JSON.parse(Buffer.from(archive["profil.json"]).toString("utf8")), {
        source: "sunbird-current-user-cache", version: 1, accountId: account, exportedAt: timestamp,
        profile: { globalName: profile.global_name, avatarHash: avatar, bannerHash: banner, accentColor: profile.accent_color }
    });
    assert.ok(f.bodies.every(body => body.every(byte => byte === 0)));
    assert.ok(result.data.every(byte => byte === 0));
    assert.deepEqual(f.writes, []);
});

test("exports an explicitly approved archive that can be imported by ProfileSets", async () => {
    const f = fixture({ imageReads: true, bannerBytes: true });
    f.manage();
    await setImmediate();
    f.click(restorableLabel);
    await setImmediate();
    assert.match(f.confirmations[0].text, /190 Kio/u);
    assert.deepEqual(f.fetches, []);
    f.confirmations[0].resolve(0);
    await setImmediate();
    assert.deepEqual(f.fetches.map(({ url, options }) => [url, options.maxBytes]), [
        ["https://cdn.discordapp.com/avatars/" + account + "/" + avatar + ".png?size=128", maxProfileSetsImageBytes],
        ["https://cdn.discordapp.com/banners/" + account + "/" + banner + ".gif?size=128", maxProfileSetsImageBytes]
    ]);
    assert.equal(f.offers[0].filename, "midnightcord-images-profil-2026-12-11.zip");
    const preset = parseProfileSetsArchive(f.offers[0].bytes, account);
    assert.equal(preset?.avatar, "data:image/png;base64," + png.toString("base64"));
    assert.equal(preset?.banner, "data:image/gif;base64," + gif.toString("base64"));
    assert.ok(f.bodies.every(body => body.every(byte => byte === 0)));
});

test("does not export an archive for ProfileSets if an image exceeds the scoped restore budget", async () => {
    const body = new Uint8Array(maxProfileSetsImageBytes + 1).fill(7);
    const f = fixture({ imageReads: true, imageReply: () => ({ status: 200, body }) });
    f.manage();
    await setImmediate();
    f.click(restorableLabel);
    await setImmediate();
    f.confirmations[0].resolve(0);
    await setImmediate();
    assert.deepEqual(f.offers, []);
    assert.ok(body.every(byte => byte === 0));
});

test("older byte hosts export only avatar data, and hosts without revocable close hide media export", async () => {
    const f = fixture({ imageReads: true });
    f.manage();
    await setImmediate();
    f.click(avatarLabel);
    await setImmediate();
    assert.doesNotMatch(f.confirmations[0].text, /bannière/u);
    f.confirmations[0].resolve(0);
    await setImmediate();
    assert.equal(f.fetches.length, 1);
    assert.deepEqual(Object.keys(unzipSync(f.offers[0].bytes)).sort(), ["avatar.png", "profil.json"]);
    for (const options of [{ imageReads: true, nativeClose: false }, { imageReads: false, bannerBytes: true }]) {
        const unsupported = fixture(options);
        unsupported.manage();
        await setImmediate();
        const actions = unsupported.last().sections.flatMap(section => section.buttons ?? []);
        assert.ok(actions.every(action => ![avatarLabel, imagesLabel, restorableLabel].includes(action.label)));
    }
});

test("banner-only export and malicious or missing media metadata never turn into arbitrary URLs", async () => {
    const f = fixture({ imageReads: true, bannerBytes: true });
    f.setCache({ ...profile, avatar: "https://evil.invalid/path" });
    f.manage();
    await setImmediate();
    f.click(imagesLabel);
    await setImmediate();
    assert.doesNotMatch(f.confirmations[0].text, /avatar/u);
    f.confirmations[0].resolve(0);
    await setImmediate();
    assert.equal(f.fetches.length, 1);
    assert.match(f.fetches[0].url, /^https:\/\/cdn\.discordapp\.com\/banners\//u);
    assert.deepEqual(Object.keys(unzipSync(f.offers[0].bytes)).sort(), ["banniere.gif", "profil.json"]);

    const missing = fixture({ imageReads: true });
    missing.setCache({ ...profile, avatar: null });
    missing.manage();
    await setImmediate();
    missing.click(avatarLabel);
    await setImmediate();
    assert.deepEqual(missing.confirmations, []);
    assert.deepEqual(missing.fetches, []);
    assert.deepEqual(missing.offers, []);
});

test("the avatar consent does not survive account changes, settings changes or dismissal", async () => {
    for (const invalidate of [f => f.switchTo(alternate), f => f.setEnabled(false), f => f.last().onClose()]) {
        const f = fixture({ imageReads: true });
        f.manage();
        await setImmediate();
        f.click(avatarLabel);
        await setImmediate();
        invalidate(f);
        f.confirmations[0].resolve(0);
        await setImmediate();
        assert.deepEqual(f.fetches, []);
        assert.deepEqual(f.offers, []);
    }
});

test("late images are erased on account switch and a changed snapshot never reaches the file picker", async () => {
    for (const invalidate of [f => f.switchTo(alternate), f => f.setCache({ ...profile, global_name: "Mis à jour" })]) {
        const f = fixture({ imageReads: true });
        f.manage();
        await setImmediate();
        f.click(avatarLabel);
        await setImmediate();
        const finish = f.pauseImage();
        f.confirmations[0].resolve(0);
        await setImmediate();
        assert.equal(f.fetches.length, 1);
        invalidate(f);
        finish();
        await setImmediate();
        assert.deepEqual(f.offers, []);
        assert.equal(f.bodies.length, 1);
        assert.ok(f.bodies[0].every(byte => byte === 0));
    }
});

test("fails the whole archive when a required asset is refused, malformed, or exceeds the shared budget", async () => {
    for (const imageReply of [
        url => url.includes("/avatars/") ? { status: 200, body: new Uint8Array(png) } : { status: 404, body: Uint8Array.of(7) },
        url => url.includes("/avatars/") ? { status: 200, body: new Uint8Array(gif) } : { status: 200, body: new Uint8Array(gif) },
        (_url, { maxBytes }) => ({ status: 200, body: new Uint8Array(maxBytes + 1).fill(1) })
    ]) {
        const f = fixture({ imageReads: true, bannerBytes: true, imageReply });
        f.manage();
        await setImmediate();
        f.click(imagesLabel);
        await setImmediate();
        f.confirmations[0].resolve(0);
        await setImmediate();
        assert.deepEqual(f.offers, []);
        assert.ok(f.bodies.length > 0);
        assert.ok(f.bodies.every(body => body.every(byte => byte === 0)));
    }
});
