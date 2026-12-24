/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { parseProfileSetsArchive } from "../profile-sets-archive.mts";
import { maxProfileSetsFileBytes, maxProfileSetsImageBytes, parseProfileSetsImport } from "../profile-sets-import.mts";
import { registerProfileSets } from "../profile-sets.mts";
import { profileMediaArchive } from "../save-profile-media.mts";

const A = "123456789012345678";
const B = "223456789012345678";
const guildId = "323456789012345678";
const otherGuild = "423456789012345678";
const channelId = "523456789012345678";
const otherChannel = "623456789012345678";
const prefix = "midnightcord.profile-images.v1:";
const guildKey = (owner = A, guild = guildId) => "midnightcord.server-profiles.v1:" + owner + ":" + guild;
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=";
const image = { name: "Jour", avatar: png, banner: png };
const pngBytes = () => Uint8Array.from(Buffer.from(png.split(",")[1], "base64"));
const gif = "data:image/gif;base64,R0lGODlhAQABAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAAIBAABBAQAIfkEAQoAAQAsAAAAAAEAAQCBAAD/AAAAAAAAAAAACAQAAQQEADs=";
const gifBytes = () => Uint8Array.from(Buffer.from(gif.split(",")[1], "base64"));
const mediaName = "Images du 11 déc. 2026 à 10h30m00s UTC";
const mediaArchive = (account = A) => profileMediaArchive(account, {
    avatarHash: "a".repeat(32), bannerHash: "a_" + "b".repeat(32)
}, "2026-12-11T10:30:00.000Z", true, async url => ({
    status: 200, body: url.includes("/avatars/") ? pngBytes() : gifBytes()
}), () => true, async () => {});
const file = value => new TextEncoder().encode(JSON.stringify(value));
const exportClassic = file([{ name: "Jour", avatarDataUrl: png, bannerDataUrl: png, bio: "fixture-ignored" }]);
const tick = () => new Promise(resolve => setImmediate(resolve));
const profile = (account, fields = {}, status = 200) =>
    ({ status, ok: status === 200, text: () => JSON.stringify({ id: account, avatar: "a".repeat(32), banner: null, ...fields }) });
const member = (account, fields = {}, status = 200) => ({ status, ok: status === 200, text: () => JSON.stringify({
    user: { id: account }, guild_id: guildId, roles: [], nick: "Pseudo actuel", bio: "Bio actuelle", avatar: null, banner: null, ...fields
}) });

