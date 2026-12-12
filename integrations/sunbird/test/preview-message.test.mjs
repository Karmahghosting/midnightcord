/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerPreviewMessage } from "../preview-message.mts";

const owner = "222222222222222221";
const otherAccount = "222222222222222222";
const channel = "222222222222222223";
const otherChannel = "222222222222222224";
const foreground = "222222222222222225";
const guild = "222222222222222226";
const otherGuild = "222222222222222227";
const peer = "222222222222222228";
const id = delta => String(222222222222222230n + BigInt(delta));
const pad = value => value.padStart(20, "0");
const key = (prefix, value) => pad(prefix) + ":" + pad(value);
const context = { id: channel, channelId: channel, target: "channel", currentUserId: owner };
const privateContext = { id: peer, userId: peer, target: "user", currentUserId: owner };
const row = (content, number = 1) => ({ id: id(number), author: "Test", channel, content });

function fixture({ responder = async () => [], stock = false, enabled = true, includeDms = false, opened } = {}) {
    let schema, switchAccount, unload;
    const actions = new Map();
    const removed = new Set();
    const place = { channelId: foreground, guildId: guild, currentUserId: owner };
    const states = { previewMessageEnabled: enabled, previewMessageIncludeDms: includeDms };
    const queries = [];
    const toasts = [];
    const pages = [];
    const timers = [];
    const result = registerPreviewMessage({
        settings: { define(spec) { schema = spec; return states; } },
        ui: {
            currentPlace: () => ({ ...place }),
            toast: value => toasts.push(value),
            addMenuAction(spec) {
                actions.set(spec.target, spec);
                return () => { removed.add(spec.target); };
            },
            ...(!stock && { openRevocablePage(options) {
                const page = { ...options, revoked: false, revoke() { this.revoked = true; } };
                pages.push(page);
                opened?.(place);
                return page;
            } }),
        },
        stores: { async sql(query, ...params) {
            queries.push({ query, params });
            return responder(query, params);
        } },
        sleep: milliseconds => new Promise(resolve => timers.push({ milliseconds, resolve })),
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled, includeDms });
    return {
        result, action: actions.get("channel"), privateAction: actions.get("user"), place, queries, pages, toasts, timers, switchAccount, unload,
        get removed() { return removed.has("channel"); },
        get removedPrivate() { return removed.has("user"); },
        disable() { states.previewMessageEnabled = false; schema.previewMessageEnabled.onChange(); },
        toggleDms(value) { states.previewMessageIncludeDms = value; schema.previewMessageIncludeDms.onChange(); },
        async press(selected = context) { actions.get("channel").onPress(selected); await setImmediate(); },
        async pressPrivate(selected = privateContext) { actions.get("user").onPress(selected); await setImmediate(); }
    };
}

test("requires a revocable host and offers the action only for a native channel in the foreground account", async () => {
    const stock = fixture({ stock: true });
    assert.equal(stock.result, undefined);
    assert.equal(stock.action, undefined);
    const f = fixture();
    assert.equal(f.action.target, "channel");
    for (const invalid of [
        { ...context, target: "user" }, { ...context, id: channel + "\n" },
        { ...context, channelId: otherChannel }, { ...context, currentUserId: otherAccount },
        { ...context, guildId: otherGuild }
    ]) {
        assert.equal(f.action.visible(invalid), false);
        await f.press(invalid);
    }
    assert.equal(f.action.visible(context), true);
    assert.deepEqual(f.queries, []);
    f.place.guildId = null;
    assert.equal(f.action.visible(context), false);
    f.place.guildId = guild;
    f.disable();
    assert.equal(f.action.visible(context), false);
});

test("returns only bounded text and conceals spoilers, controls and malformed metadata", async () => {
    const f = fixture({ responder: async () => [
        { ...row("secret ||private words|| \u202Eok", 4), author: "Nom\nvisible" },
        row("une autre phrase ||spoiler sans fin", 3),
        row("a".repeat(399) + "😀" + "extra", 2),
        { ...row("cross-channel literal"), channel: otherChannel },
        { ...row("invalid snowflake"), id: "fake" },
        row("limit exceeded")
    ] });
    await f.press();
    assert.deepEqual(f.queries[0].params, [owner, key(guild, channel), pad(channel), channel, guild]);
    assert.equal(f.pages.length, 1);
    const { sections } = f.pages[0];
    assert.deepEqual(sections.map(section => section.text), [
        "a".repeat(399) + "…", "une autre phrase [spoiler masqué]", "secret [spoiler masqué]  ok"
    ]);
    assert.equal(sections.at(-1).title, "Nom visible");
    assert.equal(f.timers[0].milliseconds, 20_000);
    f.timers[0].resolve();
    await setImmediate();
    assert.equal(f.pages[0].revoked, true);
});

