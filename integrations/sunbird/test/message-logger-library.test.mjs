/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { logCacheKey } from "../message-log-cache-scope.mts";
import { createMessageLogArchive } from "../message-logger-archive.mts";
import { readMessageLogPrivateOrigin, verifyMessageLogLibraryChannel } from "../message-logger-library-cache.mts";
import { messageLoggerLibraryTitle } from "../message-logger-library.mts";
import { registerMessageLogger } from "../message-logger.mts";

const account = "123456789012345678";
const owner = "223456789012345678";
const guild = "323456789012345678";
const secondGuild = "423456789012345678";
const channel = "523456789012345678";
const secondChannel = "623456789012345678";
const deniedChannel = "723456789012345678";
const memberRole = "823456789012345678";
const anotherRole = "923456789012345678";
const author = "1312345678901234567";
const secondAuthor = "1412345678901234567";
const privateAuthor = "1512345678901234567";
const activeDm = "1322345678901234567";
const anotherDm = "1332345678901234567";
const initial = Date.parse("2026-12-12T10:00:00Z");
const first = { accountId: account, channelId: channel, guildId: guild };
const next = { accountId: account, channelId: secondChannel, guildId: secondGuild };
const viewHistory = "66560";
const blockHistory = "65536";
const blockedView = "1024";
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, { canStore = true, canClose = true, canSearch = true, restore = false, download = false, erase = false, clipboard = false,
    nativeMenus = false, navigation = false } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    let clock = initial;
    t.mock.method(Date, "now", () => clock);
    const insert = {};
    for (const table of ["meta", "guilds", "members", "channels", "users"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID");
        const put = db.prepare("INSERT OR REPLACE INTO " + table + " (k, v) VALUES (?, ?)");
        insert[table] = (key, value) => put.run(key, Buffer.from(JSON.stringify(value)));
    }
    const records = new Map(), storageReads = [], pages = [], waits = [], toasts = [], registered = [], readCalls = [];
    const chooses = [], sheets = [], downloads = [], copied = [], menuActions = [], destinations = [];
    let barrier, authorBarrier, onAccountSwitch, unload, schema, file, decision;
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const storage = {
        get(key) { storageReads.push(key); return records.get(key); },
        set(key, value) { records.set(key, JSON.parse(JSON.stringify(value))); },
        keys() { return [...records.keys()]; },
        delete(key) { records.delete(key); }
    };
    const archive = createMessageLogArchive(storage, value => value);
    const settings = {};
    const stores = { async sql(query, ...args) {
        const rows = db.prepare(query).all(Object.fromEntries(args.map((val, i) => [String(i + 1), val])));
        readCalls.push(args);
        const gate = args.length === 7 && authorBarrier ? authorBarrier : barrier;
        if (gate === authorBarrier) authorBarrier = undefined;
        if (gate === barrier) barrier = undefined;
        if (gate) await gate;
        return rows;
    } };
    const host = {
        gateway: { messageCreate: {}, messageUpdate: {}, messageDelete: {} },
        hook(signal, handler) { registered.push({ signal, handler }); },
        ...(canStore && { storage }), stores,
        settings: { define(spec) {
            schema = spec;
            for (const [key, option] of Object.entries(spec)) settings[key] = option.default;
            return settings;
        } },
        ui: {
            ...(canSearch && { supportsRevocablePageInput: true }),
            ...(canClose && { supportsRevocablePageOnClose: true }),
            currentPlace: () => ({ ...place }),
            ...(nativeMenus && { addMenuAction(action) {
                menuActions.push(action);
                return () => { menuActions.splice(menuActions.indexOf(action), 1); };
            } }),
            openRevocablePage(spec) {
                const shown = { ...spec, revoked: false };
                pages.push(shown);
                return { revoke() { shown.revoked = true; shown.onClose?.(); } };
            },
            ...(restore && { async chooseLocalFile(options) {
                chooses.push(options);
                return file;
            } }),
            ...(download && { async offerFileDownload(file) {
                downloads.push({ filename: file.filename, text: new TextDecoder().decode(file.data), supplied: file.data });
                return "saved";
            } }),
            ...(clipboard && { copy(text) { copied.push(text); } }),
            ...(navigation && { openUrl(url) { destinations.push(url); } }),
            async showSheet(sheet) {
                if (sheet.title === "Exporter ce message en JSON") assert.equal(download, true);
                else if (sheet.title === "Effacer les messages affichés") assert.equal(erase, true);
                else if (sheet.title === "Copier cette version") assert.equal(clipboard, true);
                else {
                    assert.equal(restore, true, "Browsing a previously authorized snapshot must not start a log or an export");
                    assert.equal(sheet.title, "Restaurer une copie Midnightcord");
                }
                sheets.push(sheet);
                return decision ?? 0;
            },
            toast(message) { toasts.push(message); }
        },
        sleep(ms) {
            const wait = Promise.withResolvers();
            waits.push({ ms, ...wait });
            return wait.promise;
        },
        onAccountSwitch(fn) { onAccountSwitch = fn; },
        onUnload(fn) { unload = fn; }
    };
    const module = registerMessageLogger(host, { enabled: true });
    t.after(() => unload());
    function save(scope, text, offset, extra = {}) {
        const timestamp = clock - offset;
        const entry = { kind: "delete", timestamp, messageId: String(1234567890123456789n + BigInt(offset)), authorId: author,
            before: text, ...extra };
        const snapshot = archive.prepare(scope, [entry], clock);
        assert.equal(archive.save(snapshot, clock), "saved");
        return snapshot;
    }
    function setGuild(id, { permissions = viewHistory, ownedBy = owner, roles, ...patch } = {}) {
        const roleMap = roles ?? {
            [id]: { id, permissions }, [memberRole]: { id: memberRole, permissions: "0" },
            [anotherRole]: { id: anotherRole, permissions: "0" }
        };
        insert.guilds(id.padStart(20, "0"), {
            properties: { id, owner_id: ownedBy, name: id === guild ? "Atelier" : "Laboratoire" }, roles: roleMap, ...patch
        });
    }
    function setMember(id, patch = {}) {
        insert.members(logCacheKey(id, account), { user_id: account, guild_id: id, roles: [memberRole, anotherRole], ...patch });
    }
    function setChannel(scope, name, patch = {}) {
        insert.channels(logCacheKey(scope.guildId ?? "0", scope.channelId), {
            id: scope.channelId, type: scope.guildId ? 0 : 1, guild_id: scope.guildId,
            name, permission_overwrites: [], ...patch
        });
    }
    function setOwner(id = account) { insert.meta("me", { id }); }
    function setAuthor(id, data) { insert.users(id.padStart(20, "0"), { id, ...data }); }
    setOwner();
    for (const scope of [first, next]) {
        setGuild(scope.guildId);
        setMember(scope.guildId);
    }
    setChannel(first, "travail");
    setChannel(next, "projets");
    return {
        module, schema, archive, records, place, storageReads, waits, pages, registered, readCalls, toasts, chooses, sheets, downloads, copied, menuActions,
        destinations, decide(choice) { decision = choice; },
        restoreFile(bytes, choice) {
            file = bytes;
            decision = choice;
            schema.messageLoggerRestoreSnapshot.onPress();
        },
        save, setGuild, setMember, setChannel, setOwner, setAuthor, verify(scope) { return verifyMessageLogLibraryChannel(stores, scope); },
        verifyPrivateOrigin(scope) { return readMessageLogPrivateOrigin(stores, scope); },
        open() { schema.messageLoggerLibrary.onPress(); },
        usePrivate() { settings.messageLoggerPrivateChannels = true; schema.messageLoggerPrivateChannels.onChange(); },
        switchTo(id) { place.currentUserId = id; onAccountSwitch(id); },
        past(ms) { clock += ms; },
        pauseRead(promise) { barrier = promise; },
        pauseAuthorRead(promise) { authorBarrier = promise; },
        page() { return pages.at(-1); },
        latestRows() { return pages.at(-1).sections.filter(section => section.type === "text" && section.title); },
        input() { return pages.at(-1).sections.find(section => section.type === "input"); },
        press(label, index = 0) {
            const button = pages.at(-1).sections.flatMap(section => section.buttons ?? []).filter(button => button.label === label)[index];
            assert.ok(button, label);
            button.onPress();
        },
        async advance(count) {
            for (let index = 0; index < count; index++) {
                assert.ok(waits.length);
                waits.shift().resolve();
                await tick();
            }
        }
    };
}