function fixture(options = {}) {
    const clipboard = [];
    const pages = [], choices = [], notices = [], gets = [], patches = [], guildPatches = [], writes = [], files = [], exports = [], downloads = [];
    const storage = options.storage ?? new Map();
    let actor = A, guild, visibleChannel = options.channel, define, onSwitch, dispose;
    let read = account => profile(account);
    let update = (account, body) => profile(account, {
        ...(Object.hasOwn(body, "avatar") && { avatar: "b".repeat(32) }),
        ...(Object.hasOwn(body, "banner") && { banner: "c".repeat(32) })
    });
    let updateGuild = () => ({ status: 200, ok: true, text() { return "{}"; } });
    let localFile = () => exportClassic.slice();
    let offer = () => "saved";
    let download = () => ({ status: 200, body: pngBytes() });
    const host = {
        storage: {
            get(key) { return storage.get(key); },
            set(key, data) {
                const cloned = structuredClone(data);
                writes.push([key, cloned]);
                storage.set(key, cloned);
            }
        },
        discord: options.stock ? {
            foregroundUser() { return actor; },
            get() { assert.fail("Unscoped Discord reads must not replace the foreground APIs"); },
            patch() { assert.fail("Unscoped Discord writes must not replace the foreground APIs"); }
        } : {
            async getForForeground(account, route) {
                gets.push([account, route]);
                return read(account, route);
            },
            ...(options.canPatch && { canPatchForForeground: options.canPatch }),
            ...(options.scopedGuildPatch && { async patchGuildProfileForForeground(account, server, selectedChannel, body) {
                guildPatches.push([account, server, selectedChannel, body]);
                return updateGuild(account, server, selectedChannel, body);
            } }),
            async patchForForeground(account, route, body) {
                patches.push([account, route, body]);
                return update(account, body, route);
            }
        },
        ...(options.canCapture && { async fetchBytes(url, limits) {
            const result = await download(url, limits);
            downloads.push({ url, limits, bytes: result.body });
            return result;
        } }),
        ...(options.canCaptureBanner && { supportsDiscordBannerBytes: true }),
        settings: { define(schema) { define = schema; } },
        ui: {
            ...(options.canCopy && { copy(text) { clipboard.push(text); } }),
            ...(!options.stock && { currentPlace: () => ({ currentUserId: actor, guildId: guild, channelId: visibleChannel }) }),
            supportsRevocablePageOnClose: true,
            ...((options.canRename || options.canCapture) && options.supportsNameInput !== false && { supportsRevocablePageInput: true }),
            ...(options.canExport && { async offerFileDownload(file) {
                exports.push({ name: file.filename, copy: file.data.slice(), bytes: file.data });
                return offer();
            } }),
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
        module, save: storage, pages, choices, gets, patches, guildPatches, writes, files, exports, downloads, notices, button, host,
        clipboard,
        get settings() { return define; },
        open() { define.profileSetsOpen.onPress(); },
        openServer(id) { guild = id; define.profileSetsServerOpen.onPress(); },
        viewGuild(id) { guild = id; },
        viewChannel(id) { visibleChannel = id; },
        async press(label) { button(label).onPress(); await tick(); },
        async answer(choice) { choices.at(-1).resolve(choice); await tick(); },
        move(id, signal = true) { actor = id; if (signal) onSwitch(id); },
        unload() { dispose(); },
        onGet(fn) { read = fn; },
        onPatch(fn) { update = fn; },
        onGuildPatch(fn) { updateGuild = fn; },
        onFile(fn) { localFile = fn; },
        onOffer(fn) { offer = fn; },
        onDownload(fn) { download = fn; },
        field() {
            const field = pages.at(-1)?.sections.find(section => section.type === "input");
            assert.ok(field, "expected a native field for renaming the profile");
            return field;
        }

    };
}

test("Classic text-only global presets are reviewed, never stored, and copied only for the current account", async () => {
    const f = fixture({ canCopy: true });
    const classic = file([
        { name: "Serveur", guildId, globalName: "Local" },
        { name: "Jour", globalName: "Clair", bio: "Ligne 1\nLigne 2", customStatus: { text: "En pause" }, pronouns: "mal\u202ein" }
    ]);
    f.onFile(() => classic);
    f.open();
    await f.press("Reprendre les textes d’un profil Classic");
    assert.ok(classic.every(byte => byte === 0));
    assert.deepEqual(f.clipboard, []);
    await f.press("Copier · Nom affiché");
    await f.press("Copier · Bio");
    const stale = f.button("Copier · Statut personnalisé");
    stale.onPress();
    f.move(B);
    stale.onPress();
    assert.deepEqual(f.clipboard, ["Clair", "Ligne 1\nLigne 2", "En pause"]);
    assert.deepEqual([...f.writes, ...f.gets, ...f.patches, ...f.guildPatches], []);
});

test("native server settings capture my own nickname and bio without touching my global profile", async () => {
    const f = fixture({ canCapture: true });
    f.openServer(undefined);
    assert.deepEqual(f.pages, []);
    f.onGet(account => member(account));
    f.openServer(guildId);
    assert.equal(f.pages.at(-1).title, "Profils du serveur actuel");
    assert.deepEqual(f.gets, []);
    await f.press("Enregistrer mon pseudo et ma bio");
    f.field().onSubmit("Pour le staff");
    await tick();
    assert.deepEqual(f.gets, [[A, "/users/@me/guilds/" + guildId + "/member"]]);
    assert.deepEqual(f.save.get(guildKey()), [{ name: "Pour le staff", nick: "Pseudo actuel", bio: "Bio actuelle" }]);
    assert.equal(f.save.get(prefix + A), undefined);
    assert.deepEqual(f.patches, []);
    f.openServer(otherGuild);
    assert.equal(f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).some(button => button.label === "Pour le staff"), false);
    f.move(B);
    assert.equal(f.pages.at(-1).revoked, true);
    f.openServer(guildId);
    assert.equal(f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).some(button => button.label === "Pour le staff"), false);
});

test("imports and exports the Classic server format then applies the exact selected fields only after confirmation", async () => {
    const f = fixture({ canExport: true });
    const classic = file([{ name: "Soir", globalName: "Pseudo de nuit", bio: "Bio de nuit\nDeuxième ligne", avatarDataUrl: png,
        bannerDataUrl: null, pronouns: "n’est pas importé" }, { name: "Sans image", globalName: "Un autre pseudo", bio: "" }]);
    f.onFile(() => classic);
    f.onGet(account => member(account));
    f.onPatch((account, body) => member(account, { ...body, avatar: "a".repeat(32) }));
    f.openServer(guildId);
    await f.press("Importer des profils serveur Classic");
    assert.deepEqual(f.gets, []);
    assert.deepEqual(f.patches, []);
    assert.deepEqual(f.writes, []);
    assert.match(f.choices[0].text, new RegExp(guildId));
    assert.ok(classic.every(byte => byte === 0));
    await f.answer(0);
    assert.deepEqual(f.save.get(guildKey()), [
        { name: "Soir", nick: "Pseudo de nuit", bio: "Bio de nuit\nDeuxième ligne", avatar: png },
        { name: "Sans image", nick: "Un autre pseudo" }
    ]);
    await f.press("Exporter les profils de ce serveur");
    const exported = f.exports[0];
    assert.equal(exported.name, "profile-presets-server.json");
    assert.deepEqual(JSON.parse(new TextDecoder().decode(exported.copy)), [
        { name: "Soir", globalName: "Pseudo de nuit", bio: "Bio de nuit\nDeuxième ligne", avatarDataUrl: png },
        { name: "Sans image", globalName: "Un autre pseudo" }
    ]);
    assert.ok(exported.bytes.every(byte => byte === 0));
    await f.press("Soir");
    await f.press("Appliquer tous les champs");
    assert.deepEqual(f.patches, []);
    assert.match(f.choices.at(-1).text, /Pseudo, Bio, Avatar/u);
    await f.answer(0);
    assert.deepEqual(f.gets, Array(2).fill([A, "/users/@me/guilds/" + guildId + "/member"]));
    assert.deepEqual(f.patches, [[A, "/guilds/" + guildId + "/members/@me", {
        nick: "Pseudo de nuit", bio: "Bio de nuit\nDeuxième ligne", avatar: png
    }]]);
    assert.match(f.notices.at(-1), /mis à jour/u);
});

