/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerPingNotifications } from "../ping-notifications.mts";

const account = "123456789012345678";
const peer = "223456789012345678";
const channelId = "323456789012345678";
const guildId = "423456789012345678";
const privateChannel = "523456789012345678";
const activeChannel = "623456789012345678";
const first = "723456789012345678";
const second = "823456789012345678";
const nextId = n => String(BigInt(first) + BigInt(n));
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t, { defaults = { enabled: true, ignoreMuted: false }, readGate } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY,v TEXT); CREATE TABLE messages(k TEXT PRIMARY KEY,v TEXT);");
    t.after(() => db.close());
    const owner = db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('me',?)");
    owner.run(JSON.stringify({ id: account, email: "fixture-hidden@example.invalid" }));
    const channels = db.prepare("INSERT OR REPLACE INTO channels(k,v) VALUES (?,?)");
    const messages = db.prepare("INSERT OR REPLACE INTO messages(k,v) VALUES (?,?)");
    const queries = [];
    const notices = [];
    const messageCreate = {};
    const place = { currentUserId: account, channelId: activeChannel };
    let receive, schema, switchAccount, unload;
    const settings = {};
    const ui = {
        currentPlace: () => ({ ...place }),
        notify(spec) {
            assert.equal(this, ui);
            const notice = { ...spec, closed: false };
            notices.push(notice);
            return () => { notice.closed = true; };
        },
        openUrl() { assert.fail("A ping must not launch another app"); }
    };
    const module = registerPingNotifications({
        gateway: { messageCreate },
        on(signal, handler) { assert.equal(signal, messageCreate); receive = handler; },
        settings: {
            define(next) {
                schema = next;
                for (const [field, { default: value }] of Object.entries(schema)) settings[field] = value;
                return settings;
            }
        },
        stores: { async sql(query, ...args) {
            queries.push({ query, args });
            if (readGate) await readGate();
            return db.prepare(query).all(...args);
        } },
        ui, onAccountSwitch(listener) { switchAccount = listener; }, onUnload(listener) { unload = listener; }
    }, defaults);
    async function flush() { await new Promise(resolve => setImmediate(resolve)); }
    return {
        module, place, notices, queries, receive, switchAccount, unload, flush, settings,
        set(field, value) { settings[field] = value; schema[field].onChange(); },
        owner(id) { owner.run(JSON.stringify({ id })); },
        addChannel(id = channelId, guild = guildId, fields = {}) {
            channels.run(key(guild ?? "0", id), JSON.stringify({ id, type: guild ? 0 : 1, ...(guild && { guild_id: guild }), ...fields }));
        },
        addMessage(id = first, channel = channelId, guild = guildId, fields = {}) {
            const event = { id, channel_id: channel, ...(guild && { guild_id: guild }), author: { id: peer } };
            messages.run(key(channel, id), JSON.stringify({ ...event, type: 0, content: "synthetic private body", ...fields }));
            return event;
        },
        async push(event) { receive(event); await flush(); }
    };
}

test("the opt-in must allow additional alerts before any foreground cache read", async t => {
    const f = fixture(t, { defaults: { enabled: true } });
    f.addChannel();
    const event = f.addMessage(first, channelId, guildId, { mentions: [{ id: account }] });
    await f.push(event);
    assert.equal(f.settings.pingNotificationsIgnoreMuted, true);
    assert.equal(f.settings.pingNotificationsShowInActive, false);
    assert.equal(f.settings.pingNotificationsMentions, true);
    assert.equal(f.settings.pingNotificationsDms, true);
    assert.deepEqual(f.queries, []);
    assert.deepEqual(f.notices, []);

    f.set("pingNotificationsIgnoreMuted", false);
    await f.push(event);
    assert.equal(f.notices[0].title, "Nouvelle mention Discord");
    assert.equal(f.queries[0].args.at(-1), account);
    assert.doesNotMatch(f.queries[0].query, /\$\.content|\$\.embeds|relationships/u);
    assert.doesNotMatch(JSON.stringify(f.notices), /synthetic private body|fixture-hidden/u);
    f.set("pingNotificationsIgnoreMuted", true);
    assert.equal(f.notices[0].closed, true);
    await f.push(event);
    assert.equal(f.notices.length, 1);
});