test("revokes an existing view and discards a pending result on stale account, guild or disable", async () => {
    let resolve;
    let calls = 0;
    const f = fixture({ responder: async () => ++calls === 1 ? [row("initial text")]
        : await new Promise(settle => { resolve = settle; }) });
    await f.press();
    f.action.onPress(context);
    assert.equal(f.pages[0].revoked, true);
    f.place.guildId = otherGuild;
    resolve([row("wrong guild finish")]);
    await setImmediate();
    assert.equal(f.pages.length, 1);

    f.place.guildId = guild;
    f.action.onPress(context);
    f.switchAccount(otherAccount);
    f.place.currentUserId = otherAccount;
    resolve([row("old account finish")]);
    await setImmediate();
    assert.equal(f.pages.length, 1);
    f.unload();
    assert.equal(f.removed, true);
    assert.equal(f.action.visible({ ...context, currentUserId: otherAccount }), false);

    const disable = fixture({ responder: async () => [row("visible")] });
    await disable.press();
    disable.disable();
    assert.equal(disable.pages[0].revoked, true);

    const duringOpen = fixture({
        responder: async () => [row("prepared while current")],
        opened(place) { place.currentUserId = otherAccount; }
    });
    await duringOpen.press();
    assert.equal(duringOpen.pages[0].revoked, true);
});

const { DatabaseSync } = await import("node:sqlite").catch(() => ({}));

test("private previews are opt-in and available only for a scoped native contact menu", async () => {
    const f = fixture();
    assert.equal(f.privateAction.target, "user");
    f.place.guildId = null;
    f.place.channelId = null;
    assert.equal(f.privateAction.visible(privateContext), false);
    f.toggleDms(true);
    assert.equal(f.privateAction.visible(privateContext), true);
    for (const invalid of [
        { ...privateContext, target: "channel" }, { ...privateContext, id: owner, userId: owner },
        { ...privateContext, userId: otherAccount }, { ...privateContext, currentUserId: otherAccount },
        { ...privateContext, channelId: channel }, { ...privateContext, guildId: guild }
    ]) {
        assert.equal(f.privateAction.visible(invalid), false);
        await f.pressPrivate(invalid);
    }
    f.place.guildId = guild;
    await f.pressPrivate();
    assert.deepEqual(f.queries, []);
    f.unload();
    assert.equal(f.removed, true);
    assert.equal(f.removedPrivate, true);
});

