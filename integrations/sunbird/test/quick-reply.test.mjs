/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerQuickReply } from "../quick-reply.mts";

const account = "123456789012345678";
const guild = "223456789012345678";
const channel = "323456789012345678";
const peer = "423456789012345678";
const other = "523456789012345678";
const mid = index => "623456789012345" + String(index).padStart(3, "0");
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");
const json = value => Buffer.from(JSON.stringify(value));

function fixture(t, {
    enabled = true, mention = 2, exclude = true, privateChat = false, missing = false, failRegistration, defaultMention, openUrl
} = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB); "
        + "CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE relationships(k TEXT PRIMARY KEY, v BLOB);");
    t.after(() => db.close());
    const set = table => db.prepare("INSERT OR REPLACE INTO " + table + " (k,v) VALUES (?,?)");
    const owner = id => set("meta").run("me", json({ id, email: "private@example.invalid" }));
    const room = (id, server, fields = {}, cacheKey = key(server ?? "0", id)) =>
        set("channels").run(cacheKey, json({ id, type: server ? 0 : 1, guild_id: server, ...fields }));
    const place = { currentUserId: account, channelId: channel, guildId: privateChat ? null : guild };
    const shortcuts = new Map(), registrations = [], removals = [], reads = [], writes = [], queries = [];
    let pending = null, toggle, switchAccount, unload, schema, queryGate, draftGate, writeGate;
    const settings = { quickReplyEnabled: enabled };
    owner(account);
    room(channel, place.guildId);
    const module = registerQuickReply({
        settings: { define(spec) {
            schema = spec;
            toggle = spec.quickReplyEnabled.onChange;
            settings.quickReplyIgnoreBlockedAndIgnored = spec.quickReplyIgnoreBlockedAndIgnored.default;
            settings.quickReplyShouldMention = spec.quickReplyShouldMention?.default;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            queries.push({ query, args });
            await queryGate;
            return db.prepare(query).all(...args);
        } },
        ui: {
            openUrl,
            currentPlace: () => ({ ...place }),
            addShortcut(options) {
                if (options.key === failRegistration) throw new Error("unavailable");
                registrations.push(options);
                shortcuts.set(options.key, options.run);
                return () => { shortcuts.delete(options.key); removals.push(options.key); };
            },
            replyDraftForForeground: missing ? undefined : async scope => {
                reads.push(scope);
                await draftGate;
                return pending;
            },
            async setReplyDraftForForeground(change) {
                writes.push(change);
                await writeGate;
                if (pending !== change.expectedMessageId) return false;
                pending = change.messageId;
                return true;
            }
        },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; }
    }, { enabled, shouldMention: mention, ignoreBlockedAndIgnored: exclude }, defaultMention);

    return {
        module, schema, place, shortcuts, registrations, removals, reads, writes, queries, owner, room, unload,
        get pending() { return pending; },
        set pending(next) { pending = next; },
        put(id, fields = {}, cacheKey = key(channel, id)) {
            set("messages").run(cacheKey, json({
                id, channel_id: channel, guild_id: place.guildId, author: { id: peer }, type: 0,
                content: "private preview must stay out of query results", ...fields
            }));
        },
        relate(id, fields, nested) {
            set("relationships").run(id, json({ id, ...(nested && { user: { id: nested } }), ...fields }));
        },
        enable(next) { settings.quickReplyEnabled = next; toggle(); },
        exclude(next) { settings.quickReplyIgnoreBlockedAndIgnored = next; schema.quickReplyIgnoreBlockedAndIgnored.onChange(); },
        mention(value) { settings.quickReplyShouldMention = value; schema.quickReplyShouldMention.onChange(); },
        follow(value) { settings.quickReplyFollowMessage = value; schema.quickReplyFollowMessage.onChange(); },
        move(next) { place.currentUserId = next; switchAccount(next); },
        waitQuery(promise) { queryGate = promise; },
        waitDraft(promise) { draftGate = promise; },
        waitWrite(promise) { writeGate = promise; },
        async press(direction) {
            shortcuts.get(direction)?.();
            await setImmediate();
        }
    };
}

test("the navigation-only SDK can browse with the keyboard without preparing or sending replies", async t => {
    const opened = [];
    const f = fixture(t, { missing: true, openUrl: url => opened.push(url) });
    assert.equal(f.schema.quickReplyEnabled.default, false);
    assert.equal(f.schema.quickReplyShouldMention, undefined);
    assert.match(f.module.description, /ne prend pas en charge les brouillons/);
    f.put(mid(1));
    f.put(mid(2), { author: { id: other } });
    f.relate(other, { type: 2 });
    f.put(mid(3));
    await f.press("up");
    await f.press("up");
    await f.press("down");
    assert.deepEqual(opened, [3, 1, 3].map(i => `discord://-/channels/${guild}/${channel}/${mid(i)}`));
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.reads, []);
});