test("an SDK limited to global profile images keeps server presets local", async () => {
    const f = fixture({
        canPatch: route => route === "/users/@me",
        canExport: true,
        storage: new Map([[prefix + A, [image]], [guildKey(), [{ name: "Local", nick: "Pseudo" }]]])
    });
    f.openServer(guildId);
    await f.press("Exporter les profils de ce serveur");
    assert.equal(f.exports.length, 1);
    await f.press("Local");
    const actions = f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).map(button => button.label);
    assert.deepEqual(actions, ["Retirer ce profil", "Retour"]);
    assert.deepEqual(f.gets, []);
    assert.deepEqual(f.patches, []);
    f.open();
    await f.press("Jour");
    await f.press("Appliquer l’avatar");
    assert.deepEqual(f.patches, []);
    await f.answer(0);
    assert.deepEqual(f.patches, [[A, "/users/@me", { avatar: png }]]);
});

test("stale server profiles and a changed account or guild prevent applying an already confirmed preset", async t => {
    for (const change of ["guild", "account", "member", "preset", "unverified"]) await t.test(change, async () => {
        const preset = { name: "Test", bio: "Présentation à appliquer" };
        const f = fixture({ storage: new Map([[guildKey(), [preset]]]) });
        f.onGet(account => member(account));
        f.openServer(guildId);
        await f.press("Test");
        await f.press("Appliquer · Bio");
        assert.deepEqual(f.patches, []);
        if (change === "guild") f.viewGuild(otherGuild);
        else if (change === "account") f.move(B);
        else if (change === "member") f.onGet(account => member(account, { bio: "Autre bio" }));
        else if (change === "preset") f.save.set(guildKey(), [{ ...preset, bio: "Autre modèle" }]);
        else f.onGet(() => member(B));
        await f.answer(0);
        assert.deepEqual(f.patches, []);
    });
});

test("the native guild adapter binds the selected channel and confirms the image and text with a follow-up read", async () => {
    const preset = { name: "Test", nick: "Pseudo choisi", bio: "Présentation", avatar: png, banner: gif };
    const f = fixture({ storage: new Map([[guildKey(), [preset]]]), scopedGuildPatch: true,
        channel: channelId, canPatch: route => route === "/users/@me" });
    let applied = false;
    f.onGet(account => member(account, applied ? { nick: preset.nick, bio: preset.bio, avatar: "b".repeat(32), banner: "a_" + "c".repeat(32) } : {}));
    f.onGuildPatch(() => {
        applied = true;
        return { status: 200, ok: true, text() { assert.fail("PATCH does not establish the final profile projection"); } };
    });
    f.openServer(guildId);
    await f.press("Test");
    await f.press("Appliquer tous les champs");
    assert.deepEqual(f.guildPatches, []);
    await f.answer(0);
    const { name, ...body } = preset;
    assert.deepEqual(f.guildPatches, [[A, guildId, channelId, body]]);
    assert.deepEqual(f.patches, []);
    assert.deepEqual(f.gets, Array(3).fill([A, "/users/@me/guilds/" + guildId + "/member"]));
    assert.match(f.notices.at(-1), /mis à jour/u);
});

test("a scoped guild write stays in the reviewed channel and requires a verified result", async t => {
    for (const change of ["no channel", "before confirmation", "after dispatch", "unchanged", "rate limited"]) await t.test(change, async () => {
        const f = fixture({ storage: new Map([[guildKey(), [{ name: "Test", nick: "Nouveau pseudo" }]]]), scopedGuildPatch: true,
            channel: change === "no channel" ? undefined : channelId, canPatch: route => route === "/users/@me" });
        f.onGet(account => member(account));
        f.openServer(guildId);
        await f.press("Test");
        if (change === "no channel") {
            assert.ok(!f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).some(button => button.label.startsWith("Appliquer")));
            return;
        }
        await f.press("Appliquer · Pseudo");
        const dispatched = Promise.withResolvers();
        if (change === "before confirmation") f.viewChannel(otherChannel);
        if (change === "after dispatch") f.onGuildPatch(() => dispatched.promise);
        if (change === "rate limited") f.onGuildPatch(() => ({ status: 429, ok: false, text: () => "{}" }));
        await f.answer(0);
        if (change === "before confirmation") {
            assert.deepEqual(f.guildPatches, []);
            assert.equal(f.gets.length, 1);
            return;
        }
        assert.equal(f.guildPatches.length, 1);
        if (change === "after dispatch") {
            f.viewChannel(otherChannel);
            dispatched.resolve({ status: 200, ok: true, text: () => "{}" });
            await tick();
            assert.deepEqual(f.notices, []);
        }
        if (change === "unchanged") assert.match(f.notices.at(-1), /n’a pas confirmé la mise à jour/u);
        if (change === "rate limited") assert.match(f.notices.at(-1), /Discord limite/u);
        assert.equal(f.gets.length, change === "unchanged" ? 3 : 2);
    });
});