test("searches retained copies across authorized server channels without activating the live journal", async t => {
    const f = fixture(t);
    const hidden = { ...next, channelId: deniedChannel };
    f.setChannel(hidden, "restricted", { permission_overwrites: [{ id: secondGuild, type: 0, allow: "0", deny: blockedView }] });
    f.save(first, "Texte enregistré auparavant", 2_000);
    f.save(next, "Motif de la modification", 1_000, { kind: "edit", after: "Texte final" });
    f.save(hidden, "Texte réservé d’un salon retiré", 500);
    f.save({ ...first, accountId: owner }, "Texte d’un autre compte", 900);
    assert.deepEqual(f.readCalls, []);
    f.storageReads.length = 0;
    f.open();
    await tick();
    assert.equal(f.page().title, messageLoggerLibraryTitle);
    assert.deepEqual(f.latestRows().map(section => section.text), [
        "#projets · Laboratoire · 12/12/2026 à 09:59:59 UTC", "Motif de la modification", "Texte final",
        "#travail · Atelier · 12/12/2026 à 09:59:58 UTC", "Texte enregistré auparavant"
    ]);
    assert.ok(f.storageReads.every(key => !key.includes(owner)));
    assert.equal(f.registered.length, 3);

    f.input().onSubmit(`in:${secondChannel} from:${author} texte`);
    await tick();
    assert.deepEqual(f.latestRows().map(section => section.text), [
        "#projets · Laboratoire · 12/12/2026 à 09:59:59 UTC", "Motif de la modification", "Texte final"
    ]);
    f.press("Suppressions");
    await tick();
    assert.deepEqual(f.latestRows(), []);
    f.press("Effacer la recherche");
    await tick();
    assert.deepEqual(f.latestRows().map(section => section.text), ["#travail · Atelier · 12/12/2026 à 09:59:58 UTC", "Texte enregistré auparavant"]);
});

const serverLogsTitle = "Journaux enregistrés de ce serveur";
const guildMenu = { target: "guild", id: guild, guildId: guild, currentUserId: account };

test("opens only the active server's accessible saved logs directly from the native guild menu", async t => {
    const f = fixture(t, { nativeMenus: true, erase: true });
    const another = { ...first, channelId: "1323345678901234567" };
    const hidden = { ...first, channelId: deniedChannel };
    f.setChannel(another, "annonces");
    f.setChannel(hidden, "restricted", { permission_overwrites: [{ id: guild, type: 0, allow: "0", deny: blockedView }] });
    f.save(first, "Message du salon affiché", 2_000);
    f.save(another, "Message d’un autre salon autorisé du serveur", 1_000);
    f.save(hidden, "Message d’un salon restreint", 750);
    const outside = f.save(next, "Message du second serveur", 500);
    f.storageReads.length = 0;

    const menu = f.menuActions.find(action => action.label === serverLogsTitle);
    assert.equal(menu.target, "guild");
    assert.equal(menu.visible({ ...guildMenu, id: secondGuild, guildId: secondGuild }), false);
    assert.equal(menu.visible({ ...guildMenu, currentUserId: owner }), false);
    assert.equal(menu.visible(guildMenu), true);
    menu.onPress(guildMenu);
    await tick();

    assert.equal(f.page().title, serverLogsTitle);
    assert.deepEqual(f.latestRows().map(section => section.text), [
        "#annonces · Atelier · 12/12/2026 à 09:59:59 UTC", "Message d’un autre salon autorisé du serveur",
        "#travail · Atelier · 12/12/2026 à 09:59:58 UTC", "Message du salon affiché"
    ]);
    assert.ok(f.storageReads.length > 0);
    assert.ok(f.storageReads.every(key => !key.includes(secondGuild) && !key.includes(deniedChannel)));
    assert.ok(f.readCalls.every(args => !args.some(arg => typeof arg === "string" && arg.includes(secondGuild))));

    f.input().onSubmit(`guild:${secondGuild}`);
    await tick();
    assert.deepEqual(f.latestRows(), []);
    f.press("Effacer la recherche");
    await tick();
    f.press("Regrouper par message");
    await tick();
    f.press("Versions enregistrées · 1");
    await tick();
    assert.equal(f.page().title, "Versions enregistrées");
    f.press("Retour à la bibliothèque");
    await tick();
    assert.equal(f.page().title, serverLogsTitle);

    f.press("Effacer les messages affichés");
    await tick();
    assert.deepEqual(f.latestRows(), []);
    assert.deepEqual(f.archive.open(next, initial), outside);
});

test("rejects stale guild-menu presses and account changes during a scoped library read", async t => {
    const f = fixture(t, { nativeMenus: true });
    f.save(first, "Historique privé du compte", 500);
    f.storageReads.length = 0;
    const menu = f.menuActions.find(action => action.label === serverLogsTitle);

    assert.equal(menu.visible(guildMenu), true);
    f.place.channelId = deniedChannel;
    menu.onPress(guildMenu);
    await tick();
    assert.deepEqual(f.readCalls, []);
    f.place.channelId = channel;
    menu.onPress(guildMenu);
    await tick();
    assert.deepEqual(f.readCalls, []);

    const witness = Promise.withResolvers();
    f.pauseRead(witness.promise);
    assert.equal(menu.visible(guildMenu), true);
    menu.onPress(guildMenu);
    assert.deepEqual(f.readCalls, [[account]]);
    f.switchTo(owner);
    f.switchTo(account);
    witness.resolve();
    await tick();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.storageReads, []);
});