test("the follow option targets only the final verified reply and never opens a cleared draft", async t => {
    const opened = [];
    const f = fixture(t, { privateChat: true, openUrl: url => opened.push(url) });
    f.put(mid(1));
    f.put(mid(2));
    f.put(mid(3));
    await f.press("up");
    assert.deepEqual(opened, []);
    f.follow(true);
    f.shortcuts.get("up")();
    await f.press("up");
    assert.deepEqual(opened, [`discord://-/channels/@me/${channel}/${mid(1)}`]);
    await f.press("up");
    assert.equal(f.pending, null);
    assert.equal(opened.length, 1);
});

test("a channel switch while looking up a message or setting a pending reply cancels the jump", async t => {
    for (const missing of [true, false]) {
        const opened = [];
        const f = fixture(t, { missing, openUrl: url => opened.push(url) });
        const waiting = Promise.withResolvers();
        f.put(mid(3));
        if (missing) f.waitQuery(waiting.promise);
        else { f.follow(true); f.waitWrite(waiting.promise); }
        await f.press("up");
        f.place.channelId = peer;
        waiting.resolve();
        await setImmediate();
        assert.deepEqual(opened, []);
    }
});

test("the native shortcut resolves each verified author with NoReplyMention in default mode only", async t => {
    const evaluated = [];
    const f = fixture(t, { async defaultMention(scope, author) { evaluated.push({ ...scope, author }); return author === peer; } });
    f.put(mid(1));
    f.put(mid(2), { author: { id: other } });
    await f.press("up");
    await f.press("up");
    assert.deepEqual(evaluated, [
        { accountId: account, channelId: channel, guildId: guild, author: other },
        { accountId: account, channelId: channel, guildId: guild, author: peer }
    ]);
    assert.deepEqual(f.writes.map(write => [write.messageId, write.mention]), [[mid(2), false], [mid(1), true]]);
    f.mention("0");
    await f.press("down");
    assert.equal(f.writes.at(-1).mention, false);
    assert.equal(evaluated.length, 2);
});

test("a stale asynchronous default mention decision cannot change a different conversation's draft", async t => {
    const waiting = Promise.withResolvers();
    const f = fixture(t, { defaultMention() { return waiting.promise; } });
    f.put(mid(2));
    await f.press("up");
    f.place.channelId = peer;
    waiting.resolve(true);
    await setImmediate();
    assert.deepEqual(f.writes, []);
});
test("native Ctrl arrows navigate the live reply draft and clear at either end", async t => {
    const f = fixture(t);
    assert.equal(f.module.title, "QuickReply");
    assert.deepEqual(f.registrations.map(({ key, ctrl, shift, alt }) => [key, ctrl, shift, alt]), [
        ["up", true, undefined, undefined], ["down", true, undefined, undefined]
    ]);
    f.put(mid(1));
    f.put(mid(2), { type: 19 });
    f.put(mid(3));
    await f.press("up");
    await f.press("up");
    await f.press("down");
    await f.press("down");
    await f.press("down");
    f.pending = mid(1);
    await f.press("up");
    assert.deepEqual(f.writes.map(change => [change.expectedMessageId, change.messageId]), [
        [null, mid(3)], [mid(3), mid(2)], [mid(2), mid(3)], [mid(3), null], [null, mid(3)], [mid(1), null]
    ]);
    assert.ok(f.writes.every(change => change.accountId === account && change.channelId === channel && !("mention" in change)));
});

test("uses a manual native reply as its anchor and can start with either arrow", async t => {
    const f = fixture(t, { privateChat: true });
    f.put(mid(1));
    f.put(mid(2));
    f.put(mid(3));
    f.pending = mid(2);
    await f.press("down");
    assert.equal(f.pending, mid(3));
    await f.press("down");
    assert.equal(f.pending, null);
    await f.press("down");
    assert.equal(f.pending, mid(3));
    assert.deepEqual(f.queries[0].args, [account, key("0", channel), channel, "", channel.padStart(20, "0") + ":", channel.padStart(20, "0") + ":~"]);
});

test("honors Classic mention modes and omits the mention for clearing", async t => {
    const f = fixture(t, { mention: 0 });
    f.put(mid(1));
    await f.press("up");
    assert.deepEqual(f.writes.at(-1), { accountId: account, channelId: channel, expectedMessageId: null, messageId: mid(1), mention: false });
    await f.press("up");
    assert.equal("mention" in f.writes.at(-1), false);
    f.mention("1");
    await f.press("up");
    assert.equal(f.writes.at(-1).mention, true);
    f.mention("2");
    await f.press("up");
    await f.press("up");
    assert.equal("mention" in f.writes.at(-1), false);
});

