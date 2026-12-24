/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { readMessagePeeks } from "../message-peek-cache.mts";
import { registerMessagePeek } from "../message-peek.mts";

const account = "100000000000000001";
const second = "100000000000000002";
const friend = "100000000000000003";
const guest = "100000000000000004";
const guildId = "200000000000000001";
const discordEpoch = 1420070400000;
const now = Date.UTC(2026, 11, 13, 12);
const stamp = minutes => String(BigInt(now - minutes * 60_000 - discordEpoch) << 22n);
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");
const dmId = index => String(300000000000000000n + BigInt(index));

function fixture(t, { defaults = { enabled: true }, support = true, readGate } = {}) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB)");
    const reads = [];
    const pages = [];
    const timers = [];
    const notices = [];
    const menus = new Map();
    const settings = {};
    let place = { currentUserId: account, channelId: dmId(1), guildId: null };
    let masked = false;
    let clock = now;
    let schema, onAccount, onUnload;
    function put(table, k, row) { database.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(k, JSON.stringify(row)); }
    const owner = id => put("meta", "me", { id });
    owner(account);
    function channel(id, last, fields = {}) {
        put("channels", key("0", id), {
            id, type: 1, last_message_id: last, recipients: [{ id: friend, global_name: "Ari" }], ...fields
        });
    }
    function message(channelId, id, fields = {}) {
        put("messages", key(channelId, id), { id, channel_id: channelId, type: 0, author: { id: friend, username: "ari" }, ...fields });
    }
    const stores = { async sql(query, ...values) {
        reads.push(values);
        if (readGate) await readGate();
        return database.prepare(query).all(Object.fromEntries(values.map((value, i) => [`?${i + 1}`, value])));
    } };
    const feature = registerMessagePeek({
        stores,
        settings: { define(spec) {
            schema = spec;
            for (const [field, { default: value }] of Object.entries(spec)) settings[field] = value;
            return settings;
        } },
        ui: {
            addMenuAction(action) { menus.set(action.target, action); return () => menus.delete(action.target); },
            supportsRevocablePageOnClose: support,
            currentPlace: () => ({ ...place }),
            openRevocablePage(opts) {
                const page = { ...opts, closed: false, revoke() { page.closed = true; opts.onClose(); } };
                pages.push(page);
                return page;
            },
            toast(text) { notices.push(text); }
        },
        sleep(ms) { return new Promise(resolve => timers.push({ ms, resolve })); },
        onAccountSwitch(fn) { onAccount = fn; },
        onUnload(fn) { onUnload = fn; }
    }, defaults, () => !masked, () => clock);
    return {
        feature, owner, channel, message, stores, reads, pages, notices, menus,
        set(key, value) { settings[key] = value; schema[key].onChange(); },
        browse() { schema.messagePeekOpen.onPress(); },
        switchTo(id) { place.currentUserId = id; onAccount(id); },
        changePlace(value) { place = value; },
        mask() { masked = true; },
        unload() { onUnload(); },
        async tick(elapsed = 750) {
            const timer = timers.shift();
            assert.equal(timer.ms, 750);
            clock += elapsed;
            timer.resolve();
            await setImmediate();
        }
    };
}

test("a private menu scopes the preview and refresh to that one conversation", async t => {
    const f = fixture(t);
    f.channel(dmId(1), stamp(7));
    f.message(dmId(1), stamp(7), { content: "direct" });
    f.channel(dmId(2), stamp(2), { type: 3, name: "groupe", recipients: [{ id: friend }, { id: guest }] });
    f.message(dmId(2), stamp(2), { content: "collectif" });
    for (const [target, id, text] of [["user", friend, "direct"], ["channel", dmId(2), "collectif"]]) {
        const action = f.menus.get(target);
        const context = { target, id, currentUserId: account, [target + "Id"]: id };
        assert.ok(action.visible(context));
        assert.equal(action.visible({ ...context, guildId }), false);
        assert.equal(action.visible({ ...context, currentUserId: guest }), false);
        action.onPress(context);
        await setImmediate();
        assert.equal(f.pages.at(-1).sections.length, 2);
        assert.ok(f.pages.at(-1).sections[0].text.endsWith(text));
        f.pages.at(-1).sections[1].buttons[0].onPress();
        await setImmediate();
        assert.equal(f.pages.at(-1).sections.length, 2);
        assert.ok(f.pages.at(-1).sections[0].text.endsWith(text));
    }
    f.mask();
    f.menus.get("user").onPress({ target: "user", id: friend, userId: friend, currentUserId: account });
    assert.equal(f.reads.length, 4);
    f.unload();
    assert.equal(f.menus.size, 0);
});

test("previews the newest direct and group messages with the cached author and relative time", async t => {
    const f = fixture(t);
    f.channel(dmId(1), stamp(7));
    f.message(dmId(1), stamp(7), { content: "salut !" });
    f.channel(dmId(2), stamp(2), { type: 3, name: "Les copains", recipients: [{ id: friend }, { id: guest }] });
    f.message(dmId(2), stamp(2), { author: { id: account }, attachments: [{ filename: "private-filename.png" }] });
    f.channel(dmId(3), stamp(1));
    f.message(dmId(3), stamp(1), { flags: 1 << 13 });
    f.browse();
    await setImmediate();
    const [{ sections }] = f.pages;
    assert.deepEqual(sections.slice(0, -1), [
        { type: "text", title: "Ari · 1 min", text: "ari · Message vocal" },
        { type: "text", title: "Les copains · 2 min", text: "Toi · Une pièce jointe" },
        { type: "text", title: "Ari · 7 min", text: "ari · salut !" }
    ]);
    assert.doesNotMatch(JSON.stringify(sections), /private-filename|1000000000/);
    assert.deepEqual(f.reads, [[account, "all"]]);
});

