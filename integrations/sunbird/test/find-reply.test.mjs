/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerFindReply } from "../find-reply.mts";
import preferencesModule from "../preferences.ts";

const account = "222222222222222221";
const otherAccount = "222222222222222222";
const author = "222222222222222223";
const respondent = "222222222222222224";
const channel = "222222222222222225";
const otherChannel = "222222222222222226";
const guild = "222222222222222227";
const id = "222222222222222228";
const next = delta => String(BigInt(id) + (BigInt(delta) << 22n));
const pad = value => value.padStart(20, "0");
const key = (channel, id) => pad(channel) + ":" + pad(id);
const original = { messageId: id, currentUserId: account, channelId: channel, message: { id, channel_id: channel, author: { id: author } } };
const reply = offset => ({ id: next(offset) });
const destination = (offset, place = guild) => `discord://-/channels/${place}/${channel}/${next(offset)}`;

function fixture(defaults, responder = async () => [], location = { currentUserId: account, channelId: channel, guildId: guild }) {
    let action, switchAccount, unload, schema;
    let removed = false;
    const values = {};
    const opened = [];
    const pages = [];
    const toasts = [];
    const requests = [];
    registerFindReply({
        settings: { define(spec) {
            schema = spec;
            for (const [key, options] of Object.entries(spec)) values[key] = options.default;
            return values;
        } },
        stores: { async sql(query, ...params) {
            requests.push({ query, params });
            return responder(query, params);
        } },
        ui: {
            currentPlace() { return location; },
            addMessageAction(options) {
                action = options;
                return () => { removed = true; };
            },
            openUrl(url) { opened.push(url); },
            openPage(options) {
                assert.ok(options.sections.every(section => section.type === "buttons" && Array.isArray(section.buttons)));
                const page = { ...options, closed: false, close() { this.closed = true; } };
                pages.push(page);
                return page;
            },
            toast(value) { toasts.push(value); }
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, defaults);
    return {
        action, pages, opened, toasts, requests, values, switchAccount, unload, location,
        get removed() { return removed; },
        change(setting, value) { values[setting] = value; schema[setting].onChange(); },
        async press(context = original) { action.onPress(context); await setImmediate(); }
    };
}

test("the Classic options are portable for the standalone bundle, with original display defaults", async () => {
    const disabled = fixture();
    assert.equal(await disabled.action.visible(original), false);
    assert.equal(disabled.requests.length, 0);
    const { readSunbirdPreferencesFromObject } = preferencesModule;
    const backup = { enabled: true, includePings: true, includeAuthor: true, hideButtonIfNoReply: false };
    const preferences = readSunbirdPreferencesFromObject({ plugins: { FindReply: { ...backup, extra: true } } }, { preserveMissing: true });
    assert.deepEqual(preferences.FindReply, backup);
    const enabled = fixture(preferences.FindReply);
    assert.equal(await enabled.action.visible(original), true);
    assert.equal(enabled.requests.length, 0);
    await enabled.press();
    assert.equal(enabled.toasts.length, 1);
    assert.deepEqual(enabled.requests[0].params, [account, key(guild, channel), channel, guild,
        key(channel, id), key(channel, String(((BigInt(id) >> 22n) + 1n) << 22n)), author, "1", "1"]);
});

test("uses the current selected cached message and hides the action on empty or invalid sources", async () => {
    const native = fixture({ enabled: true });
    for (const context of [
        { ...original, currentUserId: null },
        { ...original, channelId: otherChannel },
        { ...original, messageId: id + "\n" },
        { ...original, message: undefined }
    ]) {
        assert.equal(await native.action.visible(context), false);
        await native.press(context);
    }
    assert.equal(native.requests.length, 0);
    assert.equal(native.action.visible(original), true);
    await setImmediate();
    assert.equal(native.action.visible(original), false);
    native.switchAccount(otherAccount);
    await native.press(original);
    assert.equal(native.requests.length, 1);
    assert.equal(native.opened.length, 0);
});

test("opens the earliest reply and allows navigation through paginated results without stale actions", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => reply(i + 1));
    const native = fixture({ enabled: true }, async query => query.includes("AS present") ? [{ present: 1 }, { present: 1 }] : rows);
    assert.equal(await native.action.visible(original), true);
    await native.press();
    assert.deepEqual(native.opened, [destination(1)]);
    const first = native.pages[0];
    assert.equal(first.title, "Réponses en cache");
    const firstButtons = first.sections.flatMap(section => section.buttons);
    firstButtons.find(button => button.label === "Suivantes").onPress();
    const second = native.pages[1];
    assert.equal(first.closed, true);
    const secondButtons = second.sections.flatMap(section => section.buttons);
    firstButtons.find(button => button.label === "Réponse 2").onPress();
    secondButtons.find(button => button.label === "Réponse 12").onPress();
    await setImmediate();
    assert.deepEqual(native.opened, [destination(1), destination(12)]);
    assert.deepEqual(native.requests.at(-1).params, [account, key(guild, channel), channel, guild,
        key(channel, id), key(channel, next(12)), author]);
    native.switchAccount(otherAccount);
    secondButtons.find(button => button.label === "Réponse 11").onPress();
    await setImmediate();
    assert.equal(second.closed, true);
    assert.deepEqual(native.opened, [destination(1), destination(12)]);
    native.unload();
    assert.equal(native.removed, true);
});