test("searches by verified author names only in authorized saved server messages", async t => {
    const f = fixture(t);
    const unavailable = { ...next, channelId: deniedChannel };
    const direct = { ...first, channelId: activeDm, guildId: null };
    f.setChannel(unavailable, "inaccessible", { permission_overwrites: [{ id: secondGuild, type: 0, allow: "0", deny: blockedView }] });
    f.setChannel(direct, "privé");
    f.setAuthor(author, { username: "camille_42", global_name: "Élodie" });
    f.setAuthor(secondAuthor, { username: "jules", global_name: null });
    f.setAuthor(privateAuthor, { username: "elodie-private", global_name: null });
    f.save(first, "Message d’Élodie", 1_000);
    f.save(next, "Message de Jules", 2_000, { authorId: secondAuthor });
    f.save(unavailable, "Message inaccessible", 3_000, { authorId: privateAuthor });
    f.save(direct, "Message privé", 500, { authorId: privateAuthor });
    f.place.channelId = activeDm;
    f.place.guildId = null;
    f.usePrivate();
    f.open();
    await tick();
    assert.ok(f.readCalls.every(args => args.length !== 7));
    f.input().onSubmit(`from:${author}`);
    await tick();
    assert.deepEqual(f.latestRows().slice(1).map(row => row.text), ["Message d’Élodie"]);
    assert.ok(f.readCalls.every(args => args.length !== 7));
    f.input().onSubmit("user:e\u0301LODiE in:travail");
    await tick();
    assert.deepEqual(f.latestRows().slice(1).map(row => row.text), ["Message d’Élodie"]);
    assert.deepEqual(f.readCalls.filter(args => args.length === 7).map(args => [args[2], JSON.parse(args[6])]),
        [[channel, [author]], [secondChannel, [secondAuthor]]]);
    f.input().onSubmit("!from:camille");
    await tick();
    assert.deepEqual(f.latestRows().slice(1).map(row => row.text), ["Message de Jules"]);
    assert.equal(f.records.size, 4);
});

test("unknown, masked and mismatched author names match neither a positive nor a negative filter", async t => {
    const f = fixture(t);
    f.setAuthor(author, { username: "camille", global_name: "c@example.com" });
    f.setAuthor(secondAuthor, { id: privateAuthor, username: "cache_mismatch", global_name: null });
    f.save(first, "Premier message conservé", 1_000);
    f.save(next, "Second message conservé", 2_000, { authorId: secondAuthor });
    f.open();
    await tick();
    f.input().onSubmit("from:camille");
    await tick();
    assert.deepEqual(f.latestRows().slice(1).map(row => row.text), ["Premier message conservé"]);
    for (const query of ["from:example", "!from:example", "from:cache_mismatch", "!from:camille"]) {
        f.input().onSubmit(query);
        await tick();
        assert.deepEqual(f.latestRows(), []);
    }

    f.setAuthor(author, { username: "camille", global_name: null });
    f.save(first, "[texte sensible masqué]", 1_000);
    const startingRead = f.readCalls.length;
    f.input().onSubmit("from:camille");
    await tick();
    assert.deepEqual(f.latestRows(), []);
    assert.ok(f.readCalls.slice(startingRead).every(args => args.length !== 7 || args[2] !== channel));
});

test("revokes name-filtered views on a changed name or an account switch during lookup", async t => {
    const f = fixture(t);
    f.setAuthor(author, { username: "camille", global_name: null });
    f.save(first, "Historique filtré", 1_000);
    f.open();
    await tick();
    // Let the first view's watcher wake and see that the view closed.
    const firstView = f.waits.shift();
    f.input().onSubmit("from:camille");
    await tick();
    firstView.resolve();
    await tick();
    const namedView = f.page();
    f.setAuthor(author, { username: "other_name", global_name: null });
    await f.advance(5);
    assert.equal(namedView.revoked, true);

    f.open();
    await tick();
    const gate = Promise.withResolvers();
    f.pauseAuthorRead(gate.promise);
    f.input().onSubmit("from:other_name");
    await tick();
    const count = f.pages.length;
    f.switchTo(owner);
    gate.resolve();
    await tick();
    assert.equal(f.pages.length, count);
    assert.equal(f.page().revoked, true);
});

test("native private origin reads only a visible group's name or a unique verified peer in the owned channel", async t => {
    const f = fixture(t);
    const privateScope = { accountId: account, channelId: activeDm, guildId: null };
    assert.equal(await f.verifyPrivateOrigin(first), undefined);
    assert.equal(await f.verifyPrivateOrigin(privateScope), undefined);
    f.setChannel(privateScope, "Ignored DM name", { recipients: [{ id: privateAuthor, global_name: "Lumen" }] });
    assert.deepEqual(await f.verifyPrivateOrigin(privateScope), { kind: "direct", peerId: privateAuthor, name: "Lumen" });
    f.setChannel(privateScope, undefined, { recipients: [{ id: privateAuthor, global_name: "hidden@example.invalid", username: "luciole" }] });
    assert.deepEqual(await f.verifyPrivateOrigin(privateScope), { kind: "direct", peerId: privateAuthor, name: "luciole" });
    f.setChannel(privateScope, undefined, { recipients: [{ id: privateAuthor, global_name: "Lumen", deleted: true }] });
    assert.equal(await f.verifyPrivateOrigin(privateScope), undefined);
    f.setChannel(privateScope, undefined, { recipients: [{ id: account, global_name: "Lumen" }] });
    assert.equal(await f.verifyPrivateOrigin(privateScope), undefined);
    f.setChannel(privateScope, undefined, { recipients: [{ id: privateAuthor, global_name: "Lumen" }, { id: account }] });
    assert.equal(await f.verifyPrivateOrigin(privateScope), undefined);
    f.setChannel(privateScope, "Atelier privé", { type: 3, recipients: [{ id: privateAuthor, global_name: "Lumen" }] });
    assert.deepEqual(await f.verifyPrivateOrigin(privateScope), { kind: "group", name: "Atelier privé" });
    f.setChannel(privateScope, "Atelier privé", { type: 3, hidden: true });
    assert.equal(await f.verifyPrivateOrigin(privateScope), undefined);
    f.setChannel(privateScope, "Atelier privé", { type: 3 });
    f.setOwner(owner);
    assert.equal(await f.verifyPrivateOrigin(privateScope), undefined);
});

test("resolves Discord server and channel permissions in overwrite order and refuses partial evidence", async t => {
    const f = fixture(t);
    assert.equal(await f.verify(first), "#travail · Atelier");
    const everyoneOff = { id: guild, type: 0, allow: "0", deny: blockHistory };
    const roleOn = { id: memberRole, type: 0, allow: blockHistory, deny: "0" };
    const roleOff = { id: anotherRole, type: 0, allow: "0", deny: blockHistory };
    const selfOff = { id: account, type: 1, allow: "0", deny: blockHistory };
    f.setChannel(first, "travail", { permission_overwrites: [everyoneOff, roleOn, roleOff] });
    assert.equal(await f.verify(first), "#travail · Atelier");
    f.setChannel(first, "travail", { permission_overwrites: [everyoneOff, roleOn, roleOff, selfOff] });
    assert.equal(await f.verify(first), undefined);
    f.setGuild(guild, { permissions: "8" });
    assert.equal(await f.verify(first), "#travail · Atelier");
    f.setChannel(first, "travail", { flags: 1 << 17 });
    assert.equal(await f.verify(first), undefined);
    f.setChannel(first, "travail", { hidden: true });
    assert.equal(await f.verify(first), undefined);
    f.setChannel(first, "travail", { permission_overwrites: undefined });
    f.setGuild(guild);
    assert.equal(await f.verify(first), undefined);
    f.setChannel(first, "travail");
    f.setMember(guild, { roles: [memberRole, memberRole] });
    assert.equal(await f.verify(first), undefined);
    f.setMember(guild, { pending: true });
    assert.equal(await f.verify(first), undefined);
    f.setMember(guild, { deleted_at: "2026-12-12T10:00:00Z" });
    assert.equal(await f.verify(first), undefined);
    f.setMember(guild);
    f.setGuild(guild, { deleted: true });
    assert.equal(await f.verify(first), undefined);
    f.setGuild(guild);
    f.setOwner(owner);
    assert.equal(await f.verify(first), undefined);
});