test("never falls back to older cached text, a different account, hidden rows, or non-members", async t => {
    const f = fixture(t);
    f.channel(dmId(1), stamp(2));
    f.message(dmId(1), stamp(3), { content: "earlier shouldn't appear" });
    for (const [index, [room, message]] of [
        [{ is_message_request: true }, {}], [{ is_spam: true }, {}], [{ flags: 1 << 17 }, {}],
        [{ redacted: true }, {}], [{}, { deleted: true }], [{}, { author: { id: guest } }], [{}, { flags: 1 << 6 }],
        [{}, { channel_id: dmId(999) }], [{}, { guild_id: guildId }], [{}, { ephemeral: true }],
        [{ recipients: [{ id: account }] }, { author: { id: account } }],
        [{ type: 3, recipients: [{ id: "unknown" }] }, { author: { id: account } }],
        [{}, { author: { id: friend, system: true } }]
    ].entries()) {
        const id = dmId(index + 2);
        f.channel(id, stamp(index + 3), room);
        f.message(id, stamp(index + 3), { content: "not displayed", ...message });
    }
    assert.deepEqual(await readMessagePeeks(f.stores, account, false), []);
    f.owner(second);
    assert.equal(await readMessagePeeks(f.stores, account, false), undefined);
});

test("masks sensitive values, links and spoilers in the native overview", async t => {
    const f = fixture(t);
    f.channel(dmId(1), stamp(2));
    f.message(dmId(1), stamp(2), { content: "un ||secret|| et https://example.invalid/path?secret=hidden" });
    f.channel(dmId(2), stamp(3), { type: 3, name: "Noms de gens" });
    f.message(dmId(2), stamp(3), { content: "password: fixtures-secret-password" });
    f.channel(dmId(3), stamp(4));
    f.message(dmId(3), stamp(4), { content: "https://tenor.com/view/exemple" });
    const rows = await readMessagePeeks(f.stores, account, false);
    assert.deepEqual(rows.map(row => row.preview), ["un [spoiler] et [lien]", "[contenu masqué]", "GIF"]);
});

test("enables the settings sheet and validates muted cache state when requested", async t => {
    const unavailable = fixture(t, { support: false });
    assert.equal(unavailable.feature, undefined);
    const f = fixture(t, { defaults: { hideMuted: true } });
    f.browse();
    assert.deepEqual(f.reads, []);
    f.set("messagePeekEnabled", true);
    const states = [true, false, undefined];
    for (const [index, muted] of states.entries()) {
        const id = dmId(index + 1);
        f.channel(id, stamp(index + 1), { muted });
        f.message(id, stamp(index + 1), { content: `text ${index}` });
    }
    f.browse();
    await setImmediate();
    assert.deepEqual(f.reads, [[account, "unmuted"]]);
    assert.match(JSON.stringify(f.pages[0].sections), /text 1/);
    assert.doesNotMatch(JSON.stringify(f.pages[0].sections), /text [02]/);
    f.set("messagePeekHideMuted", false);
    assert.ok(f.pages[0].closed);
    f.browse();
    await setImmediate();
    assert.match(JSON.stringify(f.pages[1].sections), /text 0.*text 1.*text 2/);
});

test("revokes private contents on navigation, masking, and account switches including during a cache read", async t => {
    const f = fixture(t);
    f.channel(dmId(1), stamp(2));
    f.message(dmId(1), stamp(2), { content: "preview" });
    f.browse();
    await setImmediate();
    f.changePlace({ currentUserId: account, guildId, channelId: dmId(2) });
    await f.tick();
    assert.ok(f.pages[0].closed);
    f.browse();
    await setImmediate();
    f.mask();
    await f.tick();
    assert.ok(f.pages[1].closed);
    f.browse();
    assert.equal(f.reads.length, 2);

    const gate = Promise.withResolvers();
    const pending = fixture(t, { readGate: () => gate.promise });
    pending.browse();
    pending.switchTo(second);
    pending.switchTo(account);
    gate.resolve();
    await setImmediate();
    assert.deepEqual(pending.pages, []);
    pending.unload();
    pending.browse();
    assert.equal(pending.reads.length, 1);
});

test("updates from the exact latest row when requested and bounds the overview at 25 conversations", async t => {
    const f = fixture(t);
    for (let index = 1; index <= 30; index++) {
        f.channel(dmId(index), stamp(index));
        f.message(dmId(index), stamp(index), { content: `cache ${index}` });
    }
    f.browse();
    await setImmediate();
    const original = f.pages[0];
    assert.equal(original.sections.length, 26);
    assert.match(original.sections[0].text, /cache 1$/);
    assert.match(original.sections[24].text, /cache 25$/);
    f.channel(dmId(1), stamp(0));
    f.message(dmId(1), stamp(0), { content: "nouveau" });
    original.sections.at(-1).buttons[0].onPress();
    await setImmediate();
    assert.ok(original.closed);
    assert.match(f.pages[1].sections[0].text, /nouveau$/);
});

test("expires an open snapshot so deleted cached messages cannot remain indefinitely", async t => {
    const f = fixture(t);
    f.channel(dmId(1), stamp(1));
    f.message(dmId(1), stamp(1), { content: "snapshot" });
    f.browse();
    await setImmediate();
    await f.tick(59_000);
    assert.equal(f.pages[0].closed, false);
    f.message(dmId(1), stamp(1), { content: "snapshot", deleted: true });
    await f.tick(1_000);
    assert.equal(f.pages[0].closed, true);
    f.pages[0].sections.at(-1).buttons[0].onPress();
    assert.equal(f.reads.length, 1);
    f.browse();
    await setImmediate();
    assert.match(f.pages[1].sections[0].text, /Aucun message récent vérifiable/);
});
