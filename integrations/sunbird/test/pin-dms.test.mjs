/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerPinDms } from "../pin-dms.mts";

const account = "123456789012345679";
const otherAccount = "223456789012345679";
const guild = "323456789012345679";
const dm = "423456789012345679";
const group = "523456789012345679";
const text = "623456789012345679";
const more = "723456789012345679";
const key = (id, guildId = "0") => guildId.padStart(20, "0") + ":" + id.padStart(20, "0");
const storageKey = id => "midnightcord.pin-dms.v1:" + id;

function fixture(t, preferences = {}, storage = new Map(), { nativeInput = true, nativeClose = true, openArchive, confirmArchive, saveArchive } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB);");
    const insert = (table, id, fields) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(id, Buffer.from(JSON.stringify(fields)));
    const owner = id => insert("meta", "me", { id });
    const direct = (id, fields = {}, physical = id) => insert("channels", key(physical), {
        id, type: 1, recipients: [{ id: otherAccount, username: "Alyse" }], last_message_id: "423456789012345680", ...fields
    });
    owner(account);
    direct(dm);
    direct(group, { type: 3, name: "Les amis", last_message_id: "623456789012345680" });
    insert("channels", key(text, guild), { id: text, type: 0, guild_id: guild });
    const place = { currentUserId: account, channelId: dm, guildId: null };
    const settings = {};
    const pages = [];
    const queries = [];
    const links = [];
    const toasts = [];
    const archiveReads = [], archiveReviews = [], archives = [];
    let switchAccount, stop, schema, pending;
    const plugin = registerPinDms({
        storage: {
            get(key) { return storage.get(key); },
            set(key, data) { storage.set(key, structuredClone(data)); }
        },
        settings: { define(spec) {
            schema = spec;
            for (const [field, option] of Object.entries(spec)) settings[field] = option.default;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            const binds = Object.fromEntries(args.map((bind, index) => ["?" + (index + 1), bind]));
            const rows = db.prepare(query).all(binds);
            queries.push({ args, plan: db.prepare("EXPLAIN QUERY PLAN " + query).all(binds).map(r => r.detail) });
            const gate = pending;
            pending = undefined;
            if (gate) await gate;
            return rows;
        } },
        ui: {
            supportsRevocablePageOnClose: nativeClose,
            supportsRevocablePageInput: nativeInput,
            currentPlace: () => ({ ...place }),
            openRevocablePage(options) {
                const page = { ...options, revoked: false, revoke() { page.revoked = true; } };
                pages.push(page);
                return page;
            },
            ...(openArchive && { chooseLocalFile(options) {
                archiveReads.push(options);
                return openArchive(options);
            } }),
            ...(confirmArchive && { showSheet(options) {
                archiveReviews.push(options);
                return confirmArchive(options);
            } }),
            ...(saveArchive && { offerFileDownload(file) {
                archives.push({ filename: file.filename, transferred: file.data, payload: JSON.parse(Buffer.from(file.data).toString()) });
                return saveArchive(file);
            } }),
            openUrl(url) { links.push(url); },
            toast(text) { toasts.push(text); }
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { stop = handler; }
    }, preferences);
    const page = () => pages.at(-1);
    const button = (label, title) => page()?.sections.flatMap(section =>
        title === undefined || section.title === title ? section.buttons ?? [] : []).find(item => item.label === label);
    const openFromSettings = async () => { schema.pinDmsOpen.onPress(); await setImmediate(); };
    const press = async (label, title) => {
        const action = button(label, title);
        assert.ok(action, label + " · " + title);
        action.onPress();
        await setImmediate();
    };
    return {
        settings, pages, queries, links, toasts, plugin, storage, direct, owner, page, button, press, openFromSettings, place,
        archiveReads, archiveReviews, archives,
        async importPins() { schema.pinDmsImport.onPress(); await setImmediate(); },
        async exportPins() { schema.pinDmsExport.onPress(); await setImmediate(); },
        openFromBackpack: async () => { plugin.buttons[0].onPress(); await setImmediate(); },
        async pinCurrent() { await openFromSettings(); await press("Épingler la conversation ouverte"); },
        async name(value) {
            const input = page().sections.find(section => section.type === "input");
            assert.ok(input);
            input.onSubmit(value);
            await setImmediate();
        },
        get state() { return storage.get(storageKey(place.currentUserId)) ?? []; },
        get rows() { return page().sections.filter(row => row.title && row.buttons?.some(item => item.label === "Gérer")).map(row => row.title); },
        remove(id) { db.prepare("DELETE FROM channels WHERE k=?").run(key(id)); },
        change(field, value) { settings[field] = value; schema[field].onChange(); },
        go(id, serverId = null) { place.channelId = id; place.guildId = serverId; },
        switchTo(id) { place.currentUserId = id; owner(id); switchAccount(id); },
        delay() { let release; pending = new Promise(resolve => { release = resolve; }); return release; },
        stop() { stop(); }
    };
}

