/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { logCacheKey } from "../message-log-cache-scope.mts";
import { registerNoReplyMention } from "../no-reply-mention.mts";
import { isPortableSettingValue, parseReplyMentionIds, portableSettingFields } from "../portable-settings.mjs";

const owner = "123456789012345678";
const author = "234567890123456789";
const channel = "345678901234567890";
const guild = "456789012345678901";
const messageId = "567890123456789012";
const role = "678901234567890123";
const otherRole = "789012345678901234";
const previous = "890123456789012345";

function setup(t, defaults = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "members"]) db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB)");
    const put = (table, key, data) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, JSON.stringify(data));
    put("meta", "me", { id: owner });
    put("channels", logCacheKey(guild, channel), { id: channel, type: 0, guild_id: guild });
    const setMember = row => put("members", logCacheKey(guild, author), row);
    setMember({ user: { id: author }, roles: [role] });
    let place = { currentUserId: owner, channelId: channel, guildId: guild };
    const context = {
        ...place, messageId,
        message: { id: messageId, channel_id: channel, guild_id: guild, type: 0, flags: 0, author: { id: author } }
    };
    let schema, menu, switchAccount, unload, removed = 0, draft = previous, blocked, failedWrite = false;
    const settings = {}, writes = [], reads = [], notices = [], queries = [];
    const result = registerNoReplyMention({
        settings: { define(spec) {
            schema = spec;
            for (const [key, value] of Object.entries(spec)) settings[key] = value.default;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            queries.push(args);
            return db.prepare(query).all(...args);
        } },
        ui: {
            currentPlace() { return place; },
            addMessageAction(options) { menu = options; return () => { removed++; }; },
            async replyDraftForForeground(scope) {
                reads.push(scope);
                if (blocked) await blocked;
                return draft;
            },
            async setReplyDraftForForeground(change) { writes.push(change); return !failedWrite; },
            toast(text) { notices.push(text); }
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    }, defaults);
    return {
        settings, result, context, menu, schema, reads, writes, queries, notices, setMember, put,
        move(next) { place = next; },
        setDraft(next) { draft = next; },
        holdRead(promise) { blocked = promise; },
        change(key, value) { settings[key] = value; schema[key].onChange(); },
        switchAccount(next) { switchAccount(next); },
        unload() { unload(); return removed; },
        failWrite() { failedWrite = true; },
        async openAndPress(index = 0, item = context) {
            if (menu.visible(item)) menu.children[index].onPress(item);
            await setImmediate();
        }
    };
}

test("NoReplyMention uses the opt-in settings switch and prepares a native draft without mentioning by default", async t => {
    const f = setup(t);
    assert.equal(f.result.title, "NoReplyMention");
    assert.equal(f.menu.visible(f.context), false);
    assert.deepEqual(f.reads, []);
    f.change("noReplyMentionEnabled", true);
    await f.openAndPress();
    assert.deepEqual(f.writes, [{ accountId: owner, channelId: channel, expectedMessageId: previous, messageId, mention: false }]);
    assert.deepEqual(f.queries, []);
    assert.deepEqual(f.notices, []);
    assert.equal(f.unload(), 1);
    assert.equal(f.menu.visible(f.context), false);
});

test("supports exact listed-account rules, the inverted Shift behavior, and exclusion mode", async t => {
    const f = setup(t, { enabled: true, userList: author, roleList: otherRole });
    await f.openAndPress();
    assert.equal(f.writes.at(-1).mention, true);
    await f.openAndPress(1);
    assert.equal(f.writes.at(-1).mention, false);
    f.change("noReplyMentionShouldPingListed", false);
    f.change("noReplyMentionInverseShiftReply", true);
    await f.openAndPress();
    assert.equal(f.writes.at(-1).mention, false);
    await f.openAndPress(1);
    assert.equal(f.writes.at(-1).mention, true);
    assert.deepEqual(f.queries, []);
});

test("the shortcut reads the same account and role rules without opening a draft of its own", async t => {
    const f = setup(t, { roleList: role });
    const scope = { accountId: owner, channelId: channel, guildId: guild };
    const { defaultMention } = f.result;
    assert.equal(await defaultMention(scope, author), undefined);
    f.change("noReplyMentionEnabled", true);
    assert.equal(await defaultMention(scope, author), true);
    assert.deepEqual(f.queries[0], [owner, logCacheKey(guild, channel), channel, guild, logCacheKey(guild, author), author, JSON.stringify([role])]);
    f.setMember({ user_id: author, guild_id: "999999999999999999", roles: [role] });
    assert.equal(await defaultMention(scope, author), false);
    f.change("noReplyMentionUserList", author);
    assert.equal(await defaultMention(scope, author), true);
    assert.equal(await defaultMention({ ...scope, guildId: null }, author), undefined);
    assert.equal(await defaultMention(scope, owner), false);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.reads, []);
});

