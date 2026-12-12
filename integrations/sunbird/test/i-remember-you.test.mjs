/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerIRememberYou } from "../i-remember-you.mts";

const userId = "123456789012345678";
const otherAccount = "223456789012345678";
const channelId = "323456789012345678";
const guildId = "423456789012345678";
const messageId = "523456789012345678";
const parentId = "623456789012345678";
const contact = { id: "723456789012345678", username: "alice" };
const replyTo = { id: "823456789012345678", username: "leon" };
const storagePrefix = "midnightcord.i-remember-you.v1:";
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t, { enabled = true, supported = true } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB);"
        + "CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE guilds(k TEXT PRIMARY KEY, v BLOB)");
    function insert(table, recordId, value) {
        db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(recordId, Buffer.from(JSON.stringify(value)));
    }
    let activeUser = userId;
    let activeGuild = guildId;
    let activeChannel = channelId;
    let schema, receive, accountSwitch, unload, delay;
    let pick = async () => 1;
    const settings = {};
    const records = new Map();
    const calls = { pages: [], copies: [], reads: [], toasts: [], choices: [], sleeps: [] };
    const signal = Symbol("messageCreate");
    const host = {
        settings: { define(spec) {
            schema = spec;
            settings.iRememberYouEnabled = spec.iRememberYouEnabled.default;
            return settings;
        } },
        storage: {
            get: id => records.get(id),
            set: (id, value) => records.set(id, structuredClone(value)),
            delete: id => records.delete(id)
        },
        stores: { async sql(query, ...values) {
            calls.reads.push(values);
            await delay?.();
            return db.prepare(query).all(Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value])));
        } },
        gateway: { messageCreate: signal },
        on(event, handler) { assert.equal(event, signal); receive = handler; },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; },
        async sleep(ms) { calls.sleeps.push(ms); },
        ui: {
            supportsRevocablePageOnClose: supported,
            currentPlace: () => ({ currentUserId: activeUser, channelId: activeChannel, guildId: activeGuild }),
            openRevocablePage(spec) {
                const panel = { spec, revoked: false, revoke() { this.revoked = true; spec.onClose(); } };
                calls.pages.push(panel);
                return panel;
            },
            choose(options) { calls.choices.push(options); return pick(); },
            copy(text) { calls.copies.push(text); },
            toast(message) { calls.toasts.push(message); }
        }
    };
    const plugin = registerIRememberYou(host, { enabled });
    insert("meta", "me", { id: userId });
    insert("channels", key(guildId, channelId), { id: channelId, guild_id: guildId, type: 0 });
    insert("guilds", guildId.padStart(20, "0"), { properties: { name: "Sciences" } });
    return {
        plugin, calls,
        get page() { return calls.pages.at(-1); },
        records: id => records.get(storagePrefix + (id ?? userId)),
        seed: (data, id = userId) => records.set(storagePrefix + id, data),
        owner(id) { insert("meta", "me", { id }); },
        switch(id, updateForeground = true) {
            if (updateForeground) activeUser = id;
            accountSwitch(id);
        },
        place(channel, guild) { activeChannel = channel; activeGuild = guild; },
        putChannel(guild, channel, record) { insert("channels", key(guild ?? "", channel), record); },
        putMessage(overrides = {}, guild = guildId) {
            const message = {
                id: messageId, channel_id: channelId, guild_id: guild, type: 0, author: { id: userId }, mentions: [contact],
                content: "CORPS DU MESSAGE À NE JAMAIS CONSERVER",
                ...overrides
            };
            insert("messages", key(message.channel_id, message.id), message);
            return { id: message.id, channel_id: message.channel_id, guild_id: message.guild_id,
                author: message.author, type: message.type, mentions: message.mentions };
        },
        receive: event => receive(event),
        setEnabled(value) { settings.iRememberYouEnabled = value; schema.iRememberYouEnabled.onChange(); },
        browse() { schema.iRememberYouOpen.onPress(); },
        pick(fn) { pick = fn; },
        holdRead() {
            let release;
            const wait = new Promise(resolve => { release = resolve; });
            delay = () => wait;
            return () => { delay = undefined; release(); };
        },
        unload() { unload(); }
    };
}

function buttons(panel) {
    return panel.spec.sections.flatMap(section => section.buttons ?? []);
}

test("records usernames and the verified server for an explicit opt-in account", async t => {
    const f = fixture(t, { enabled: false });
    const event = f.putMessage({ mentions: [contact, contact, { ...replyTo, bot: true }, { id: userId, username: "self" }] });
    f.receive(event);
    assert.equal(f.calls.reads.length, 0);
    f.setEnabled(true);
    f.receive(event);
    await setImmediate();
    assert.deepEqual(f.records().map(({ seenAt, ...record }) => record), [
        { user: contact.id, username: contact.username, guild: guildId, guildName: "Sciences" }
    ]);
    assert.equal(f.records()[0].seenAt > 0, true);
    assert.equal(JSON.stringify(f.records()).includes("CORPS DU MESSAGE"), false);
    f.plugin.buttons[0].onPress();
    assert.deepEqual(f.page.spec.sections[0], { type: "text", title: "alice", text: "Sciences" });
    buttons(f.page)[0].onPress();
    assert.deepEqual(f.calls.copies, [contact.id]);
});

