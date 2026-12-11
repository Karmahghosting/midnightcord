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
const id = delta => String(222222222222222230n + BigInt(delta));
const pad = value => value.padStart(20, "0");
const key = (prefix, value) => pad(prefix) + ":" + pad(value);
const context = { id: channel, channelId: channel, target: "channel", currentUserId: owner };
const row = (content, number = 1) => ({ id: id(number), author: "Test", channel, content });

function fixture({ responder = async () => [], stock = false, enabled = true, opened } = {}) {
    let action, schema, switchAccount, unload;
    let removed = false;
    const place = { channelId: foreground, guildId: guild, currentUserId: owner };
    const states = { previewMessageEnabled: enabled };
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
                action = spec;
                return () => { removed = true; };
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
    }, { enabled });
    return {
        result, action, place, queries, pages, toasts, timers, switchAccount, unload,
        get removed() { return removed; },
        disable() { states.previewMessageEnabled = false; schema.previewMessageEnabled.onChange(); },
        async press(selected = context) { action.onPress(selected); await setImmediate(); }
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