test("trusts neither bad link components nor a result completed after account switch", async () => {
    const malformed = fixture({ enabled: true }, async () => [
        { id: next(1) + "/unsafe" },
        { id: "junk" },
        reply(2)
    ], { currentUserId: account, channelId: channel });
    await malformed.press();
    assert.deepEqual(malformed.opened, [destination(2, "@me")]);
    let resolve;
    const native = fixture({ enabled: true }, () => new Promise(settle => { resolve = settle; }));
    native.action.onPress(original);
    native.switchAccount(otherAccount);
    resolve([reply(1)]);
    await setImmediate();
    assert.deepEqual(native.opened, []);
});

test("a reply lookup cannot navigate after the viewer changes channels on the same account", async () => {
    let finish;
    const native = fixture({ enabled: true }, () => new Promise(resolve => { finish = resolve; }));
    native.action.onPress(original);
    native.location.channelId = otherChannel;
    finish([reply(1)]);
    await setImmediate();
    assert.deepEqual(native.opened, []);
    assert.deepEqual(native.pages, []);
    assert.equal(native.action.visible(original), false);
});

const { DatabaseSync } = await import("node:sqlite").catch(() => ({}));
test("the DM lookup reads the owned conversation row and opens a native Discord link", { skip: !DatabaseSync }, async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE messages(k TEXT PRIMARY KEY, v TEXT)");
    db.prepare("INSERT INTO meta VALUES (?,?)").run("me", JSON.stringify({ id: account }));
    const ownChannel = { id: channel, type: 1 };
    const setChannel = row => db.prepare("INSERT OR REPLACE INTO channels VALUES (?,?)").run(key("", channel), JSON.stringify(row));
    setChannel(ownChannel);
    const add = (messageId, from, reference) => db.prepare("INSERT INTO messages VALUES (?,?)").run(key(channel, messageId),
        JSON.stringify({ id: messageId, channel_id: channel, author: { id: from }, message_reference: { message_id: reference } }));
    add(id, author);
    add(next(1), respondent, id);
    const native = fixture({ enabled: true }, async (query, params) => db.prepare(query)
        .all(Object.fromEntries(params.map((value, index) => [index + 1, value]))), { currentUserId: account, channelId: channel });
    await native.press();
    assert.deepEqual(native.opened, [destination(1, "@me")]);
    setChannel({ ...ownChannel, type: 0, guild_id: guild });
    await native.press();
    assert.deepEqual(native.opened, [destination(1, "@me")]);
});
test("SQLite bounds matching to the same account, channel, source author and later timestamps", { skip: !DatabaseSync }, async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE messages(k TEXT PRIMARY KEY, v TEXT)");
    db.prepare("INSERT INTO meta VALUES (?,?)").run("me", JSON.stringify({ id: account }));
    db.prepare("INSERT INTO channels VALUES (?,?)").run(key(guild, channel), JSON.stringify({ id: channel, guild_id: guild, type: 0 }));
    const add = (messageId, from, reference, content, at = channel, extra = {}) => db.prepare("INSERT INTO messages VALUES (?,?)").run(key(at, messageId),
        JSON.stringify({ id: messageId, channel_id: at, guild_id: guild, author: { id: from }, message_reference: { message_id: reference }, content, ...extra }));
    add(id, author);
    add(next(5), respondent, id);
    add(next(2), respondent, id);
    add(String(BigInt(id) + 1n), respondent, id);
    add(next(-5), respondent, id);
    add(next(-2), author);
    add(next(3), respondent, next(-2));
    add(next(4), respondent, undefined, `<@${author}>`);
    add(next(1), respondent, id, undefined, otherChannel);
    add(next(6), respondent, id, undefined, channel, { channel_id: otherChannel });
    add(next(7), respondent, id, undefined, channel, { flags: 64 });
    add(next(8), respondent, id, undefined, channel, { deleted: true });
    add(next(9), respondent, id, undefined, channel, { message_reference: { message_id: id, channel_id: otherChannel } });
    add(next(10), respondent, id, undefined, channel, { message_reference: { message_id: id, type: 1 } });
    const native = fixture({ enabled: true }, async (query, params) => db.prepare(query)
        .all(Object.fromEntries(params.map((value, index) => [index + 1, value]))));
    await native.press();
    assert.deepEqual(native.opened, [destination(2)]);
    assert.deepEqual(native.pages.at(-1).sections.flatMap(section => section.buttons).map(button => button.label), ["Réponse 1", "Réponse 2"]);
    native.change("findReplyIncludePings", true);
    native.change("findReplyIncludeAuthor", true);
    await native.press();
    assert.deepEqual(native.pages.at(-1).sections.flatMap(section => section.buttons).map(button => button.label),
        ["Réponse 1", "Réponse 2", "Réponse 3", "Réponse 4"]);
    native.pages.at(-1).sections[1].buttons[0].onPress();
    await setImmediate();
    assert.deepEqual(native.opened, [destination(2), destination(2), destination(3)]);
    assert.equal(await native.action.visible({ ...original, currentUserId: otherAccount }), false);
    const wrongAuthor = { ...original, message: { ...original.message, author: { id: respondent } } };
    assert.equal(native.action.visible(wrongAuthor), true);
    await setImmediate();
    assert.equal(native.action.visible(wrongAuthor), false);
});