const encoder = new TextEncoder();
const reviewArchive = async () => 0;
const friendsCategory = { id: "classic-friends", name: "Les amis", channels: [dm, more], color: 0x6774e8, collapsed: true };
const workCategory = { id: "classic-work", name: "Travail", channels: [group], color: 0xffffaa };

function classicArchive(perAccount) {
    return encoder.encode("\uFEFF" + JSON.stringify({
        settings: { plugins: { PinDMs: { userBasedCategoryList: perAccount }, Unrelated: { privateValue: "ignored" } } },
        quickCss: ""
    }));
}

test("imports a Classic account's ordered pin categories, preserves unavailable pins, and backs up only that account", async t => {
    let data = classicArchive({ [account]: [friendsCategory, workCategory], [otherAccount]: [{ ...workCategory, name: "Autre compte" }] });
    const f = fixture(t, { enabled: true }, new Map(), {
        openArchive: async () => data, confirmArchive: reviewArchive, saveArchive: async () => "saved"
    });
    await f.importPins();
    assert.ok(data.every(byte => byte === 0));
    assert.equal(f.archiveReads[0].maxBytes, 8 * 1024 * 1024);
    assert.match(f.archiveReviews[0].text, /2 catégories et 3 conversations[\s\S]*indisponibles pour le moment · 1/u);
    assert.equal(f.storage.has(storageKey(otherAccount)), false);
    assert.deepEqual(f.state, [{ name: null, ids: [] },
        { name: "Les amis", ids: [dm, more], classic: { id: friendsCategory.id, color: friendsCategory.color, collapsed: true } },
        { name: "Travail", ids: [group], classic: { id: workCategory.id, color: workCategory.color } }
    ]);
    await f.press("Les amis · 2");
    assert.deepEqual(f.rows, ["Alyse", "Conversation indisponible"]);
    assert.equal(f.button("Ouvrir", "Conversation indisponible"), undefined);
    await f.press("Descendre la catégorie");
    assert.deepEqual(f.state.slice(1).map(category => category.name), ["Travail", "Les amis"]);
    await f.press("Renommer");
    await f.name("Équipe en France");
    assert.equal(f.state[2].name, "Équipe en France");
    assert.equal(f.state[2].classic.color, friendsCategory.color);
    await f.exportPins();
    const file = f.archives[0];
    assert.equal(file.filename, "midnightcord-epingles-dm.json");
    assert.equal(file.payload.accountId, account);
    assert.deepEqual(file.payload.categories, f.state);
    assert.ok(file.transferred.every(byte => byte === 0));
    assert.doesNotMatch(JSON.stringify(file.payload), /Autre compte|Alyse|privateValue|ignored/u);
    const original = JSON.stringify(f.state);
    f.storage.delete(storageKey(account));
    data = encoder.encode(JSON.stringify(file.payload));
    await f.importPins();
    assert.equal(JSON.stringify(f.state), original);
});

test("never imports other accounts, duplicate rows or over-capacity backups", async t => {
    const categories = [
        classicArchive({ [otherAccount]: [friendsCategory] }),
        classicArchive({ [account]: [friendsCategory, { ...workCategory, channels: [dm] }] }),
        classicArchive({ [account]: Array.from({ length: 8 }, (_, index) => ({ ...friendsCategory, id: "group" + index, name: "Groupe " + index, channels: [] })) }),
        encoder.encode(JSON.stringify({ format: "midnightcord-pin-dms", version: 1, accountId: otherAccount, categories: [{ name: null, ids: [dm] }] }))
    ];
    for (const data of categories) {
        const f = fixture(t, { enabled: true }, new Map(), { openArchive: async () => data, confirmArchive: reviewArchive });
        await f.importPins();
        assert.deepEqual(f.state, []);
        assert.equal(f.archiveReviews.length, 0);
        assert.match(f.toasts[0], /de ce compte/u);
        assert.ok(data.every(byte => byte === 0));
    }
});

