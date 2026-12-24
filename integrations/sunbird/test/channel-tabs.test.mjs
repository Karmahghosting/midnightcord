/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerChannelTabs } from "../channel-tabs.mts";
import { cleanChannelName } from "../clean-channel-name.mts";

const account = "123456789012345679";
const secondAccount = "223456789012345679";
const guild = "323456789012345679";
const secondGuild = "423456789012345679";
const first = "523456789012345679";
const second = "623456789012345679";
const third = "723456789012345679";
const direct = "823456789012345679";
const key = (server, channel) => (server ?? "0").padStart(20, "0") + ":" + channel.padStart(20, "0");

function fixture(t, preferences = {}, storage = new Map(), nativeInput = false, formatName) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE guilds(k TEXT PRIMARY KEY, v BLOB);");
    const insert = (table, id, fields) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(id, Buffer.from(JSON.stringify(fields)));
    function owner(id) { insert("meta", "me", { id }); }
    function server(id, fields = {}, padded = false) { insert("guilds", padded ? id.padStart(20, "0") : id, { properties: { id }, ...fields }); }
    function channel(id, name, fields = {}, serverId = guild) {
        insert("channels", key(serverId, id), { id, name, type: serverId ? 0 : 1, ...(serverId && { guild_id: serverId }), ...fields });
    }
    owner(account);
    server(guild);
    server(secondGuild, {}, true);
    channel(first, "accueil");
    channel(second, "dessins");
    channel(third, "salon-ailleurs", {}, secondGuild);
    channel(direct, null, { recipients: [{ id: secondAccount, username: "Alyse" }] }, null);
    const settings = {};
    const place = { currentUserId: account, channelId: first, guildId: guild };
    const pages = [];
    const headers = [];
    const shortcuts = new Map();
    const navigation = [];
    const notices = [];
    const queries = [];
    let submenu, switched, unload, schema, pending, removedMenu;
    const plugin = registerChannelTabs({
        settings: { define(spec) {
            schema = spec;
            for (const [name, field] of Object.entries(spec)) settings[name] = field.default;
            return settings;
        } },
        ui: {
            supportsRevocablePageOnClose: true,
            ...(nativeInput && { supportsRevocablePageInput: true }),
            currentPlace: () => ({ ...place }),
            openRevocablePage(options) {
                const page = { ...options, revoked: false, revoke() { page.revoked = true; } };
                pages.push(page);
                return page;
            },
            addHeaderButton(options) {
                const header = { ...options, removed: false };
                headers.push(header);
                return () => { header.removed = true; };
            },
            addShortcut(options) {
                shortcuts.set(options.key, options);
                return () => { shortcuts.delete(options.key); };
            },
            addMenuAction(options) {
                submenu = options;
                return () => { removedMenu = true; };
            },
            openUrl(url) { navigation.push(url); },
            toast(text) { notices.push(text); }
        },
        stores: { async sql(query, ...args) {
            const binds = Object.fromEntries(args.map((bind, index) => ["?" + (index + 1), bind]));
            const rows = db.prepare(query).all(binds);
            queries.push({ args, rows, plan: db.prepare("EXPLAIN QUERY PLAN " + query).all(binds).map(r => r.detail) });
            const gate = pending;
            pending = undefined;
            if (gate) await gate;
            return rows;
        } },
        storage: {
            get(key) { return storage.get(key); },
            set(key, data) { storage.set(key, structuredClone(data)); }
        },
        onAccountSwitch(handler) { switched = handler; },
        onUnload(handler) { unload = handler; }
    }, preferences, formatName);
    plugin.refresh();
    const page = () => pages.at(-1);
    const selectButton = (label, title) => page()?.sections
        .flatMap(section => title === undefined || section.title === title ? section.buttons ?? [] : [])
        .find(button => button.label === label);
    const nativeContext = (id, fields = {}) => ({ target: "channel", id, channelId: id, currentUserId: place.currentUserId, ...fields });
    return {
        settings, storage, headers, shortcuts, navigation, notices, page, pages, menu: submenu, plugin, queries, nativeContext, place, owner, channel, server,
        openFromSettings: async () => { schema.channelTabsOpen.onPress(); await setImmediate(); },
        openFromBackpack: async () => { plugin.buttons[0].onPress(); await setImmediate(); },
        openFromToolbar: async () => { headers.at(-1).onPress(); await setImmediate(); },
        hasBookmarks: () => Boolean(schema.channelTabsBookmarksOpen),
        openBookmarks: async () => { schema.channelTabsBookmarksOpen.onPress(); await setImmediate(); },
        submit: async text => { page().sections.find(section => section.type === "input").onSubmit(text); await setImmediate(); },
        switchTo(id) { place.currentUserId = id; owner(id); switched(id); },
        change(field, value) { settings[field] = value; schema[field].onChange?.(); },
        changeChannel(id, serverId = guild) { place.channelId = id; place.guildId = serverId; },
        delay() { let release; pending = new Promise(resolve => { release = resolve; }); return release; },
        get tabs() { return storage.get("midnightcord.channel-tabs.v1:" + place.currentUserId) ?? []; },
        get bookmarks() { return storage.get("midnightcord.channel-tab-bookmarks.v1:" + place.currentUserId); },
        get tabsShown() { return page().sections.flatMap(row => row.title ?? []); },
        removeChannel(id, guildId = guild) { db.prepare("DELETE FROM channels WHERE k=?").run(key(guildId, id)); },
        selectButton,
        async press(label, title) {
            const button = selectButton(label, title);
            assert.ok(button, label + " · " + title);
            button.onPress();
            await setImmediate();
        },
        stop() { unload(); assert.equal(removedMenu, true); }
    };
}

