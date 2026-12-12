/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerStreaks } from "../streaks.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const peer = "323456789012345678";
const anotherPeer = "423456789012345678";
const channel = "523456789012345678";
const otherChannel = "623456789012345678";
const guild = "723456789012345678";
const now = Date.parse("2026-12-12T12:00:00.000Z");
const day = 86_400_000;
const epoch = 1_420_070_400_000;
const id = (timestamp, increment = 0) => String((BigInt(timestamp - epoch) << 22n) + BigInt(increment));
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");
function messageContext(author, sequence = 1) {
    const messageId = id(now - 1_000, sequence);
    if (!author) return { currentUserId: null, channelId: null, messageId };
    return { currentUserId: account, channelId: channel, messageId, message: { id: messageId, channel_id: channel, type: 0, author: { id: author } } };
}

function fixture(t, { enabled = true, canUpdate = true, hasHeader = true } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages"]) {
        db.exec(`CREATE TABLE ${table} (k TEXT NOT NULL PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID`);
    }
    const put = (table, k, row) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`)
        .run(k, Buffer.from(JSON.stringify(row)));
    const defaultChannel = { id: channel, type: 1, recipients: [{ id: peer }] };
    put("meta", "me", { id: account });
    put("channels", key("0", channel), defaultChannel);

    const place = { currentUserId: account, channelId: channel, guildId: null };
    const settings = { streaksEnabled: enabled };
    const queries = [];
    const results = [];
    const updates = [];
    const handlers = {};
    let timestamp = now, section, schema, pending, switchAccount, cleanup;
    const host = {
        settings: { define(spec) {
            schema = spec.streaksEnabled;
            settings.streaksEnabled = schema.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            ...(hasHeader && { supportsMessageAccessoryHeader: true }),
            addMessageAccessory(registration) {
                section = registration;
                const remove = () => updates.push("removed");
                if (canUpdate) remove.update = user => updates.push(user);
                return remove;
            }
        },
        on(name, run) { handlers[name] = run; },
        gateway: { messageCreate: "messageCreate", messageDelete: "messageDelete", messageDeleteBulk: "messageDeleteBulk" },
        stores: { async sql(query, ...values) {
            queries.push(values);
            const args = Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value]));
            const rows = db.prepare(query).all(args);
            results.push(rows);
            if (pending) await pending;
            return rows;
        } },
        fetch() { assert.fail("Streaks must work from local cache only"); },
        onAccountSwitch(change) { switchAccount = change; },
        onUnload(unload) { cleanup = unload; }
    };
    const module = registerStreaks(host, { enabled }, () => timestamp);
    return {
        module, place, queries, results, handlers, updates, put, host,
        get schema() { return schema; },
        get section() { return section; },
        render(overrides = {}, author, sequence) { return section.render({ ...messageContext(author, sequence), ...overrides }); },
        message(sender, days = 0, overrides = {}, increment = 0) {
            const messageId = id(now - days * day - 1_000, increment);
            put("messages", key(channel, messageId), {
                id: messageId, channel_id: channel, author: { id: sender }, type: 0, content: "Contenu à ne pas lire", ...overrides
            });
            return messageId;
        },
        setChannel(overrides) { put("channels", key("0", channel), { ...defaultChannel, ...overrides }); },
        toggle(value) { settings.streaksEnabled = value; schema.onChange(); },
        switchTo(value) { place.currentUserId = value; switchAccount(value); },
        defer(promise) { pending = promise; },
        clock(time) { timestamp = time; },
        unload() { cleanup(); }
    };
}

test("provides an opt-in native header accessory, exposing only a local two-way day count", async t => {
    const f = fixture(t, { enabled: false });
    f.message(account);
    f.message(peer, 0, {}, 1);
    f.message(account, 1);
    f.message(peer, 1, { type: 19 }, 1);
    assert.equal(f.module.title, "Streaks");
    assert.equal(f.schema.default, false);
    assert.equal(await f.render(), undefined);
    assert.deepEqual(f.queries, []);
    f.toggle(true);
    assert.deepEqual(await f.render(), { text: "Série DM · 2 j (cache)" });
    assert.equal(f.section.placement, "header");
    assert.equal(f.queries.length, 1);
    assert.equal(f.results[0].length, 4);
    assert.deepEqual(Object.keys(f.results[0][0]).sort(), ["id", "peer", "side"]);
});

test("ends on yesterday when today's exchange is incomplete and expires across an empty day", async t => {
    const f = fixture(t);
    f.message(peer);
    for (const offset of [1, 2, 4]) {
        f.message(peer, offset);
        f.message(account, offset, {}, 1);
    }
    assert.deepEqual(await f.render({}, undefined, 0), { text: "Série DM · 2 j (cache)" });
    f.clock(now + day);
    assert.equal(await f.render(), undefined);
});

test("excludes foreign or ephemeral data, automation, deleted rows and messages from the future", async t => {
    const f = fixture(t);
    f.message(account);
    f.message(peer, 0, { flags: 1 << 6 }, 1);
    f.message(peer, 0, { author: { id: peer, bot: true } }, 2);
    f.message(peer, 0, { deleted: true }, 3);
    f.message(peer, 0, { webhook_id: peer }, 4);
    f.message(peer, 0, { channel_id: otherChannel }, 5);
    f.message(peer, 0, { guild_id: guild }, 6);
    f.message(peer, 0, { type: 21 }, 7);
    f.message(peer, 0, { flags: 1 << 14 }, 8);
    f.message(anotherPeer, 0, {}, 9);
    f.message(peer, 0, { id: id(now - 1_000, 20) }, 10);
    f.message(peer, -1);
    assert.equal(await f.render(), undefined);
    assert.equal(f.results[0].length, 1);
    f.message(peer, 0, {}, 11);
    f.handlers.messageCreate({ channel_id: channel, author: { id: peer } });
    assert.deepEqual(await f.render({}, undefined, 11), { text: "Série DM · 1 j (cache)" });
});

test("does not compute a streak in groups, servers, other accounts, or mismatched message authors", async t => {
    const f = fixture(t);
    f.message(account);
    f.message(peer, 0, {}, 1);
    for (const badContext of [
        { currentUserId: otherAccount }, { channelId: otherChannel }, { guildId: guild }, { messageId: "invalid" }
    ]) assert.equal(await f.render(badContext), undefined);
    f.place.guildId = guild;
    assert.equal(await f.render(), undefined);
    assert.deepEqual(f.queries, []);
    f.place.guildId = null;

    assert.equal(await f.render({}, account), undefined);
    assert.equal(await f.render({}, anotherPeer), undefined);
    for (const replacement of [
        { type: 3 }, { guild_id: guild }, { recipients: [{ id: peer }, { id: anotherPeer }] },
        { recipients: [{ id: peer, bot: true }] }, { recipients: undefined },
        { nsfw: true }, { flags: 1 << 17 }, { deleted: true }
    ]) {
        f.setChannel(replacement);
        f.handlers.messageDelete({ channel_id: channel });
        assert.equal(await f.render(), undefined);
    }
    f.setChannel({});
    f.put("meta", "me", { id: otherAccount });
    f.handlers.messageDelete({ channel_id: channel });
    assert.equal(await f.render(), undefined);
});

test("limits the indexed DM scan to 256 recent rows and at most 100 consecutive UTC days", async t => {
    const f = fixture(t);
    for (let offset = 0; offset < 102; offset++) {
        f.message(peer, offset);
        f.message(account, offset, {}, 1);
    }
    assert.deepEqual(await f.render({}, undefined, 0), { text: "Série DM · 100 j (cache)" });

    for (let increment = 2; increment < 258; increment++) f.message(account, 0, {}, increment);
    f.handlers.messageCreate({ channel_id: channel, author: { id: account } });
    assert.equal(await f.render({}, undefined, 0), undefined);
    assert.equal(f.results.at(-1).length, 256);
});

test("invalidates only matching DM updates and removes native hooks on unload", async t => {
    const f = fixture(t);
    f.message(account);
    assert.equal(await f.render(), undefined);
    f.handlers.messageCreate({ channel_id: otherChannel, author: { id: peer } });
    f.handlers.messageCreate({ channel_id: channel, guild_id: guild, author: { id: peer } });
    f.handlers.messageCreate({ channel_id: channel, author: { id: anotherPeer } });
    assert.deepEqual(f.updates, []);
    f.handlers.messageCreate({ channel_id: channel, author: { id: peer } });
    await f.render();
    f.handlers.messageDeleteBulk({ channel_id: channel });
    assert.deepEqual(f.updates, [undefined, undefined]);
    f.unload();
    f.handlers.messageDelete({ channel_id: channel });
    assert.deepEqual(f.updates, [undefined, undefined, "removed"]);
    assert.equal(await f.render(), undefined);
});

test("discards asynchronous results after a switch, place change, toggle, day rollover or unload", async t => {
    for (const change of [
        f => { f.switchTo(otherAccount); f.switchTo(account); },
        f => { f.place.channelId = otherChannel; },
        f => { f.toggle(false); f.toggle(true); },
        f => { f.clock(now + day); },
        f => f.unload()
    ]) {
        const f = fixture(t);
        f.message(account);
        f.message(peer, 0, {}, 1);
        let release;
        f.defer(new Promise(resolve => { release = resolve; }));
        const rendering = f.render();
        assert.equal(f.queries.length, 1);
        change(f);
        release();
        assert.equal(await rendering, undefined);
    }
});

test("requires foreground, refreshable native header accessories and read-only cache capabilities", t => {
    const f = fixture(t, { canUpdate: false });
    assert.equal(f.module, undefined);
    assert.deepEqual(f.updates, ["removed"]);
    const oldSdk = fixture(t, { hasHeader: false });
    assert.equal(oldSdk.module, undefined);
    assert.equal(oldSdk.section, undefined);
    assert.equal(registerStreaks({ ...f.host, stores: undefined }), undefined);
    assert.equal(registerStreaks({ ...f.host, ui: { ...f.host.ui, currentPlace: undefined } }), undefined);
});

test("coalesces concurrent and subsequent headers of the same DM into a single scoped query", async t => {
    const f = fixture(t);
    f.message(account);
    for (let i = 1; i <= 41; i++) f.message(peer, 0, {}, i);
    let release;
    f.defer(new Promise(resolve => { release = resolve; }));
    const first = f.render();
    const mislabeled = f.render({}, anotherPeer, 1);
    const rest = Array.from({ length: 40 }, (_, i) => f.render({}, undefined, i + 2));
    assert.equal(f.queries.length, 1);
    release();
    const expected = { text: "Série DM · 1 j (cache)" };
    assert.deepEqual(await first, expected);
    assert.equal(await mislabeled, undefined);
    assert.deepEqual(await Promise.all(rest), Array.from({ length: 40 }, () => expected));
    assert.deepEqual(await f.render(), expected);
    assert.equal(f.queries.length, 1);
});

test("uses the minimal native context only for verified peer-side messages of the active DM", async t => {
    const f = fixture(t);
    const own = f.message(account);
    const verified = f.message(peer, 0, {}, 1);
    const nonmember = f.message(anotherPeer, 0, {}, 2);
    const hidden = f.message(peer, 0, { flags: 1 << 6 }, 3);
    const uncached = id(now - 1_000, 4);
    const foreign = id(now - 1_000, 5);
    f.put("messages", key(otherChannel, foreign), { id: foreign, channel_id: otherChannel, author: { id: peer }, type: 0 });

    const expected = { text: "Série DM · 1 j (cache)" };
    assert.deepEqual(await f.render({ messageId: verified }), expected);
    assert.deepEqual(await f.render({}, peer, 1), expected);
    for (const bad of [own, nonmember, hidden, uncached, foreign]) {
        assert.equal(await f.render({ messageId: bad }), undefined);
    }
    assert.equal(await f.render({}, anotherPeer, 1), undefined);
    assert.equal(f.queries.length, 1);
});