test("requires the actual active private conversation and the existing explicit private logging setting", async t => {
    const f = fixture(t);
    const direct = { accountId: account, channelId: activeDm, guildId: null };
    const outsideDm = { ...direct, channelId: anotherDm };
    f.setChannel(direct, "privé");
    f.setChannel(outsideDm, "autre");
    f.save(direct, "Texte de cette conversation", 500);
    f.save(outsideDm, "Texte d’une autre conversation privée", 400);
    f.place.channelId = activeDm;
    f.place.guildId = null;
    f.open();
    await tick();
    assert.deepEqual(f.latestRows(), []);
    assert.ok(f.readCalls.length && f.readCalls.every(args => args.length === 1));
    f.usePrivate();
    f.open();
    await tick();
    assert.deepEqual(f.latestRows().map(section => section.text), [
        "Conversation privée active · 12/12/2026 à 09:59:59 UTC", "Texte de cette conversation"
    ]);
    assert.ok(f.readCalls.every(args => args.length === 1 || args[2] === activeDm));
});

test("invalidates old native views on navigation and hides inaccessible, expired or changed stored copies", async t => {
    const f = fixture(t);
    f.save(first, "Historique original", 500);
    f.open();
    await tick();
    const previous = f.page();
    f.setChannel(first, "travail", { permission_overwrites: [{ id: account, type: 1, deny: blockedView, allow: "0" }] });
    await f.advance(5);
    assert.equal(previous.revoked, true);
    f.setChannel(first, "travail");
    f.open();
    await tick();
    const replaced = f.page();
    const button = replaced.sections.find(section => section.type === "input");
    f.save(first, "Historique remplacé", 500);
    await f.advance(5);
    assert.equal(replaced.revoked, true);
    const count = f.pages.length;
    button.onSubmit("Historique");
    await tick();
    assert.equal(f.pages.length, count);
    f.open();
    await tick();
    const navigated = f.page();
    f.place.channelId = secondChannel;
    f.place.guildId = secondGuild;
    await f.advance(1);
    assert.equal(navigated.revoked, true);

    f.open();
    await tick();
    const expiring = f.page();
    f.past(24 * 60 * 60_000);
    await f.advance(1);
    assert.equal(expiring.revoked, true);
    f.open();
    await tick();
    assert.deepEqual(f.latestRows(), []);
});

test("rejects account switches during a pending library read and requires supported native settings/storage", async t => {
    const f = fixture(t);
    f.save(first, "Ancien compte", 1_000);
    const witness = Promise.withResolvers();
    f.pauseRead(witness.promise);
    f.module.buttons.find(button => button.label === messageLoggerLibraryTitle).onPress();
    f.switchTo(owner);
    f.switchTo(account);
    witness.resolve();
    await tick();
    assert.deepEqual(f.pages, []);
    for (const option of [{ canStore: false }, { canClose: false }, { canSearch: false }]) {
        const old = fixture(t, { ...option, nativeMenus: true });
        assert.equal(old.schema.messageLoggerLibrary, undefined);
        assert.ok(!old.module.buttons.some(button => button.label === messageLoggerLibraryTitle));
        assert.ok(!old.menuActions.some(action => action.label === serverLogsTitle));
    }
});

test("never inspects local archive values before an exact owner-cache witness", async t => {
    const f = fixture(t);
    f.save(first, "Texte à garder local", 500);
    f.storageReads.length = 0;
    f.setOwner(owner);
    f.open();
    await tick();
    assert.deepEqual(f.storageReads, []);
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.readCalls, [[account]]);
    assert.match(f.toasts[0], /vérifier le compte/u);
});

function nativeArchiveFile(scope, text, savedAt = initial - 60_000) {
    return new TextEncoder().encode(JSON.stringify({
        format: "midnightcord.sunbird.message-journal", version: 1, scope,
        savedAt, expiresAt: savedAt + 60 * 60_000,
        entries: [{
            kind: "delete", timestamp: savedAt - 500, messageId: "1312345678901234599",
            authorId: author, before: text, ghostPing: "direct", media: 31
        }]
    }));
}