test("clean channel labels keep the identity of the saved tab", async t => {
    const f = fixture(t, { enabled: true }, new Map(), false, cleanChannelName);
    f.channel(first, "💬│ᴀᴄᴄᴜᴇɪʟ");
    await f.openFromSettings();
    await f.press("Ajouter le salon ouvert");
    assert.ok(f.selectButton("Gérer", "#accueil · salon actif"));
    assert.deepEqual(f.tabs, [{ id: first, guild, pinned: false }]);
});

test("opens an opt-in native tabs panel from settings, Backpack and the toolbar", async t => {
    const f = fixture(t);
    await f.openFromSettings();
    assert.equal(f.headers.length, 0);
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.plugin.buttons, []);
    f.change("channelTabsEnabled", true);
    assert.equal(f.headers[0].label, "Ouvrir les onglets de salons");
    await f.openFromToolbar();
    assert.equal(f.page().title, "Onglets de salons");
    assert.ok(f.selectButton("Ajouter le salon ouvert"));
    await f.openFromBackpack();
    assert.equal(f.pages[0].revoked, true);
    await f.openFromSettings();
    assert.equal(f.pages[1].revoked, true);
    assert.equal(f.navigation.length, 0);
    f.change("channelTabsEnabled", false);
    assert.equal(f.headers[0].removed, true);
    assert.equal(f.pages[2].revoked, true);
});

test("native ChannelTabs bookmarks keep named folders and verify navigation independently from open tabs", async t => {
    const f = fixture(t, { enabled: true }, new Map(), true);
    await f.openFromSettings();
    assert.ok(f.selectButton("Ouvrir les favoris de salons"));
    await f.press("Ouvrir les favoris de salons");
    assert.equal(f.pages[0].revoked, true);
    await f.press("Créer un dossier de favoris");
    await f.submit(" Illustrations ");
    assert.equal(f.page().title, "Illustrations");
    await f.press("Ajouter le salon ouvert aux favoris");
    assert.deepEqual(f.bookmarks, { loose: [], folders: [{ name: "Illustrations", items: [{ channel: { id: first, guild } }] }] });
    await f.press("Gérer le favori", "#accueil");
    await f.press("Renommer le favori");
    await f.submit("Entrée");
    assert.ok(f.selectButton("Ouvrir le favori", "Entrée"));

    f.changeChannel(second);
    await f.openBookmarks();
    await f.press("Ouvrir le dossier", "Illustrations");
    await f.press("Ouvrir le favori", "Entrée");
    assert.deepEqual(f.navigation, ["discord://-/channels/" + guild + "/" + first]);
    assert.deepEqual(f.tabs, []);

    f.change("channelTabsBookmarksIndependent", false);
    await f.openBookmarks();
    await f.press("Ouvrir le dossier", "Illustrations");
    await f.press("Ouvrir le favori", "Entrée");
    assert.deepEqual(f.tabs, [{ id: first, guild, pinned: false }]);
    assert.deepEqual(f.navigation, Array(2).fill("discord://-/channels/" + guild + "/" + first));
    f.switchTo(secondAccount);
    await f.openBookmarks();
    assert.equal(f.selectButton("Ouvrir le dossier", "Illustrations"), undefined);
    assert.equal(f.bookmarks, undefined);
});