test("pin import and export respect confirmation, exact cache scope, and intervening local mutations", async t => {
    for (const outcome of ["cancel", "move", "owner", "switch", "edit"]) await t.test(outcome, async sub => {
        const data = classicArchive({ [account]: [friendsCategory] });
        const initial = [{ name: null, ids: [group] }];
        const storage = new Map([[storageKey(account), initial]]);
        const f = fixture(sub, { enabled: true }, storage, {
            openArchive: async () => data,
            async confirmArchive(options) {
                if (outcome === "cancel") return 1;
                if (outcome === "move") f.go(text, guild);
                if (outcome === "owner") f.owner(otherAccount);
                if (outcome === "switch") { f.switchTo(otherAccount); f.switchTo(account); }
                if (outcome === "edit") storage.set(storageKey(account), [{ name: null, ids: [options.title.startsWith("Importer") ? more : dm] }]);
                return 0;
            },
            saveArchive: async () => "saved"
        });
        await f.importPins();
        assert.deepEqual(f.state, outcome === "edit" ? [{ name: null, ids: [more] }] : initial);
        f.go(dm);
        f.owner(account);
        await f.exportPins();
        assert.equal(f.archives.length, 0);
        assert.equal(f.storage.has(storageKey(otherAccount)), false);
    });
});

test("is off by default, opens in settings and Backpack, and refuses guild channels", async t => {
    const f = fixture(t);
    await f.openFromSettings();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.plugin.buttons, []);
    f.change("pinDmsEnabled", true);
    assert.equal(f.plugin.buttons[0].label, "Gérer les conversations épinglées");
    await f.openFromBackpack();
    assert.equal(f.page().title, "Conversations épinglées");
    assert.ok(f.button("Épingler la conversation ouverte"));
    assert.deepEqual(f.queries[0].args, [account, JSON.stringify([dm])]);
    assert.ok(f.queries[0].plan.some(row => /SEARCH channels USING INDEX/u.test(row)));
    f.go(text, guild);
    await f.openFromSettings();
    assert.equal(f.button("Épingler la conversation ouverte"), undefined);
    assert.equal(f.pages[0].revoked, true);
    f.change("pinDmsEnabled", false);
    assert.equal(f.page().revoked, true);
});

test("pins only verified DMs and groups, opens the exact link, and persists IDs only per account", async t => {
    const f = fixture(t, { enabled: true });
    await f.pinCurrent();
    assert.deepEqual(f.state, [{ name: null, ids: [dm] }]);
    assert.deepEqual(f.rows, ["Alyse"]);
    f.go(group);
    await f.pinCurrent();
    assert.deepEqual(f.state[0].ids, [dm, group]);
    assert.deepEqual(f.rows, ["Les amis", "Alyse"]);
    await f.press("Ouvrir", "Alyse");
    assert.deepEqual(f.links, ["discord://-/channels/@me/" + dm]);
    assert.equal(f.page().revoked, true);
    const reopened = fixture(t, { enabled: true }, f.storage);
    await reopened.openFromSettings();
    await reopened.press("Sans catégorie · 2");
    assert.deepEqual(reopened.rows, ["Les amis", "Alyse"]);
    assert.ok(!JSON.stringify([...f.storage.values()]).includes("Alyse"));
    reopened.switchTo(otherAccount);
    await reopened.openFromSettings();
    assert.equal(reopened.button("Sans catégorie · 2"), undefined);
    await reopened.press("Épingler la conversation ouverte");
    assert.deepEqual(reopened.state[0].ids, [dm]);
    reopened.switchTo(account);
    await reopened.openFromSettings();
    assert.ok(reopened.button("Désépingler la conversation ouverte"));
    await reopened.press("Désépingler la conversation ouverte");
    assert.deepEqual(reopened.state[0].ids, [group]);
    assert.deepEqual(reopened.storage.get(storageKey(otherAccount))[0].ids, [dm]);
});