test("reads only the selected account's exact direct conversation, concealing secrets and hidden rows", { skip: !DatabaseSync }, async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE messages(k TEXT PRIMARY KEY, v TEXT)");
    const put = (table, id, doc) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(id, JSON.stringify(doc));
    const direct = (id, contact, extra = {}) => put("channels", key("0", id), { id, type: 1, recipients: [{ id: contact }], ...extra });
    const add = (number, content, at = channel, extra = {}) => put("messages", key(at, id(number)),
        { id: id(number), channel_id: at, type: 0, content, author: { id: peer, username: "Cache" }, ...extra });
    put("meta", "me", { id: owner });
    direct(channel, peer);
    direct(otherChannel, otherAccount);
    direct(foreground, otherAccount, { type: 3 });
    add(1, "Message de l’interlocuteur ||masqué||");
    add(2, "Réponse de la personne connectée", channel, { type: 19, author: { id: owner, username: "Moi" } });
    add(3, "ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    add(4, "Masqué par les drapeaux", channel, { flags: 1 << 6 });
    add(5, "Masqué après suppression", channel, { deleted: true });
    add(6, "Auteur étranger", channel, { author: { id: otherAccount } });
    add(7, "Hors conversation", otherChannel);
    add(8, "Caché dans un salon de serveur", channel, { guild_id: guild });
    const f = fixture({ includeDms: true, responder: async (query, params) => db.prepare(query)
        .all(Object.fromEntries(params.map((value, index) => [index + 1, value]))) });
    // At Home the SDK omits guild and channel; the visible user menu supplies the contact.
    delete f.place.channelId;
    delete f.place.guildId;
    await f.pressPrivate();
    assert.deepEqual(f.pages[0].sections.map(item => item.text), [
        "Message de l’interlocuteur [spoiler masqué]", "Réponse de la personne connectée", "[valeur masquée]"
    ]);
    assert.deepEqual(f.queries[0].params, [owner, peer]);
    assert.deepEqual(f.queries[1].params.slice(0, 5), [owner, key("0", channel), channel, "", peer]);
    assert.equal(f.pages[0].title, "Aperçu de la conversation privée");

    f.place.channelId = foreground;
    await f.pressPrivate();
    assert.equal(f.pages.length, 2);
    direct(foreground, otherAccount, { type: 0 });
    await f.pressPrivate();
    assert.equal(f.pages.length, 2, "a foreground ID must also identify a private channel in the cache");

    f.place.channelId = null;
    direct(otherChannel, peer);
    await f.pressPrivate();
    assert.equal(f.pages.length, 2, "an ambiguous contact must not expose either conversation");
    direct(otherChannel, otherAccount);
    put("meta", "me", { id: otherAccount });
    await f.pressPrivate();
    assert.equal(f.pages.length, 2, "a different account's cache cannot be used");
});

test("private preview reads are cancelled by an account change, navigation or disabling the private option", async () => {
    const pending = Promise.withResolvers();
    let queries = 0;
    const f = fixture({ includeDms: true, responder: async () => ++queries === 1 ? [{ id: channel }] : pending.promise });
    f.place.guildId = null;
    f.place.channelId = null;
    await f.pressPrivate();
    assert.equal(queries, 2);
    f.toggleDms(false);
    f.toggleDms(true);
    f.place.channelId = otherChannel;
    f.switchAccount(otherAccount);
    pending.resolve([row("lieu devenu obsolète")]);
    await setImmediate();
    assert.deepEqual(f.pages, []);
});

test("the SQLite query exposes only recent validated text in the exact selected guild, channel and account", { skip: !DatabaseSync }, async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE messages(k TEXT PRIMARY KEY, v TEXT)");
    const channelInsert = db.prepare("INSERT INTO channels VALUES (?, ?)");
    channelInsert.run(key(guild, channel), JSON.stringify({ id: channel, type: 0, guild_id: guild }));
    channelInsert.run(key(otherGuild, otherChannel), JSON.stringify({ id: otherChannel, type: 0, guild_id: otherGuild }));
    db.prepare("INSERT INTO meta VALUES (?, ?)").run("me", JSON.stringify({ id: owner }));
    const add = (number, content, at = channel, extra = {}) => db.prepare("INSERT INTO messages VALUES (?, ?)").run(key(at, id(number)),
        JSON.stringify({ id: id(number), channel_id: at, guild_id: guild, type: 0, content, author: { username: "Cache" }, ...extra }));
    for (let number = 0; number < 12; number++) add(number, "Texte " + number);
    add(12, "Wrong channel in payload", channel, { channel_id: otherChannel });
    add(13, "Wrong guild in payload", channel, { guild_id: otherGuild });
    add(14, "System event", channel, { type: 1 });
    add(15, "Correct reply", channel, { type: 19 });
    add(16, "Other room", otherChannel, { guild_id: otherGuild });
    const f = fixture({ responder: async (query, params) => db.prepare(query)
        .all(Object.fromEntries(params.map((value, index) => [index + 1, value]))) });
    await f.press();
    assert.deepEqual(f.pages[0].sections.map(item => item.text), ["Texte 8", "Texte 9", "Texte 10", "Texte 11", "Correct reply"]);

    await f.press({ ...context, id: otherChannel, channelId: otherChannel });
    assert.equal(f.pages.length, 1, "a row in another guild cannot be previewed using an ID alone");
    db.prepare("UPDATE meta SET v = ? WHERE k = 'me'").run(JSON.stringify({ id: otherAccount }));
    await f.press();
    assert.equal(f.pages.length, 1, "a cache for a different account cannot be displayed");
    assert.equal(f.pages[0].revoked, true);
});