test("restores a user-confirmed native file for an accessible off-channel scope and reads it in the library", async t => {
    const f = fixture(t, { restore: true });
    const original = f.save(next, "Version enregistrée localement", 1_000);
    const file = nativeArchiveFile(next, "Version du fichier");
    const approval = Promise.withResolvers();
    f.restoreFile(file, approval.promise);
    await tick();
    assert.equal(f.sheets.length, 1);
    assert.match(f.sheets[0].text, /#projets · Laboratoire/u);
    assert.match(f.sheets[0].text, /jusqu’au 2026-12-12 10:59:00 UTC/u);
    assert.ok(file.every(byte => byte === 0));
    assert.deepEqual(f.archive.open(next, initial), original);
    approval.resolve(0);
    await tick();

    const saved = f.archive.open(next, initial);
    assert.equal(saved.entries.length, 2);
    assert.equal(saved.expiresAt, initial + 59 * 60_000);
    assert.equal(saved.entries[1].before, "Version du fichier");
    assert.equal(saved.entries[1].imported, true);
    assert.ok(!Object.hasOwn(saved.entries[1], "authorId") && !Object.hasOwn(saved.entries[1], "ghostPing") && !Object.hasOwn(saved.entries[1], "media"));
    f.open();
    await tick();
    assert.deepEqual(f.latestRows().map(section => section.text), [
        "#projets · Laboratoire · 12/12/2026 à 09:59:59 UTC", "Version enregistrée localement",
        "#projets · Laboratoire · 12/12/2026 à 09:58:59 UTC · Copie issue d’un fichier local", "Version du fichier"
    ]);
    assert.deepEqual(f.place, { currentUserId: account, channelId: channel, guildId: guild });
});

test("persistent restore cancels before writing on deny, lost role, changed foreground or different stored archive", async t => {
    for (const reason of ["cancel", "role", "account", "channel", "archive"]) {
        await t.test(reason, async subtest => {
            const f = fixture(subtest, { restore: true });
            const saved = f.save(next, "Original", 1_000);
            const gate = Promise.withResolvers();
            f.restoreFile(nativeArchiveFile(next, "Ancienne copie"), gate.promise);
            await tick();
            assert.equal(f.sheets.length, 1);
            let final = saved;
            if (reason === "role") f.setGuild(secondGuild, { permissions: "0" });
            if (reason === "account") { f.switchTo(owner); f.switchTo(account); }
            if (reason === "channel") f.place.channelId = secondChannel;
            if (reason === "archive") final = f.save(next, "Copie plus récente", 2_000);
            gate.resolve(reason === "cancel" ? 1 : 0);
            await tick();
            assert.deepEqual(f.archive.open(next, initial), final);
        });
    }
});

test("requires foreground owner and an authorized destination before permitting archival restoration", async t => {
    const f = fixture(t, { restore: true });
    f.setOwner(owner);
    f.restoreFile(nativeArchiveFile(next, "N’a pas été lu"));
    await tick();
    assert.deepEqual(f.chooses, []);
    f.setOwner();
    f.restoreFile(nativeArchiveFile({ ...next, accountId: owner }, "Copie d’un autre compte"));
    await tick();
    assert.deepEqual(f.sheets, []);
    f.setGuild(secondGuild, { permissions: "0" });
    f.restoreFile(nativeArchiveFile(next, "Salon indisponible"));
    await tick();
    assert.deepEqual(f.sheets, []);
    const dm = { ...first, channelId: activeDm, guildId: null };
    f.usePrivate();
    f.setChannel(dm, "privé");
    f.restoreFile(nativeArchiveFile(dm, "Conversation privée en arrière-plan"));
    await tick();
    assert.deepEqual(f.sheets, []);
    assert.deepEqual([...f.records], []);
});

const repeatedMessage = "1512345678901234567";
const otherMessage = "1522345678901234567";

function version(messageId, offset, before, after) {
    return { kind: after === undefined ? "delete" : "edit", timestamp: initial - offset,
        messageId, authorId: author, before, ...(after !== undefined && { after }) };
}

function saveVersions(f, scope, rows, lifetime) {
    const snapshot = f.archive.prepare(scope, rows, initial, lifetime);
    assert.equal(f.archive.save(snapshot, initial), "saved");
    return snapshot;
}

const authorLogsTitle = "Journaux enregistrés de cet auteur";
const authorMenu = { target: "user", id: author, userId: author, currentUserId: account };

test("the native author menu opens verified saved logs across servers with a fixed author filter", async t => {
    const f = fixture(t, { nativeMenus: true, erase: true });
    const hidden = { ...first, channelId: deniedChannel };
    const direct = { ...first, guildId: null, channelId: activeDm };
    f.setChannel(hidden, "restricted", { permission_overwrites: [{ id: guild, type: 0, allow: "0", deny: blockedView }] });
    f.setChannel(direct, "DM");
    saveVersions(f, first, [
        version(repeatedMessage, 2_000, "Message de cet auteur dans ce serveur"),
        { ...version(otherMessage, 1_000, "Message d’un autre auteur"), authorId: secondAuthor }
    ]);
    f.save(next, "Message de cet auteur dans un second serveur", 3_000);
    f.save(hidden, "Message dans le salon restreint", 500);
    f.save(direct, "Message dans un DM inactif", 750);
    f.storageReads.length = 0;

    const menu = f.menuActions.find(action => action.label === authorLogsTitle);
    assert.equal(menu.target, "user");
    assert.equal(menu.visible({ ...authorMenu, userId: secondAuthor }), false);
    assert.equal(menu.visible({ ...authorMenu, currentUserId: owner }), false);
    assert.deepEqual(f.readCalls, []);
    assert.equal(menu.visible(authorMenu), true);
    menu.onPress(authorMenu);
    await tick();
    assert.equal(f.page().title, authorLogsTitle);
    const expected = [
        "#travail · Atelier · 12/12/2026 à 09:59:58 UTC", "Message de cet auteur dans ce serveur",
        "#projets · Laboratoire · 12/12/2026 à 09:59:57 UTC", "Message de cet auteur dans un second serveur"
    ];
    assert.deepEqual(f.latestRows().map(section => section.text), expected);
    assert.ok(f.storageReads.length > 0);
    assert.ok(f.storageReads.every(key => !key.includes(deniedChannel) && !key.includes(activeDm)));

    f.input().onSubmit(`from:${secondAuthor}`);
    await tick();
    assert.deepEqual(f.latestRows(), []);
    f.press("Effacer la recherche");
    await tick();
    assert.deepEqual(f.latestRows().map(section => section.text), expected);
    f.press("Effacer les messages affichés");
    await tick();
    assert.deepEqual(f.archive.open(first, initial)?.entries.map(entry => entry.authorId), [secondAuthor]);
    assert.ok(f.page().sections.some(section => section.text === "Aucun message enregistré de cet auteur dans les salons accessibles."));
});

test("author versions stay scoped when another or unverified author occupies the same recorded message ID", async t => {
    const f = fixture(t, { nativeMenus: true, download: true, erase: true, clipboard: true });
    saveVersions(f, first, [
        version(repeatedMessage, 2_000, "Version attribuée à cet auteur"),
        { ...version(repeatedMessage, 3_000, "Version attribuée à un autre auteur"), authorId: secondAuthor },
        { ...version(repeatedMessage, 4_000, "Version importée"), imported: true }
    ]);
    const menu = f.menuActions.find(action => action.label === authorLogsTitle);
    assert.equal(menu.visible(authorMenu), true);
    menu.onPress(authorMenu);
    await tick();
    f.press("Regrouper par message");
    await tick();
    const labels = () => f.page().sections.flatMap(section => (section.buttons ?? []).map(button => button.label));
    assert.ok(!labels().includes("Effacer les messages affichés"));
    f.press("Versions enregistrées · 1");
    await tick();
    assert.equal(f.page().title, "Versions enregistrées");
    assert.deepEqual(f.latestRows().map(section => section.text), [
        "#travail · Atelier · 12/12/2026 à 09:59:58 UTC", "Version attribuée à cet auteur"
    ]);
    assert.ok(labels().includes("Copier cette version"));
    assert.ok(!labels().includes("Exporter ce message en JSON"));
    f.press("Retour à la bibliothèque");
    await tick();
    assert.equal(f.page().title, authorLogsTitle);
    assert.ok(labels().includes("Versions enregistrées · 1"));
});

test("the native author menu rejects a changed target, place, or foreground account before reading saved copies", async t => {
    const f = fixture(t, { nativeMenus: true });
    f.save(first, "Historique privé du compte", 500);
    f.storageReads.length = 0;
    const menu = f.menuActions.find(action => action.label === authorLogsTitle);
    assert.equal(menu.visible(authorMenu), true);
    menu.onPress({ ...authorMenu, id: secondAuthor, userId: secondAuthor });
    assert.equal(menu.visible(authorMenu), true);
    f.place.channelId = deniedChannel;
    menu.onPress(authorMenu);
    assert.deepEqual(f.readCalls, []);

    f.place.channelId = null;
    f.place.guildId = null;
    const witness = Promise.withResolvers();
    f.pauseRead(witness.promise);
    assert.equal(menu.visible(authorMenu), true);
    menu.onPress(authorMenu);
    assert.deepEqual(f.readCalls, [[account]]);
    f.switchTo(owner);
    f.switchTo(account);
    witness.resolve();
    await tick();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.storageReads, []);
});