test("server profile updates require a field confirmed by Discord and a changed hash for an imported image", async () => {
    const f = fixture({ storage: new Map([[guildKey(), [{ name: "Test", bio: "Présentation", avatar: png }]]]) });
    const currentAvatar = "b".repeat(32);
    f.onGet(account => member(account, { bio: undefined, avatar: currentAvatar }));
    f.onPatch(account => member(account, { avatar: currentAvatar }));
    f.openServer(guildId);
    await f.press("Test");
    await f.press("Appliquer · Bio");
    assert.deepEqual(f.choices, []);
    assert.deepEqual(f.patches, []);
    assert.match(f.notices.at(-1), /n’a pas confirmé ton profil/u);
    await f.press("Appliquer · Avatar");
    await f.answer(0);
    assert.equal(f.patches.length, 1);
    assert.match(f.notices.at(-1), /n’a pas confirmé la mise à jour/u);
});

test("imports a SaveProfile media archive into the native image presets before a separate explicit apply", async () => {
    const f = fixture({ storage: new Map([[prefix + A, [image]]]) });
    const archive = await mediaArchive();
    assert.ok(archive instanceof Uint8Array);
    f.onFile(() => archive);
    f.open();
    await f.press("Importer une archive SaveProfile");
    assert.match(f.choices[0].text, /Images du 11 déc\. 2026/u);
    assert.deepEqual(f.choices[0].options, ["Importer", "Annuler"]);
    assert.deepEqual(f.gets, []);
    assert.deepEqual(f.patches, []);
    assert.deepEqual(f.writes, []);
    assert.ok(archive.every(byte => byte === 0));
    await f.answer(0);
    assert.deepEqual(f.save.get(prefix + A), [image, { name: mediaName, avatar: png, banner: gif }]);
    await f.press(mediaName);
    await f.press("Appliquer la bannière");
    await f.answer(0);
    assert.deepEqual(f.patches, [[A, "/users/@me", { banner: gif }]]);
});

test("rejects foreign, truncated and corrupted SaveProfile archives", async () => {
    const archive = await mediaArchive();
    assert.deepEqual(parseProfileSetsArchive(archive, A), { name: mediaName, avatar: png, banner: gif });
    assert.equal(parseProfileSetsArchive(archive, B), undefined);
    assert.equal(parseProfileSetsArchive(archive.subarray(0, -1), A), undefined);
    const damaged = archive.slice();
    damaged[45] ^= 1;
    assert.equal(parseProfileSetsArchive(damaged, A), undefined);
    const f = fixture();
    const foreign = await mediaArchive(B);
    f.onFile(() => foreign);
    f.open();
    await f.press("Importer une archive SaveProfile");
    assert.deepEqual(f.choices, []);
    assert.deepEqual(f.gets, []);
    assert.deepEqual(f.writes, []);
    assert.ok(foreign.every(byte => byte === 0));
});

test("requires explicit replacement when an archive uses an existing name and invalidates import on account change", async () => {
    const stored = [{ ...image, name: mediaName }];
    const f = fixture({ storage: new Map([[prefix + A, stored]]) });
    f.onFile(() => mediaArchive());
    f.open();
    await f.press("Importer une archive SaveProfile");
    assert.deepEqual(f.choices[0].options, ["Remplacer ce profil", "Annuler"]);
    f.move(B);
    await f.answer(0);
    assert.deepEqual(f.save.get(prefix + A), stored);
    assert.deepEqual(f.writes, []);
});

async function startCapture(f, name = "Profil actuel") {
    f.open();
    await f.press("Enregistrer mes images actuelles");
    const field = f.field();
    assert.equal(field.label, "Nom du profil à enregistrer");
    field.onSubmit(name);
    await tick();
}

test("saves selected verified profile images locally after confirming the capture, with no profile mutation", async () => {
    const f = fixture({ canCapture: true, canCaptureBanner: true });
    const bannerHash = "a_" + "b".repeat(32);
    f.onGet(account => profile(account, { banner: bannerHash, email: "NE DOIT PAS ÊTRE SAUVEGARDÉ" }));
    f.onDownload(url => ({ status: 200, body: url.includes("/avatars/") ? pngBytes() : gifBytes() }));
    await startCapture(f);
    assert.deepEqual(f.gets, [[A, "/users/@me"]]);
    assert.deepEqual(f.downloads, []);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.choices[0].options, ["Enregistrer l’avatar et la bannière", "Enregistrer l’avatar", "Enregistrer la bannière", "Annuler"]);
    await f.answer(0);
    assert.deepEqual(f.gets, Array.from({ length: 3 }, () => [A, "/users/@me"]));
    assert.deepEqual(f.downloads.map(({ url, limits }) => [url, limits.maxBytes]), [
        [`https://cdn.discordapp.com/avatars/${A}/${"a".repeat(32)}.png?size=256`, maxProfileSetsImageBytes],
        [`https://cdn.discordapp.com/banners/${A}/${bannerHash}.gif?size=512`, maxProfileSetsImageBytes]
    ]);
    assert.ok(f.downloads.every(({ bytes }) => bytes.every(byte => byte === 0)));
    assert.deepEqual(f.save.get(prefix + A), [{ name: "Profil actuel", avatar: png, banner: gif }]);
    assert.deepEqual(f.patches, []);
    assert.match(f.notices.at(-1), /enregistrées sur cet appareil/u);
});