test("creates, renames and removes native categories while preserving and moving their pins", async t => {
    const f = fixture(t, { enabled: true });
    await f.openFromSettings();
    await f.press("Créer une catégorie");
    await f.name("Sans catégorie");
    assert.match(f.toasts.at(-1), /valide et unique/);
    await f.name("Travail");
    await f.press("Retour", "Travail");
    await f.press("Épingler la conversation ouverte");
    await f.press("Travail", "Choisir une catégorie");
    assert.deepEqual(f.state[1], { name: "Travail", ids: [dm] });
    await f.press("Renommer", "Travail");
    await f.name("Création");
    await f.press("Retour", "Création");
    await f.press("Créer une catégorie");
    await f.name("création");
    assert.match(f.toasts.at(-1), /valide et unique/);
    await f.name("Amis");
    await f.press("Retour", "Amis");
    await f.press("Création · 1");
    await f.press("Gérer", "Alyse");
    await f.press("Déplacer vers une catégorie", "Alyse");
    await f.press("Amis", "Choisir une catégorie");
    assert.deepEqual(f.state.map(category => category.ids), [[], [], [dm]]);
    await f.press("Supprimer", "Amis");
    assert.deepEqual(f.state[2].ids, [dm], "shows an explicit confirmation before deleting");
    await f.press("Supprimer cette catégorie", "Amis");
    assert.deepEqual(f.state, [{ name: null, ids: [dm] }, { name: "Création", ids: [] }]);
});

test("supports Classic numeric sort preferences and safe manual pin ordering", async t => {
    const f = fixture(t, { enabled: true, pinOrder: 1 });
    assert.equal(f.settings.pinDmsPinOrder, "1");
    await f.pinCurrent();
    f.go(group);
    await f.pinCurrent();
    assert.deepEqual(f.rows, ["Alyse", "Les amis"]);
    await f.press("Gérer", "Les amis");
    await f.press("Déplacer avant");
    assert.deepEqual(f.state[0].ids, [group, dm]);
    f.change("pinDmsPinOrder", "0");
    f.direct(dm, { last_message_id: "823456789012345680" });
    await f.openFromSettings();
    await f.press("Sans catégorie · 2");
    assert.deepEqual(f.rows, ["Alyse", "Les amis"]);
    await f.press("Gérer", "Alyse");
    assert.equal(f.button("Déplacer après"), undefined);
    await f.press("Désépingler");
    assert.deepEqual(f.state[0].ids, [group]);
});

test("rejects foreign, hidden or stale cache rows before exposing names or navigating", async t => {
    const f = fixture(t, { enabled: true });
    await f.pinCurrent();
    f.go(group);
    await f.openFromSettings();
    await f.press("Sans catégorie · 1");
    const old = f.button("Ouvrir", "Alyse");
    f.remove(dm);
    old.onPress();
    await setImmediate();
    assert.equal(f.links.length, 0);
    assert.match(f.toasts.at(-1), /n’est plus disponible/);
    f.direct(more, { name: "wrong cache ID" }, dm);
    await f.openFromSettings();
    await f.press("Sans catégorie · 1");
    assert.deepEqual(f.rows, ["Conversation indisponible"]);
    f.direct(dm, { flags: 1 << 17 });
    await f.openFromSettings();
    await f.press("Sans catégorie · 1");
    assert.deepEqual(f.rows, ["Conversation indisponible"]);
    f.owner(otherAccount);
    await f.openFromSettings();
    assert.match(f.toasts.at(-1), /Impossible de vérifier/);
    assert.equal(f.links.length, 0);
});

test("cancels a delayed bind after dismissal, channel or account change, and unload", async t => {
    const f = fixture(t, { enabled: true });
    await f.openFromSettings();
    let release = f.delay();
    f.button("Épingler la conversation ouverte").onPress();
    f.page().onClose();
    release();
    await setImmediate();
    assert.deepEqual(f.state, []);
    await f.openFromSettings();
    release = f.delay();
    const previous = f.button("Épingler la conversation ouverte");
    previous.onPress();
    f.go(group);
    release();
    await setImmediate();
    assert.deepEqual(f.state, []);
    previous.onPress();
    assert.equal(f.page().revoked, true);
    await f.openFromSettings();
    release = f.delay();
    f.button("Épingler la conversation ouverte").onPress();
    f.switchTo(otherAccount);
    release();
    await setImmediate();
    assert.equal(f.storage.size, 0);
    await f.openFromSettings();
    f.stop();
    assert.equal(f.page().revoked, true);
    assert.deepEqual(f.plugin.buttons, []);
});

test("retains pinning on hosts without input and refuses absent dismissal support", async t => {
    const f = fixture(t, { enabled: true }, new Map(), { nativeInput: false });
    await f.openFromSettings();
    assert.equal(f.button("Créer une catégorie"), undefined);
    await f.pinCurrent();
    assert.deepEqual(f.rows, ["Alyse"]);
    const unsupported = fixture(t, { enabled: true }, new Map(), { nativeClose: false });
    assert.equal(unsupported.plugin, undefined);
});