test("uses one projected role match from the clicked author's exact active-guild membership", async t => {
    const f = setup(t, { enabled: true, roleList: role });
    await f.openAndPress();
    assert.equal(f.writes.at(-1).mention, true);
    assert.deepEqual(f.queries[0], [owner, logCacheKey(guild, channel), channel, guild, logCacheKey(guild, author), author, JSON.stringify([role])]);
    f.setMember({ user_id: author, guild_id: guild, roles: [otherRole] });
    await f.openAndPress();
    assert.equal(f.writes.at(-1).mention, false);
    f.change("noReplyMentionShouldPingListed", false);
    await f.openAndPress();
    assert.equal(f.writes.at(-1).mention, true);
});

test("refuses ambiguous, mismatched and malformed membership data before preparing the draft", async t => {
    const f = setup(t, { enabled: true, roleList: role });
    for (const member of [
        { user: { id: author }, user_id: owner, roles: [role] },
        { user: { id: author }, guild_id: owner, roles: [role] },
        { user: { id: author }, roles: [role, 1] },
        { user: { id: author }, roles: [role + "\0"] },
        { user: { id: author }, roles: "bad" }
    ]) {
        f.setMember(member);
        await f.openAndPress();
    }
    assert.equal(f.writes.length, 0);
    assert.equal(f.notices.length, 5);
    f.setMember({ user: { id: author }, roles: [role] });
    f.put("meta", "me", { id: author });
    await f.openAndPress();
    assert.equal(f.writes.length, 0);
});

test("skips other account, channel, malformed and hidden message actions", async t => {
    const f = setup(t, { enabled: true });
    const { context: c } = f;
    for (const wrong of [
        { ...c, currentUserId: author },
        { ...c, channelId: author },
        { ...c, message: { ...c.message, channel_id: author } },
        { ...c, message: { ...c.message, guild_id: author } },
        { ...c, message: { ...c.message, flags: 64 } },
        { ...c, message: { ...c.message, redacted: true } },
        { ...c, message: { ...c.message, type: 21 } },
        { ...c, message: { ...c.message, author: { id: "invalid" } } }
    ]) assert.equal(f.menu.visible(wrong), false);
    assert.equal(f.menu.visible(c), true);
    f.move({ currentUserId: owner, guildId: guild, channelId: author });
    f.menu.onPress(c);
    await setImmediate();
    assert.deepEqual(f.reads, []);
});

test("consumes a menu choice once and revokes an in-flight reply when account or settings change", async t => {
    const f = setup(t, { enabled: true, userList: author });
    const gate = Promise.withResolvers();
    f.holdRead(gate.promise);
    assert.equal(f.menu.visible(f.context), true);
    f.menu.onPress(f.context);
    f.menu.children[1].onPress(f.context);
    assert.equal(f.reads.length, 1);
    f.switchAccount(null);
    gate.resolve();
    await setImmediate();
    assert.deepEqual(f.writes, []);
    f.switchAccount(owner);
    f.change("noReplyMentionUserList", author + " invalid");
    await f.openAndPress();
    assert.deepEqual(f.writes, []);
    assert.match(f.notices.at(-1), /identifiants/u);
});

test("leaves a reply to the same message intact and does not retry when the native draft refuses", async t => {
    const f = setup(t, { enabled: true, userList: author });
    f.setDraft(messageId);
    await f.openAndPress();
    assert.deepEqual(f.writes, []);
    assert.match(f.notices.at(-1), /déjà/u);
    f.setDraft(null);
    f.failWrite();
    await f.openAndPress();
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].expectedMessageId, null);
    assert.match(f.notices.at(-1), /brouillon/u);
});

test("portable NoReplyMention options accept bounded exact IDs and preserve both switches", () => {
    assert.deepEqual([...parseReplyMentionIds(" " + owner + ", " + author + "\n" + owner)], [owner, author]);
    for (const value of ["0", "@" + owner, "18446744073709551616", Array(49).fill(author).join(",")]) {
        assert.equal(parseReplyMentionIds(value), undefined);
    }
    const fields = portableSettingFields.filter(field => field.plugin === "NoReplyMention");
    assert.deepEqual(fields.map(field => field.option), ["enabled", "userList", "roleList", "shouldPingListed", "inverseShiftReply"]);
    for (const field of fields) {
        const sample = field.option.endsWith("List") ? owner + ", " + author : true;
        assert.equal(isPortableSettingValue(field, sample), true);
    }
});