test("groups filtered history by message and exact copy and reopens its versions with the original library filter", async t => {
    const f = fixture(t);
    const original = saveVersions(f, first, [
        version(repeatedMessage, 4_000, "Version initiale de l’atelier", "Texte intermédiaire"),
        version(repeatedMessage, 1_000, "Texte final à retrouver")
    ]);
    saveVersions(f, next, [version(repeatedMessage, 2_000, "Même identifiant dans un autre salon")]);
    f.open();
    await tick();
    f.press("Regrouper par message");
    await tick();
    assert.deepEqual(f.latestRows().map(section => section.text), [
        "#travail · Atelier · 12/12/2026 à 09:59:59 UTC", "Texte final à retrouver",
        "#projets · Laboratoire · 12/12/2026 à 09:59:58 UTC", "Même identifiant dans un autre salon"
    ]);

    f.input().onSubmit("à retrouver");
    await tick();
    f.press("Versions enregistrées · 2");
    await tick();
    assert.equal(f.page().title, "Versions enregistrées");
    assert.deepEqual(f.latestRows().map(section => section.text), [
        "#travail · Atelier · 12/12/2026 à 09:59:59 UTC", "Texte final à retrouver",
        "#travail · Atelier · 12/12/2026 à 09:59:56 UTC", "Version initiale de l’atelier", "Texte intermédiaire"
    ]);
    assert.ok(!f.input());
    assert.ok(!f.page().sections.flatMap(section => section.buttons ?? []).some(button => button.label === "Exporter ce message en JSON"));
    f.press("Retour à la bibliothèque");
    await tick();
    assert.equal(f.page().title, messageLoggerLibraryTitle);
    assert.equal(f.input().initial, "à retrouver");
    assert.deepEqual(f.latestRows().map(section => section.text), ["#travail · Atelier · 12/12/2026 à 09:59:59 UTC", "Texte final à retrouver"]);
    assert.deepEqual(f.archive.open(first, initial), original);
    assert.deepEqual(f.sheets, []);
});

test("paginates grouped messages and versions separately with the saved date sort", async t => {
    const f = fixture(t);
    const reopened = [1_000, 2_000, 3_000, 4_000].map((offset, index) =>
        version(repeatedMessage, offset, "Avant " + index, "Après " + index));
    saveVersions(f, first, [
        ...reopened,
        version(otherMessage, 5_000, "Cinquième"),
        version("1532345678901234567", 6_000, "Sixième"),
        version("1542345678901234567", 7_000, "Septième")
    ]);
    f.open();
    await tick();
    f.press("Regrouper par message");
    await tick();
    assert.ok(f.latestRows().some(section => section.text === "Après 0"));
    assert.ok(!f.latestRows().some(section => section.text === "Septième"));
    f.press("Page suivante");
    await tick();
    assert.deepEqual(f.latestRows().map(section => section.text), ["#travail · Atelier · 12/12/2026 à 09:59:53 UTC", "Septième"]);
    f.press("Plus anciens d’abord");
    await tick();
    assert.ok(f.latestRows().some(section => section.text === "Septième"));
    f.press("Page suivante");
    await tick();
    f.press("Versions enregistrées · 4");
    await tick();
    assert.deepEqual(f.latestRows().filter(section => section.title === "Après").map(section => section.text),
        ["Après 3", "Après 2", "Après 1"]);
    f.press("Page suivante");
    await tick();
    assert.deepEqual(f.latestRows().filter(section => section.title === "Après").map(section => section.text), ["Après 0"]);
    f.press("Retour à la bibliothèque");
    await tick();
    assert.ok(f.latestRows().some(section => section.text === "Après 3"));
});

const exportMessageTitle = "Exporter ce message en JSON";
const eraseDisplayedTitle = "Effacer les messages affichés";
const copyVersionTitle = "Copier cette version";

test("opens a retained message in its authorized channel and skips imported rows", async t => {
    const f = fixture(t, { navigation: true });
    saveVersions(f, next, [
        version(repeatedMessage, 1_000, "Version archivée", "Version finale"),
        { ...version(otherMessage, 2_000, "Ancien fichier", "Texte importé"), imported: true }
    ]);
    f.open();
    await tick();
    const actions = f.page().sections.flatMap(section => section.buttons ?? [])
        .filter(button => button.label.startsWith("Ouvrir le message"));
    assert.equal(actions.length, 1);
    actions[0].onPress();
    await tick();
    assert.deepEqual(f.destinations, ["discord://-/channels/" + secondGuild + "/" + secondChannel + "/" + repeatedMessage]);

    f.setGuild(secondGuild, { permissions: blockedView });
    actions[0].onPress();
    await tick();
    assert.equal(f.destinations.length, 1);
});

test("copies only the selected field from the exact visible saved version", async t => {
    const f = fixture(t, { clipboard: true });
    const snapshot = saveVersions(f, next, [
        version(repeatedMessage, 1_000, "Premier texte", "Dernier texte"),
        version(repeatedMessage, 2_000, "Début", "Premier texte")
    ]);
    f.open();
    await tick();
    assert.deepEqual(f.copied, []);
    f.decide(4);
    f.press(copyVersionTitle);
    await tick();
    assert.deepEqual(f.sheets[0].options, [
        "Avant", "Après", "Identifiant de l’auteur", "Identifiant du message", "Identifiant du salon", "Identifiant du serveur", "Annuler"
    ]);
    assert.deepEqual(f.copied, [secondChannel]);
    f.press("Regrouper par message");
    await tick();
    f.press("Versions enregistrées · 2");
    await tick();
    const choice = Promise.withResolvers();
    f.decide(choice.promise);
    f.press(copyVersionTitle, 1);
    f.press(copyVersionTitle, 0);
    await tick();
    assert.equal(f.sheets.length, 2);
    assert.deepEqual(f.copied, [secondChannel]);
    choice.resolve(0);
    await tick();
    assert.deepEqual(f.copied, [secondChannel, "Début"]);
    assert.deepEqual(f.archive.open(next, initial), snapshot);
});

test("omits protected text and unavailable authors from the version clipboard choices", async t => {
    const f = fixture(t, { clipboard: true });
    saveVersions(f, first, [
        version(repeatedMessage, 1_000, "[texte sensible masqué]", "https://example.invalid/anything"),
        { ...version(otherMessage, 2_000, "Le texte ||masqué||"), imported: true }
    ]);
    f.open();
    await tick();
    f.decide(3);
    f.press(copyVersionTitle);
    await tick();
    f.press(copyVersionTitle, 1);
    await tick();
    for (const sheet of f.sheets) assert.deepEqual(sheet.options, ["Identifiant du message", "Identifiant du salon", "Identifiant du serveur", "Annuler"]);
    assert.deepEqual(f.copied, []);
});

test("drops a pending version copy when the exact snapshot, view, account, permission, or expiry changes", async t => {
    const cases = {
        permission(f) { f.setGuild(secondGuild, { permissions: blockedView }); },
        stored(f) { f.save(next, "Autre version", 3_000, { messageId: repeatedMessage }); },
        account(f) { f.switchTo(owner); f.switchTo(account); },
        selection(f) { f.input().onSubmit("nouveau filtre"); },
        dismissed(f) { f.page().onClose(); },
        expired(f) { f.past(60 * 60_000); }
    };
    for (const [reason, change] of Object.entries(cases)) {
        await t.test(reason, async subtest => {
            const f = fixture(subtest, { clipboard: true });
            saveVersions(f, next, [version(repeatedMessage, 1_000, "Version archivée")], 60 * 60_000);
            f.open();
            await tick();
            const choice = Promise.withResolvers();
            f.decide(choice.promise);
            f.press(copyVersionTitle);
            await tick();
            assert.equal(f.sheets.length, 1);
            change(f);
            choice.resolve(0);
            await tick();
            assert.deepEqual(f.copied, []);
        });
    }
});