test("counts a message once when both a direct mention and DM match and never asks to open Discord", async t => {
    const f = fixture(t);
    f.addChannel(privateChannel, null, { type: 3 });
    const both = f.addMessage(first, privateChannel, null, { mentions: [{ id: account }] });
    await f.push(both);
    await f.push(both);
    assert.equal(f.notices.length, 1);
    assert.deepEqual(f.notices[0], { title: "Nouvelle mention Discord", body: "Dans un groupe de DM.", durationMs: 6_000, closed: false });
    await f.push(f.addMessage(second, privateChannel, null));
    assert.equal(f.notices[1].title, "Nouveau message privé Discord");
    f.set("pingNotificationsDms", false);
    await f.push(f.addMessage(nextId(2), privateChannel, null));
    assert.equal(f.notices.length, 2);
});

test("checks actual message, author, channel and account before an alert", async t => {
    const f = fixture(t);
    f.addChannel();
    const event = f.addMessage(first, channelId, guildId, { mentions: [{ id: peer }] });
    await f.push({ ...event, mentions: [{ id: account }] });
    assert.deepEqual(f.notices, []);

    const actual = f.addMessage(second, channelId, guildId, { mentions: [{ id: account }] });
    f.owner(peer);
    await f.push(actual);
    f.owner(account);
    await f.push({ ...actual, author: { id: account } });
    await f.push({ ...actual, author: { id: guildId } });
    await f.push({ ...actual, channel_id: privateChannel });
    assert.deepEqual(f.notices, []);
    await f.push(actual);
    assert.equal(f.notices.length, 1);
});

test("suppresses silent, hidden or deleted content, message requests and known thread mute", async t => {
    const f = fixture(t);
    f.addChannel();
    for (const [index, fields] of [{ flags: 1 << 12 }, { flags: 1 << 6 }, { deleted: true }, { type: 7 }, { redacted: true }].entries()) {
        await f.push(f.addMessage(nextId(index), channelId, guildId, { mentions: [{ id: account }], ...fields }));
    }
    for (const [index, fields] of [{ is_message_request: true }, { is_spam: true }, { flags: 1 << 17 }].entries()) {
        f.addChannel(privateChannel, null, fields);
        await f.push(f.addMessage(nextId(index + 5), privateChannel, null));
    }
    f.addChannel(channelId, guildId, { type: 11, member: { user_id: account, muted: true } });
    await f.push(f.addMessage(nextId(8), channelId, guildId, { mentions: [{ id: account }] }));
    assert.deepEqual(f.notices, []);
    f.addChannel(channelId, guildId, { type: 11, member: { muted: false } });
    await f.push(f.addMessage(nextId(9), channelId, guildId, { mentions: [{ id: account }] }));
    assert.equal(f.notices.length, 1);
});

test("checks the foreground channel again after a lookup and clears notices on account change", async t => {
    const deferred = Promise.withResolvers();
    const f = fixture(t, { readGate: () => deferred.promise });
    f.addChannel();
    const event = f.addMessage(first, channelId, guildId, { mentions: [{ id: account }] });
    const pending = f.push(event);
    f.place.channelId = channelId;
    deferred.resolve();
    await pending;
    assert.deepEqual(f.notices, []);
    f.set("pingNotificationsShowInActive", true);
    await f.push(event);
    assert.equal(f.notices[0].closed, false);
    f.place.currentUserId = peer;
    f.switchAccount(peer);
    assert.equal(f.notices[0].closed, true);
    await f.push(event);
    assert.equal(f.notices.length, 1);
    f.unload();
});

test("requires an actual public callback, scoped cache and native alert API", () => {
    const unexpected = () => assert.fail("Unsupported host should not register the tool");
    assert.equal(registerPingNotifications({ ui: {}, settings: { define: unexpected }, onUnload: unexpected, onAccountSwitch: unexpected }), undefined);
});