test("refreshes only the chosen image of an existing profile, even without the native text-input capability", async () => {
    const neighbor = { name: "Nuit", avatar: gif };
    const storage = new Map([[prefix + A, [image, neighbor]], [prefix + B, [neighbor]]]);
    const f = fixture({ storage, canCapture: true, canCaptureBanner: true, supportsNameInput: false });
    f.onGet(id => profile(id, { banner: "a_" + "b".repeat(32) }));
    f.onDownload(url => {
        assert.match(url, /\/banners\/123456789012345678\/a_b{32}\.gif\?size=512$/u);
        return { status: 200, body: gifBytes() };
    });
    f.open();
    assert.ok(!f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).some(item => item.label === "Enregistrer mes images actuelles"));
    await f.press("Jour");
    await f.press("Actualiser depuis mon profil Discord");
    assert.deepEqual(f.choices[0].options, ["Actualiser l’avatar et la bannière", "Actualiser l’avatar", "Actualiser la bannière", "Annuler"]);
    assert.equal(f.writes.length, 0);
    await f.answer(2);
    assert.deepEqual(f.save.get(prefix + A), [{ ...image, banner: gif }, neighbor]);
    assert.deepEqual(f.save.get(prefix + B), [neighbor]);
    assert.deepEqual(f.patches, []);
    assert.ok(f.downloads[0].bytes.every(byte => byte === 0));
    assert.equal(f.pages.at(-1).title, "Jour");
});

test("retains another preset edit made during a refresh and clears the downloaded bytes", async () => {
    const f = fixture({ storage: new Map([[prefix + A, [image]]]), canCapture: true });
    const loading = Promise.withResolvers();
    const bytes = pngBytes();
    f.onDownload(() => loading.promise);
    f.open();
    await f.press("Jour");
    await f.press("Actualiser depuis mon profil Discord");
    await f.answer(0);
    const updated = { ...image, banner: gif };
    f.save.set(prefix + A, [updated]);
    loading.resolve({ status: 200, body: bytes });
    await tick();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.save.get(prefix + A), [updated]);
    assert.ok(bytes.every(byte => byte === 0));
    assert.match(f.notices.at(-1), /profil enregistré a changé/u);
});

test("keeps capture optional and rejects foreign owners, invalid hashes, duplicate names and cancellation", async () => {
    const stable = fixture({ canRename: true });
    stable.open();
    assert.equal(stable.pages.at(-1).sections.flatMap(section => section.buttons ?? [])
        .some(button => button.label === "Enregistrer mes images actuelles"), false);
    const duplicate = fixture({ canCapture: true, storage: new Map([[prefix + A, [image]]]) });
    await startCapture(duplicate, "jour");
    assert.match(duplicate.notices.at(-1), /déjà ce nom/u);
    assert.deepEqual(duplicate.gets, []);

    for (const get of [
        () => profile(B),
        account => profile(account, { avatar: "https://example.test/other.png", banner: "b".repeat(32) })
    ]) {
        const f = fixture({ canCapture: true });
        f.onGet(get);
        await startCapture(f);
        assert.deepEqual(f.choices, []);
        assert.deepEqual(f.downloads, []);
        assert.deepEqual(f.writes, []);
    }

    const supported = fixture({ canCapture: true });
    supported.onGet(account => profile(account, { banner: "b".repeat(32) }));
    await startCapture(supported);
    assert.deepEqual(supported.choices[0].options, ["Enregistrer l’avatar", "Annuler"]);
    await supported.answer(1);
    assert.deepEqual(supported.downloads, []);
    assert.deepEqual(supported.writes, []);
});

test("refuses a changed profile during confirmation or downloads, and wipes any stale image bytes", async () => {
    const before = fixture({ canCapture: true });
    await startCapture(before);
    before.onGet(account => profile(account, { avatar: "c".repeat(32) }));
    await before.answer(0);
    assert.deepEqual(before.downloads, []);
    assert.deepEqual(before.writes, []);

    const after = fixture({ canCapture: true });
    await startCapture(after);
    after.onDownload(() => {
        after.onGet(account => profile(account, { avatar: "c".repeat(32) }));
        return { status: 200, body: pngBytes() };
    });
    await after.answer(0);
    assert.equal(after.downloads.length, 1);
    assert.ok(after.downloads[0].bytes.every(byte => byte === 0));
    assert.deepEqual(after.writes, []);

    const accountSwitch = fixture({ canCapture: true, canCaptureBanner: true });
    const deferred = Promise.withResolvers();
    accountSwitch.onGet(account => profile(account, { banner: "b".repeat(32) }));
    accountSwitch.onDownload(() => deferred.promise);
    await startCapture(accountSwitch);
    await accountSwitch.answer(0);
    accountSwitch.move(B);
    deferred.resolve({ status: 200, body: pngBytes() });
    await tick();
    assert.deepEqual(accountSwitch.gets, [[A, "/users/@me"], [A, "/users/@me"]]);
    assert.equal(accountSwitch.downloads.length, 1);
    assert.ok(accountSwitch.downloads[0].bytes.every(byte => byte === 0));
    assert.deepEqual(accountSwitch.writes, []);
});