test("moves a saved bookmark, preserves folder contents on confirmed deletion, and rechecks cached visibility", async t => {
    const f = fixture(t, { enabled: true }, new Map(), true);
    await f.openBookmarks();
    await f.press("Ajouter le salon ouvert aux favoris");
    await f.press("Créer un dossier de favoris");
    await f.submit("Communauté");
    await f.press("Retour aux favoris");
    await f.press("Gérer le favori", "#accueil");
    await f.press("Communauté", "Déplacer dans un autre dossier");
    assert.equal(f.page().title, "Communauté");
    await f.press("Gérer le dossier");
    await f.press("Renommer le dossier");
    await f.submit("Serv actif");
    await f.press("Gérer le dossier");
    await f.press("Supprimer le dossier");
    assert.equal(f.bookmarks.folders[0].name, "Serv actif");
    await f.press("Confirmer la suppression du dossier");
    assert.equal(f.page().title, "Favoris de salons");
    assert.deepEqual(f.bookmarks, { loose: [{ channel: { id: first, guild } }], folders: [] });
    f.channel(first, "accès caché", { flags: 1 << 17 });
    await f.press("Ouvrir le favori", "#accueil");
    assert.deepEqual(f.navigation, []);
    assert.match(f.notices.at(-1), /salon n’est plus disponible/u);
    await f.openBookmarks();
    assert.ok(!JSON.stringify(f.page()).includes("accès caché"));
});

test("does not commit late bookmark additions after switching accounts and leaves older hosts on the tab panel", async t => {
    const older = fixture(t, { enabled: true });
    assert.equal(older.hasBookmarks(), false);
    await older.openFromSettings();
    assert.ok(!older.selectButton("Ouvrir les favoris de salons"));
    const f = fixture(t, { enabled: true }, new Map(), true);
    await f.openBookmarks();
    const release = f.delay();
    const stale = f.selectButton("Ajouter le salon ouvert aux favoris");
    stale.onPress();
    f.switchTo(secondAccount);
    release();
    await setImmediate();
    stale.onPress();
    assert.deepEqual([...f.storage.values()], []);
    assert.equal(f.page().revoked, true);
});

test("adds tabs via the exact native channel menu or current channel and switches only when requested", async t => {
    const f = fixture(t, { enabled: true });
    const target = f.nativeContext(second);
    assert.equal(f.menu.label, "Ouvrir dans un nouvel onglet");
    assert.equal(f.menu.visible(target), true);
    assert.equal(f.menu.visible(f.nativeContext(second, { currentUserId: secondAccount })), false);
    assert.equal(f.menu.visible(f.nativeContext(second, { channelId: first })), false);
    f.menu.onPress(target);
    await setImmediate();
    assert.deepEqual(f.navigation, ["discord://-/channels/" + guild + "/" + second]);
    assert.deepEqual(f.tabs, [{ id: second, guild, pinned: false }]);
    assert.ok(f.queries[0].plan.some(row => /SEARCH channels USING INDEX/u.test(row)));
    f.change("channelTabsOpenInNewTabAutoSwitch", false);
    f.menu.onPress(f.nativeContext(first));
    await setImmediate();
    assert.equal(f.navigation.length, 1);
    assert.deepEqual(f.tabs.map(tab => tab.id), [second, first]);
    f.menu.onPress(f.nativeContext(third));
    await setImmediate();
    assert.equal(f.tabs.length, 2, "menu from a guild cannot take a channel from another guild");
    f.changeChannel(direct, null);
    await f.openFromSettings();
    await f.press("Ajouter le salon ouvert");
    assert.match(f.tabsShown.at(-1), /Alyse · salon actif/u);
    assert.deepEqual(f.tabs.at(-1), { id: direct, guild: null, pinned: false });
    assert.ok(!JSON.stringify([...f.storage.values()]).includes("Alyse"));
});