test("records the same-channel reply author in a DM and refuses hidden or cross-channel parents", async t => {
    const f = fixture(t);
    f.place(channelId, null);
    f.putChannel(null, channelId, { id: channelId, type: 1 });
    const parent = { author: replyTo, id: parentId, channel_id: channelId };
    const source = {
        type: 19, mentions: [], message_reference: { channel_id: channelId, message_id: parentId }
    };
    f.receive(f.putMessage({ ...source, referenced_message: { ...parent, flags: 1 << 6 } }, null));
    await setImmediate();
    assert.equal(f.records(), undefined);
    f.receive(f.putMessage({ ...source, referenced_message: { ...parent, channel_id: guildId } }, null));
    await setImmediate();
    assert.equal(f.records(), undefined);
    f.receive(f.putMessage({ ...source, referenced_message: parent }, null));
    await setImmediate();
    assert.deepEqual(f.records().map(({ user, guild }) => ({ user, guild })), [{ user: replyTo.id, guild: null }]);
    f.browse();
    assert.equal(f.page.spec.sections[0].text, "Messages privés");
});

test("skips busy and unrelated events, and verifies own cached message and account before recording", async t => {
    const f = fixture(t);
    const event = f.putMessage();
    f.receive({ ...event, author: contact });
    f.receive({ ...event, mentions: [] });
    f.receive({ ...event, channel_id: guildId });
    assert.equal(f.calls.reads.length, 0);
    const release = f.holdRead();
    f.receive(event);
    f.receive(event);
    assert.equal(f.calls.reads.length, 1);
    f.owner(otherAccount);
    release();
    await setImmediate();
    assert.equal(f.records(), undefined);
    f.owner(userId);
    f.putMessage({ author: contact });
    f.receive(event);
    await setImmediate();
    assert.equal(f.records(), undefined);
});

test("discards pending captures and stale pages when switching accounts", async t => {
    const f = fixture(t);
    const event = f.putMessage();
    const release = f.holdRead();
    f.receive(event);
    f.browse();
    const before = f.page;
    f.switch(otherAccount, false);
    f.browse();
    assert.equal(f.page, before);
    assert.equal(before.revoked, true);
    release();
    await setImmediate();
    assert.equal(f.records(), undefined);
    f.switch(otherAccount);
    f.browse();
    assert.match(f.page.spec.sections[0].text, /Aucun contact/);
});

test("requires explicit deletion, invalidates late work and keeps other accounts' contacts", async t => {
    const f = fixture(t);
    const event = f.putMessage();
    f.receive(event);
    await setImmediate();
    f.seed([{ user: replyTo.id, username: replyTo.username, guild: null, seenAt: 1 }], otherAccount);
    f.browse();
    f.pick(async () => 0);
    buttons(f.page).at(-1).onPress();
    await setImmediate();
    assert.equal(f.records().length, 1);
    f.pick(async () => 1);
    const release = f.holdRead();
    f.receive(event);
    buttons(f.page).at(-1).onPress();
    await setImmediate();
    release();
    await setImmediate();
    assert.equal(f.records(), undefined);
    assert.equal(f.records(otherAccount).length, 1);
    assert.match(f.page.spec.sections[0].text, /Aucun contact/);
});

test("queues a bounded retry for a late cache entry and never writes through a disabled module", async t => {
    const f = fixture(t);
    const event = {
        id: messageId, channel_id: channelId, guild_id: guildId, type: 0, author: { id: userId }, mentions: [contact]
    };
    f.receive(event);
    const release = f.holdRead();
    await setImmediate();
    assert.deepEqual(f.calls.sleeps, [125]);
    f.putMessage();
    f.setEnabled(false);
    release();
    await setImmediate();
    assert.equal(f.records(), undefined);
    f.setEnabled(true);
    f.receive(event);
    await setImmediate();
    assert.equal(f.records().length, 1);
    f.browse();
    f.unload();
    assert.equal(f.page.revoked, true);
});

test("preserves corrupted storage for deliberate recovery and gates unavailable native page hosts", async t => {
    const f = fixture(t);
    const data = [{ user: "malformed value" }];
    f.seed(data);
    f.receive(f.putMessage());
    await setImmediate();
    assert.equal(f.records(), data);
    f.browse();
    assert.match(f.page.spec.sections[0].text, /Impossible de lire/);
    buttons(f.page).at(-1).onPress();
    await setImmediate();
    assert.equal(f.records(), undefined);
    assert.equal(fixture(t, { supported: false }).plugin, undefined);
});