test("never stores partial, redirected, unvalidated or conflicting captures", async () => {
    for (const secondResponse of [
        () => ({ status: 302, body: pngBytes() }),
        () => ({ status: 200, body: gifBytes() }),
        () => ({ status: 200, body: new Uint8Array(maxProfileSetsImageBytes + 1) })
    ]) {
        const f = fixture({ canCapture: true, canCaptureBanner: true });
        f.onGet(account => profile(account, { banner: "b".repeat(32) }));
        f.onDownload(url => url.includes("/avatars/") ? { status: 200, body: pngBytes() } : secondResponse());
        await startCapture(f);
        await f.answer(0);
        assert.equal(f.downloads.length, 2);
        assert.ok(f.downloads.every(({ bytes }) => bytes.every(byte => byte === 0)));
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.patches, []);
    }

    const conflicted = fixture({ canCapture: true });
    await startCapture(conflicted, "Jour");
    conflicted.onDownload(() => {
        conflicted.save.set(prefix + A, [image]);
        return { status: 200, body: pngBytes() };
    });
    await conflicted.answer(0);
    assert.deepEqual(conflicted.writes, []);
    assert.deepEqual(conflicted.save.get(prefix + A), [image]);
    assert.match(conflicted.notices.at(-1), /déjà ce nom/u);
});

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

test("applies both profile images together after one explicit confirmation", async () => {
    const f = fixture({ storage: new Map([[prefix + A, [image]]]) });
    f.open();
    await f.press("Jour");
    await f.press("Appliquer l’avatar et la bannière");
    assert.match(f.choices.at(-1).title, /avatar et la bannière/);
    assert.deepEqual(f.patches, []);
    await f.answer(0);
    assert.deepEqual(f.gets, [[A, "/users/@me"], [A, "/users/@me"]]);
    assert.deepEqual(f.patches, [[A, "/users/@me", { avatar: png, banner: png }]]);
    assert.match(f.notices.at(-1), /Avatar et bannière mis à jour/);
});

function largeGif() {
    const original = gifBytes();
    const comment = Buffer.alloc(2 + 450 * 256 + 1);
    comment.set([0x21, 0xfe]);
    for (let offset = 2; offset < comment.length - 1; offset += 256) comment[offset] = 255;
    const image = Buffer.concat([original.subarray(0, -1), comment, Buffer.from([0x3b])]);
    return "data:image/gif;base64," + image.toString("base64");
}

test("large pairs apply in two bounded writes, and report when Discord confirms only the first", async () => {
    const big = largeGif();
    const preset = { name: "Jour", avatar: big, banner: big };
    for (const [status, message] of [
        [200, /^Avatar et bannière mis à jour/],
        [429, /^Avatar mis à jour\. Discord limite/]
    ]) {
        const f = fixture({ storage: new Map([[prefix + A, [preset]]]) });
        let avatar = "a".repeat(32);
        f.onGet(account => profile(account, { avatar }));
        f.onPatch((account, body) => {
            assert.ok(JSON.stringify(body).length <= 256 * 1024);
            if (body.avatar) {
                avatar = "b".repeat(32);
                return profile(account, { avatar });
            }
            return profile(account, { avatar, banner: "c".repeat(32) }, status);
        });
        f.open();
        await f.press("Jour");
        await f.press("Appliquer l’avatar et la bannière");
        assert.match(f.choices.at(-1).text, /deux mises à jour successives/);
        assert.deepEqual(f.patches, []);
        await f.answer(0);
        assert.deepEqual(f.patches, [[A, "/users/@me", { avatar: big }], [A, "/users/@me", { banner: big }]]);
        assert.equal(f.gets.length, 3);
        assert.match(f.notices.at(-1), message);
    }
});

test("an account switch or an external profile change prevents the second large image write", async () => {
    const big = largeGif();
    const preset = { name: "Jour", avatar: big, banner: big };
    for (const switchAccount of [true, false]) {
        const f = fixture({ storage: new Map([[prefix + A, [preset]]]) });
        let changed = false;
        f.onGet(account => profile(account, changed ? { avatar: "b".repeat(32), banner: "d".repeat(32) } : {}));
        f.onPatch(account => {
            changed = true;
            if (switchAccount) f.move(B);
            return profile(account, { avatar: "b".repeat(32) });
        });
        f.open();
        await f.press("Jour");
        await f.press("Appliquer l’avatar et la bannière");
        await f.answer(0);
        assert.deepEqual(f.patches, [[A, "/users/@me", { avatar: big }]]);
        if (switchAccount) assert.deepEqual(f.notices, []);
        else assert.match(f.notices.at(-1), /^Avatar mis à jour\. Ton profil a changé/);
    }
});