test("pins, reorders, closes, persists per account, and retains exact DM and guild navigation", async t => {
    const f = fixture(t, { enabled: true, openInNewTabAutoSwitch: false, enableNumberKeySwitching: true });
    assert.equal(f.shortcuts.size, 9);
    assert.equal(f.shortcuts.get("2").ctrl, true);
    assert.equal(f.shortcuts.get("2").shift, true);
    await f.openFromSettings();
    await f.press("Ajouter le salon ouvert");
    f.menu.onPress(f.nativeContext(second));
    await setImmediate();
    assert.equal(f.page().revoked, true, "the native menu invalidates older page contents");
    f.changeChannel(direct, null);
    await f.openFromToolbar();
    await f.press("Ajouter le salon ouvert");
    f.changeChannel(third, secondGuild);
    await f.openFromToolbar();
    await f.press("Ajouter le salon ouvert");
    await f.press("Gérer", "Alyse");
    await f.press("Épingler");
    assert.equal(f.tabs[0].id, direct);
    assert.equal(f.tabs[0].pinned, true);
    await f.press("Gérer", "#dessins");
    await f.press("Déplacer avant");
    assert.deepEqual(f.tabs.map(tab => tab.id), [direct, second, first, third]);
    await f.press("Gérer", "#accueil");
    await f.press("Fermer cet onglet");
    assert.deepEqual(f.tabs.map(tab => tab.id), [direct, second, third]);
    f.shortcuts.get("1").run();
    await setImmediate();
    assert.deepEqual(f.navigation, ["discord://-/channels/@me/" + direct]);
    const reloaded = fixture(t, { enabled: true }, f.storage);
    await reloaded.openFromSettings();
    assert.deepEqual(reloaded.tabsShown, ["Alyse · épinglé", "#dessins", "#salon-ailleurs"]);
    await reloaded.press("Ouvrir", "#salon-ailleurs");
    assert.deepEqual(reloaded.navigation, ["discord://-/channels/" + secondGuild + "/" + third]);
    reloaded.switchTo(secondAccount);
    await reloaded.openFromSettings();
    assert.deepEqual(reloaded.tabsShown, []);
    reloaded.switchTo(account);
    await reloaded.openFromSettings();
    assert.equal(reloaded.tabsShown.length, 3);
});

test("filters suppressed cache rows, verifies account ownership and rechecks the exact saved target before opening it", async t => {
    const f = fixture(t, { enabled: true, openInNewTabAutoSwitch: false });
    f.menu.onPress(f.nativeContext(second));
    await setImmediate();
    f.channel(second, "invisible", { flags: 1 << 17 });
    await f.openFromSettings();
    assert.deepEqual(f.tabsShown, ["Salon indisponible"]);
    assert.equal(f.selectButton("Ouvrir", "Salon indisponible"), undefined);
    assert.ok(!JSON.stringify(f.page().sections).includes("invisible"));
    f.channel(second, "restauré");
    await f.openFromSettings();
    assert.ok(f.selectButton("Ouvrir", "#restauré"));
    f.removeChannel(second);
    await f.press("Ouvrir", "#restauré");
    assert.equal(f.navigation.length, 0);
    f.server(guild, { unavailable: true });
    f.channel(second, "autre salon");
    await f.openFromSettings();
    assert.deepEqual(f.tabsShown, ["Salon indisponible"]);
    f.server(guild);
    f.owner(secondAccount);
    f.menu.onPress(f.nativeContext(first));
    await setImmediate();
    assert.equal(f.tabs.length, 1);
    assert.equal(f.navigation.length, 0);
    assert.match(f.notices.at(-1), /Impossible de vérifier/);
});

test("revokes pages and rejects late SQLite results after dismissal, channel or account changes", async t => {
    const f = fixture(t, { enabled: true });
    await f.openFromSettings();
    const stale = f.selectButton("Ajouter le salon ouvert");
    let release = f.delay();
    stale.onPress();
    f.page().onClose();
    release();
    await setImmediate();
    assert.equal(f.tabs.length, 0);
    assert.equal(f.page().revoked, true);
    await f.openFromSettings();
    const moving = f.selectButton("Ajouter le salon ouvert");
    release = f.delay();
    moving.onPress();
    f.changeChannel(second);
    release();
    await setImmediate();
    assert.equal(f.tabs.length, 0);
    moving.onPress();
    assert.equal(f.page().revoked, true);
    await f.openFromSettings();
    release = f.delay();
    f.selectButton("Ajouter le salon ouvert").onPress();
    f.switchTo(secondAccount);
    release();
    await setImmediate();
    assert.equal(f.storage.size, 0);
    await f.openFromSettings();
    f.stop();
    assert.equal(f.page().revoked, true);
    assert.equal(f.headers[0].removed, true);
    assert.equal(f.menu.visible(f.nativeContext(first)), false);
});