test("clears every version of only the filtered page's visible messages across the exact local copies", async t => {
    const f = fixture(t, { erase: true });
    const kept = version(otherMessage, 4_000, "Filtre à la page suivante");
    const sibling = version(otherMessage, 5_000, "Hors des résultats");
    saveVersions(f, first, [
        version(repeatedMessage, 1_000, "Filtre suppression"),
        version(repeatedMessage, 2_000, "Filtre avant", "Après modification"),
        version(repeatedMessage, 6_000, "Une version plus ancienne"),
        kept
    ]);
    saveVersions(f, next, [version(repeatedMessage, 3_000, "Filtre autre copie"), sibling]);
    const hidden = { ...next, channelId: deniedChannel };
    f.setChannel(hidden, "restricted", { permission_overwrites: [{ id: secondGuild, type: 0, allow: "0", deny: blockedView }] });
    const inaccessible = saveVersions(f, hidden, [version(repeatedMessage, 500, "Filtre copie inaccessible")]);
    const otherAccount = saveVersions(f, { ...first, accountId: owner }, [version(repeatedMessage, 250, "Filtre autre compte")]);
    f.open();
    await tick();
    f.input().onSubmit("filtre");
    await tick();
    const previous = f.page();
    const consent = Promise.withResolvers();
    f.decide(consent.promise);
    f.press(eraseDisplayedTitle);
    f.press(eraseDisplayedTitle);
    await tick();
    assert.equal(f.sheets.length, 1);
    assert.match(f.sheets[0].text, /toutes les versions des 2 messages affichés dans 2 copies locales/u);
    assert.deepEqual(f.sheets[0].options, ["Effacer ces versions", "Annuler"]);
    assert.equal(f.archive.open(first, initial).entries.length, 4);
    assert.equal(f.archive.open(next, initial).entries.length, 2);

    consent.resolve(0);
    await tick();
    assert.equal(previous.revoked, true);
    assert.deepEqual(f.archive.open(first, initial).entries, [kept]);
    assert.deepEqual(f.archive.open(next, initial).entries, [sibling]);
    assert.deepEqual(f.archive.open(hidden, initial), inaccessible);
    assert.deepEqual(f.archive.open(otherAccount.scope, initial), otherAccount);
    assert.equal(f.input().initial, "filtre");
    assert.equal(f.latestRows().some(section => section.text === kept.before), true);
    assert.equal(f.toasts.at(-1), "Les 2 messages ont été retirés de leurs copies locales.");
});

test("keeps all displayed copies intact when any permission or view proof changes during confirmation", async t => {
    const cases = {
        permission(f) { f.setGuild(secondGuild, { permissions: blockedView }); },
        stored(f) { f.save(next, "Autre copie", 3_000, { messageId: otherMessage }); },
        name(f) { f.setAuthor(author, { username: "nouveau", global_name: "Nouveau nom" }); },
        account(f) { f.switchTo(owner); f.switchTo(account); },
        navigation(f) { f.place.channelId = secondChannel; f.place.guildId = secondGuild; },
        selection(f) { f.input().onSubmit("nouveau filtre"); },
        dismissed(f) { f.page().onClose(); },
        cancelled() {}
    };
    for (const [reason, change] of Object.entries(cases)) {
        await t.test(reason, async subtest => {
            const f = fixture(subtest, { erase: true });
            f.setAuthor(author, { username: "elodie", global_name: "Élodie" });
            const visible = saveVersions(f, first, [version(repeatedMessage, 1_000, "Copie atelier")]);
            saveVersions(f, next, [version(otherMessage, 2_000, "Copie laboratoire")]);
            f.open();
            await tick();
            f.input().onSubmit("from:élodie");
            await tick();
            f.press("Regrouper par message");
            await tick();
            const consent = Promise.withResolvers();
            f.decide(consent.promise);
            f.press(eraseDisplayedTitle);
            await tick();
            assert.equal(f.sheets.length, 1);
            change(f);
            const expected = [...f.records];
            consent.resolve(reason === "cancelled" ? 1 : 0);
            await tick();
            assert.deepEqual([...f.records], expected);
            assert.deepEqual(f.archive.open(first, initial), visible);
        });
    }
});

test("exports an authorized off-channel saved message from the native detail and includes versions on other pages", async t => {
    const f = fixture(t, { download: true });
    const versions = [1_000, 2_000, 3_000, 4_000].map((offset, index) =>
        version(repeatedMessage, offset, "Avant " + index, "Après " + index));
    const sibling = {
        ...version(otherMessage, 500, "Une autre ligne"), media: 1, attachments: [{ kind: "file", name: "voisin.txt", size: 12 }]
    };
    const displayed = saveVersions(f, next, [...versions, sibling], 60 * 60_000);
    const otherScope = saveVersions(f, first, [version(repeatedMessage, 100, "Même message dans une autre copie")]);
    f.open();
    await tick();
    f.press("Regrouper par message");
    await tick();
    f.input().onSubmit("après 0");
    await tick();
    assert.ok(!f.page().sections.flatMap(section => section.buttons ?? []).some(button => button.label === exportMessageTitle));
    f.press("Versions enregistrées · 4");
    await tick();
    assert.equal(f.page().title, "Versions enregistrées");
    assert.ok(!f.latestRows().some(section => section.text === "Après 3"));
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.downloads, []);
    const consent = Promise.withResolvers();
    f.decide(consent.promise);
    f.press(exportMessageTitle);
    await tick();
    assert.equal(f.sheets.length, 1);
    assert.deepEqual(f.sheets[0].options, ["Choisir où enregistrer", "Annuler"]);
    assert.match(f.sheets[0].text, /toutes les versions enregistrées de ce message.*JSON local en clair/u);
    assert.doesNotMatch(f.sheets[0].text, /pièces jointes/u);
    assert.deepEqual(f.downloads, []);

    consent.resolve(0);
    await tick();
    assert.equal(f.downloads.length, 1);
    const [{ filename, text, supplied }] = f.downloads;
    assert.equal(filename, "midnightcord-message_2026-12-12.json");
    assert.deepEqual(JSON.parse(text), {
        format: "midnightcord.sunbird.message-journal", ...displayed, entries: versions
    });
    assert.ok(supplied.every(byte => byte === 0));
    assert.deepEqual(f.archive.open(first, initial), otherScope);
    assert.deepEqual(f.archive.open(next, initial), displayed);
    assert.equal(f.toasts.at(-1), "Versions du message exportées.");
    f.press("Retour à la bibliothèque");
    await tick();
    assert.equal(f.input().initial, "après 0");
});