test("a stale local preset cannot publish its old images", async () => {
    const f = fixture({ storage: new Map([[prefix + A, [image]]]) });
    f.open();
    await f.press("Jour");
    await f.press("Appliquer l’avatar et la bannière");
    f.save.set(prefix + A, [{ ...image, banner: gif }]);
    await f.answer(0);
    assert.deepEqual(f.patches, []);
    assert.match(f.notices.at(-1), /profil enregistré a changé/u);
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

test("imports, edits and exports image presets through the exact stock local capabilities", async () => {
    const local = { name: "Nuit", avatar: png };
    const f = fixture({ stock: true, canRename: true, canExport: true, canCapture: true,
        storage: new Map([[prefix + A, [local]], [prefix + B, [{ name: "Autre compte", banner: gif }]]]) });
    assert.ok(f.module);
    assert.deepEqual(Object.keys(f.settings), ["profileSetsOpen"]);
    f.open();
    const labels = () => f.pages.at(-1).sections.flatMap(section => section.buttons?.map(button => button.label) ?? []);
    assert.deepEqual(labels(), ["Nuit", "Importer des profils Classic", "Importer une archive SaveProfile", "Exporter les profils d’images"]);
    await f.press("Importer des profils Classic");
    assert.doesNotMatch(f.choices.at(-1).text, /appliquer/u);
    assert.deepEqual(f.writes, []);
    await f.answer(0);
    await f.press("Jour");
    assert.deepEqual(f.pages.at(-1).sections[0], { type: "text", title: "Images enregistrées", text: "Avatar\nBannière" });
    assert.ok(!labels().some(label => label.startsWith("Appliquer") || label.startsWith("Actualiser")));
    await f.press("Renommer ce profil");
    f.field().onSubmit("Aube");
    await tick();
    await f.press("Monter");
    await f.press("Retour");
    await f.press("Exporter les profils d’images");

    const saved = f.exports[0];
    assert.deepEqual(parseProfileSetsImport(saved.copy), [{ ...image, name: "Aube" }, local]);
    assert.ok(saved.bytes.every(byte => byte === 0));
    assert.deepEqual(f.save.get(prefix + B), [{ name: "Autre compte", banner: gif }]);
    assert.deepEqual(f.gets, []);
    assert.deepEqual(f.patches, []);
    assert.deepEqual(f.downloads, []);

    const restored = fixture({ stock: true });
    restored.open();
    restored.onFile(() => saved.copy.slice());
    await restored.press("Importer des profils Classic");
    await restored.answer(0);
    assert.deepEqual(restored.save.get(prefix + A), [{ ...image, name: "Aube" }, local]);
});

test("stock profile presets require a verified account and close on account switch", async () => {
    const f = fixture({ stock: true });
    f.move(null);
    f.open();
    assert.deepEqual(f.pages, []);
    assert.match(f.notices.at(-1), /Compte Discord actif/u);
    f.move(A);
    f.open();
    const initial = f.pages.at(-1);
    await f.press("Importer des profils Classic");
    f.move(B, false);
    await f.answer(0);
    assert.deepEqual(f.writes, []);
    assert.ok(f.files[0].every(byte => byte === 0));
    f.move(B);
    assert.equal(initial.revoked, true);
});

test("a profile import leaves concurrent local changes intact", async () => {
    const f = fixture({ stock: true, storage: new Map([[prefix + A, [{ name: "Nuit", avatar: png }]]]) });
    f.open();
    await f.press("Importer des profils Classic");
    const fresh = [{ name: "Profil différent", banner: gif }];
    f.save.set(prefix + A, fresh);
    await f.answer(0);
    assert.deepEqual(f.save.get(prefix + A), fresh);
    assert.deepEqual(f.writes, []);
    assert.match(f.notices.at(-1), /ont changé/u);
});

test("does not register without a verified foreground account source", () => {
    const f = fixture({ stock: true });
    const unsupported = {
        ...f.host,
        discord: {},
        settings: { define() { assert.fail("A trusted account is required for local profile storage"); } }
    };
    assert.equal(registerProfileSets(unsupported), undefined);
});

test("exports only the current account's images to a Classic JSON file that imports back unchanged", async () => {
    const second = { name: "Été", banner: png };
    const f = fixture({ canExport: true, storage: new Map([[prefix + A, [image, second]], [prefix + B, [{ name: "Privé", avatar: png }]]]) });
    f.open();
    await f.press("Exporter les profils d’images");
    assert.equal(f.exports.length, 1);
    const saved = f.exports[0];
    assert.equal(saved.name, "profile-presets-midnightcord.json");
    assert.deepEqual(JSON.parse(new TextDecoder().decode(saved.copy)), [
        { name: "Jour", avatarDataUrl: png, bannerDataUrl: png }, { name: "Été", bannerDataUrl: png }
    ]);
    assert.deepEqual(parseProfileSetsImport(saved.copy), [image, second]);
    assert.ok(saved.bytes.every(byte => byte === 0));
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.gets, []);
    assert.deepEqual(f.patches, []);
    assert.match(f.notices.at(-1), /exportés/);

    const restored = fixture();
    restored.open();
    restored.onFile(() => saved.copy.slice());
    await restored.press("Importer des profils Classic");
    await restored.answer(0);
    assert.deepEqual(restored.save.get(prefix + A), [image, second]);
});

test("serializes the native save dialog and wipes bytes after a late success or cancellation", async () => {
    const f = fixture({ canExport: true, storage: new Map([[prefix + A, [image]], [prefix + B, [image]]]) });
    const first = Promise.withResolvers();
    f.onOffer(() => first.promise);
    f.open();
    const oldAction = f.button("Exporter les profils d’images");
    await f.press("Exporter les profils d’images");
    oldAction.onPress();
    assert.equal(f.exports.length, 1);
    f.move(B);
    f.open();
    await f.press("Exporter les profils d’images");
    assert.equal(f.exports.length, 1);
    first.resolve("saved");
    await tick();
    assert.ok(f.exports[0].bytes.every(byte => byte === 0));
    assert.deepEqual(f.notices, []);
    oldAction.onPress();
    assert.equal(f.exports.length, 1);

    f.onOffer(() => "cancelled");
    await f.press("Exporter les profils d’images");
    assert.equal(f.exports.length, 2);
    assert.ok(f.exports[1].bytes.every(byte => byte === 0));
    assert.deepEqual(f.notices, []);
});

test("rejects images damaged on disk before exporting and hides tools absent from the SDK", async () => {
    const source = Buffer.from(png.split(",")[1], "base64");
    const noImageData = "data:image/png;base64," + Buffer.concat([source.subarray(0, 33), source.subarray(-12)]).toString("base64");
    const f = fixture({ canExport: true, storage: new Map([[prefix + A, [{ name: "Vide", avatar: noImageData }]]]) });
    f.open();
    await f.press("Exporter les profils d’images");
    assert.deepEqual(f.exports, []);
    assert.match(f.notices.at(-1), /ne peuvent pas être exportées/);
    const older = fixture({ storage: new Map([[prefix + A, [image]]]) });
    older.open();
    assert.equal(older.pages.at(-1).sections.flatMap(section => section.buttons ?? []).some(action => action.label.includes("Exporter")), false);
    await older.press("Jour");
    assert.equal(older.pages.at(-1).sections.flatMap(section => section.buttons ?? []).some(action => action.label.includes("Renommer")), false);
});

test("renames a profile through a validated native field while preserving media and other accounts", async () => {
    const night = { name: "Nuit", avatar: png };
    const f = fixture({ canRename: true, storage: new Map([[prefix + A, [image, night]], [prefix + B, [image]]]) });
    f.open();
    await f.press("Jour");
    await f.press("Renommer ce profil");
    assert.equal(f.field().initial, "Jour");
    assert.equal(f.field().maxLength, 64);
    f.field().onSubmit("https://example.test");
    await tick();
    assert.match(f.notices.at(-1), /nom de profil valide/);
    f.field().onSubmit("nUiT");
    await tick();
    assert.match(f.notices.at(-1), /porte déjà ce nom/);
    assert.deepEqual(f.writes, []);
    f.field().onSubmit("  E\u0301té  ");
    await tick();
    assert.deepEqual(f.save.get(prefix + A), [{ ...image, name: "Été" }, night]);
    assert.deepEqual(f.save.get(prefix + B), [image]);
    assert.deepEqual(f.gets, []);
    assert.deepEqual(f.patches, []);
    assert.equal(f.pages.at(-1).title, "Été");
});

test("renames against the precise stored selection and discards stale submissions", async () => {
    const f = fixture({ canRename: true, storage: new Map([[prefix + A, [image]], [prefix + B, [image]]]) });
    f.open();
    await f.press("Jour");
    await f.press("Renommer ce profil");
    const input = f.field();
    f.save.set(prefix + A, [{ name: "Jour", avatar: png }]);
    input.onSubmit("Soir");
    await tick();
    assert.match(f.notices.at(-1), /a changé/);
    assert.deepEqual(f.writes, []);

    const extra = { name: "Soleil", avatar: png };
    f.save.set(prefix + A, [image, extra]);
    input.onSubmit("Soir");
    await tick();
    assert.deepEqual(f.save.get(prefix + A), [{ ...image, name: "Soir" }, extra]);
    await f.press("Renommer ce profil");
    const stale = f.field();
    f.move(B, false);
    stale.onSubmit("Demain");
    await tick();
    assert.equal(f.writes.length, 1);
    f.move(A);
    f.open();
    await f.press("Soir");
    await f.press("Renommer ce profil");
    const dismissed = f.field();
    f.pages.at(-1).onClose();
    dismissed.onSubmit("Autre");
    await tick();
    assert.equal(f.writes.length, 1);
});

test("reorders presets directly from the native profile page and keeps order on reopening", async () => {
    const night = { name: "Nuit", avatar: gif };
    const evening = { name: "Soir", banner: png };
    const f = fixture({ storage: new Map([[prefix + A, [image, night, evening]], [prefix + B, [image]]]) });
    f.open();
    await f.press("Soir");
    await f.press("Placer en tête");
    assert.deepEqual(f.save.get(prefix + A), [evening, image, night]);
    await f.press("Descendre");
    assert.deepEqual(f.save.get(prefix + A), [image, evening, night]);
    await f.press("Monter");
    assert.deepEqual(f.save.get(prefix + A), [evening, image, night]);
    f.open();
    const order = f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).slice(0, 3).map(action => action.label);
    assert.deepEqual(order, ["Soir", "Jour", "Nuit"]);
    assert.deepEqual(f.save.get(prefix + B), [image]);
    assert.deepEqual(f.gets, []);
    assert.deepEqual(f.patches, []);
});

test("rejects a stale destination and keeps another edit made while removal is pending", async () => {
    const night = { name: "Nuit", avatar: gif };
    const evening = { name: "Soir", banner: png };
    const f = fixture({ storage: new Map([[prefix + A, [image, night]]]) });
    f.open();
    await f.press("Jour");
    f.save.set(prefix + A, [image, evening, night]);
    await f.press("Descendre");
    assert.match(f.notices.at(-1), /ordre des profils a changé/u);
    assert.deepEqual(f.writes, []);
    await f.press("Jour");
    await f.press("Retirer ce profil");
    const remoteEdit = { name: "Crépuscule", banner: gif };
    f.save.set(prefix + A, [image, evening, night, remoteEdit]);
    await f.answer(0);
    assert.deepEqual(f.save.get(prefix + A), [evening, night, remoteEdit]);
    assert.deepEqual(f.writes, [[prefix + A, [evening, night, remoteEdit]]]);
});