test("skips blocked or ignored authors while enabled and allows them only when opted in", async t => {
    const f = fixture(t);
    f.put(mid(1));
    f.put(mid(2), { author: { id: other } });
    f.put(mid(3), { author: { id: account } });
    f.relate(other, { type: 2 });
    f.relate(account, { type: 0, user_ignored: true });
    await f.press("up");
    assert.equal(f.pending, mid(1));
    f.exclude(false);
    f.pending = null;
    await f.press("up");
    assert.equal(f.pending, mid(3));
    await f.press("up");
    assert.equal(f.pending, mid(2));
});

test("rejects foreign, hidden, mismatched and nonreplyable cached message rows", async t => {
    const f = fixture(t);
    f.put(mid(1));
    f.put(mid(2), { guild_id: other });
    f.put(mid(3), { channel_id: other });
    f.put(mid(4), { flags: 1 << 6 });
    f.put(mid(5), { flags: 1 << 15 });
    f.put(mid(6), { redacted: true });
    f.put(mid(7), { ephemeral: true });
    f.put(mid(8), { deleted_at: "2026-01-01" });
    f.put(mid(9), { deleted: true });
    f.put(mid(10), { type: 7 });
    f.put(mid(11), { author: { id: "fake" } });
    f.put(mid(12), {}, key(other, mid(12)));
    f.put(mid(13), {}, key(channel, mid(14)));
    await f.press("up");
    assert.equal(f.pending, mid(1));
    assert.equal(f.writes.length, 1);
    assert.ok(f.queries.every(({ query }) => !query.includes("$.content")));
});

test("an unverified account/channel or an empty bounded snapshot has no draft mutation", async t => {
    const f = fixture(t);
    f.put(mid(1));
    f.pending = mid(2);
    f.owner(other);
    await f.press("up");
    f.owner(account);
    f.room(channel, guild, { flags: 1 << 17 });
    await f.press("up");
    f.room(channel, guild, { type: 15 });
    await f.press("up");
    f.room(channel, guild, { deleted: true });
    await f.press("up");
    f.room(channel, guild, { guild_id: other });
    await f.press("up");
    f.place.channelId = other;
    await f.press("up");
    assert.deepEqual(f.writes, []);
    assert.equal(f.pending, mid(2));
});

test("stale draft or account and setting changes cancel reads and do not retry writes", async t => {
    const f = fixture(t);
    f.put(mid(1));
    f.put(mid(2));
    let gate = Promise.withResolvers();
    f.waitQuery(gate.promise);
    await f.press("up");
    f.pending = mid(1);
    f.waitQuery(undefined);
    gate.resolve();
    await setImmediate();
    assert.equal(f.writes[0].expectedMessageId, null);
    assert.equal(f.pending, mid(1));

    gate = Promise.withResolvers();
    f.waitDraft(gate.promise);
    await f.press("up");
    f.move(other);
    f.move(account);
    f.waitDraft(undefined);
    gate.resolve();
    await setImmediate();
    assert.equal(f.writes.length, 1);

    gate = Promise.withResolvers();
    f.waitQuery(gate.promise);
    await f.press("down");
    f.mention("0");
    f.waitQuery(undefined);
    gate.resolve();
    await setImmediate();
    assert.equal(f.writes.length, 1);
});

test("hard-bounds repeated keypresses, and rejects an invalid draft anchor without a query", async t => {
    const f = fixture(t);
    f.pending = "invalid";
    await f.press("up");
    assert.equal(f.queries.length, 0);
    f.pending = null;
    for (let index = 1; index <= 40; index++) f.put(mid(index));
    const gate = Promise.withResolvers();
    f.waitWrite(gate.promise);
    await f.press("up");
    for (let index = 0; index < 25; index++) await f.press("up");
    f.waitWrite(undefined);
    gate.resolve();
    await setImmediate();
    assert.equal(f.writes.length, 9);
    assert.equal(f.pending, mid(32));
});

test("disabling, partial registration failure and unload leave no intercepted keys", async t => {
    const f = fixture(t, { enabled: false });
    assert.equal(f.shortcuts.size, 0);
    f.enable(true);
    assert.equal(f.shortcuts.size, 2);
    const stale = f.shortcuts.get("up");
    f.enable(false);
    f.enable(true);
    stale();
    assert.equal(f.reads.length, 0);
    f.unload();
    assert.equal(f.shortcuts.size, 0);
    const partial = fixture(t, { failRegistration: "down" });
    assert.equal(partial.shortcuts.size, 0);
    assert.deepEqual(partial.removals, ["up"]);
    const unsupported = fixture(t, { missing: true });
    assert.equal(unsupported.module, undefined);
    assert.equal(unsupported.shortcuts.size, 0);
});
test("limits the recent snapshot before filtering hidden rows", async t => {
    const f = fixture(t);
    f.put(mid(1));
    for (let index = 2; index <= 129; index++) f.put(mid(index), { flags: 1 << 6 });
    await f.press("up");
    assert.deepEqual(f.writes, []);
    f.put(mid(130));
    await f.press("up");
    assert.equal(f.pending, mid(130));
});