test("revalidates permission, exact stored copy, foreground account and native detail after export consent", async t => {
    const cases = {
        permission(f) { f.setGuild(secondGuild, { permissions: blockedView }); },
        changed(f) { f.save(next, "Autre copie", 2_000, { messageId: repeatedMessage }); },
        account(f) { f.switchTo(owner); f.switchTo(account); },
        navigation(f) { f.place.channelId = secondChannel; f.place.guildId = secondGuild; },
        expired(f) { f.past(60 * 60_000); },
        dismissed(f) { f.page().onClose(); },
        cancelled() {}
    };
    for (const [reason, change] of Object.entries(cases)) {
        await t.test(reason, async subtest => {
            const f = fixture(subtest, { download: true });
            saveVersions(f, next, [version(repeatedMessage, 1_000, "Version archivée")], 60 * 60_000);
            f.open();
            await tick();
            f.press("Regrouper par message");
            await tick();
            f.press("Versions enregistrées · 1");
            await tick();
            const consent = Promise.withResolvers();
            f.decide(consent.promise);
            f.press(exportMessageTitle);
            await tick();
            assert.equal(f.sheets.length, 1);
            change(f);
            consent.resolve(reason === "cancelled" ? 1 : 0);
            await tick();
            assert.deepEqual(f.downloads, []);
            assert.ok(!f.toasts.includes("Versions du message exportées."));
        });
    }
});

test("rechecks the exact stored group on drill-down and rejects changed permissions, copies and account", async t => {
    for (const reason of ["permission", "changed", "account", "expired"]) {
        await t.test(reason, async subtest => {
            const f = fixture(subtest);
            saveVersions(f, next, [version(repeatedMessage, 1_000, "Copie plus ancienne")], 60 * 60_000);
            f.open();
            await tick();
            f.press("Regrouper par message");
            await tick();
            const prior = f.page();
            const cache = Promise.withResolvers();
            if (reason === "account" || reason === "expired") f.pauseRead(cache.promise);
            else if (reason === "permission") f.setGuild(secondGuild, { permissions: "0" });
            else f.save(next, "Autre copie", 2_000, { messageId: repeatedMessage });
            f.press("Versions enregistrées · 1");
            if (reason === "account") { f.switchTo(owner); f.switchTo(account); }
            if (reason === "expired") f.past(60 * 60_000);
            cache.resolve();
            await tick();
            assert.equal(f.page(), prior);
            assert.equal(f.pages.some(page => page.title === "Versions enregistrées"), false);
            if (reason === "permission" || reason === "changed") {
                assert.equal(prior.revoked, true);
                assert.match(f.toasts.at(-1), /copie enregistrée a changé/u);
            }
        });
    }
});

test("finds authorized saved copies by verified current channel and server names as well as IDs", async t => {
    const f = fixture(t);
    const hidden = { ...next, channelId: deniedChannel };
    f.setChannel(next, "Projets-Été");
    f.setChannel(hidden, "Projets-Été", { permission_overwrites: [{ id: secondGuild, type: 0, allow: "0", deny: blockedView }] });
    f.setGuild(secondGuild, { properties: { id: secondGuild, owner_id: owner, name: "Laboratoire d’Essai" } });
    saveVersions(f, next, [
        version(repeatedMessage, 4_000, "Version rangée du projet", "Après modification"),
        version(repeatedMessage, 1_000, "Résultat enregistré")
    ]);
    f.save(first, "Résultat dans un autre serveur", 900);
    f.save(hidden, "Résultat dans un salon retiré", 500);
    f.open();
    await tick();
    assert.ok(f.page().sections.some(section => section.text?.includes("in:salon")));
    f.input().onSubmit("IN:PROJETS-E\u0301TE\u0301 guild:LABORA résultat");
    await tick();
    assert.deepEqual(f.latestRows().map(section => section.text), [
        "#Projets-Été · Laboratoire d’Essai · 12/12/2026 à 09:59:59 UTC", "Résultat enregistré"
    ]);
    f.press("Regrouper par message");
    await tick();
    f.press("Versions enregistrées · 2");
    await tick();
    assert.ok(f.latestRows().some(section => section.text === "Version rangée du projet"));
    f.press("Retour à la bibliothèque");
    await tick();
    assert.equal(f.input().initial, "in:projets-été guild:labora résultat");

    f.input().onSubmit("channel:projets server:" + secondGuild);
    await tick();
    assert.equal(f.latestRows().some(section => section.text === "Résultat enregistré"), true);
    f.input().onSubmit("in:" + secondChannel + " server:projets");
    await tick();
    assert.deepEqual(f.latestRows(), []);
    f.input().onSubmit("!in:projets");
    await tick();
    assert.deepEqual(f.latestRows().filter(section => section.title === "Dernier texte enregistré").map(section => section.text),
        ["Résultat dans un autre serveur"]);
});

test("unknown, masked and private display names do not satisfy positive or negative named filters", async t => {
    const f = fixture(t);
    const direct = { accountId: account, channelId: activeDm, guildId: null };
    f.setChannel(direct, "Privé-sensible");
    f.setChannel(next, "staff@example.net");
    f.setGuild(secondGuild, { properties: { id: secondGuild, owner_id: owner, name: "contact@example.net" } });
    f.save(direct, "Journal privé", 500);
    f.save(next, "Salon au nom masqué", 1_000);
    f.save(first, "Salon au nom attesté", 1_500);
    f.place.channelId = activeDm;
    f.place.guildId = null;
    f.usePrivate();
    f.open();
    await tick();
    assert.equal(f.latestRows().filter(section => section.title === "Dernier texte enregistré").length, 3);

    for (const search of ["in:privé", "in:conversation", "channel:salon", "in:staff", "guild:contact"]) {
        f.input().onSubmit(search);
        await tick();
        assert.deepEqual(f.latestRows(), [], search);
    }
    for (const search of ["!channel:projets", "!server:laboratoire"]) {
        f.input().onSubmit(search);
        await tick();
        assert.deepEqual(f.latestRows().filter(section => section.title === "Dernier texte enregistré").map(section => section.text),
            ["Salon au nom attesté"]);
    }
    f.input().onSubmit("in:" + activeDm);
    await tick();
    assert.deepEqual(f.latestRows().filter(section => section.title === "Dernier texte enregistré").map(section => section.text), ["Journal privé"]);
});

test("revokes the named search when the location changes, even if its combined display label stays the same", async t => {
    const f = fixture(t);
    f.setChannel(next, "projets · équipe");
    f.setGuild(secondGuild, { properties: { id: secondGuild, owner_id: owner, name: "Laboratoire" } });
    f.save(next, "Texte enregistré", 500);
    f.open();
    await tick();
    f.input().onSubmit("in:équipe guild:labo");
    await tick();
    const previous = f.page();
    assert.equal(f.latestRows().some(section => section.text === "Texte enregistré"), true);
    f.setChannel(next, "projets");
    f.setGuild(secondGuild, { properties: { id: secondGuild, owner_id: owner, name: "équipe · Laboratoire" } });
    await f.advance(6);
    assert.equal(previous.revoked, true);
    f.open();
    await tick();
    f.input().onSubmit("in:équipe guild:labo");
    await tick();
    assert.deepEqual(f.latestRows(), []);
});
