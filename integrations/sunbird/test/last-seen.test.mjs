/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerLastSeen } from "../last-seen.mts";

const account = "123456789012345678";
const second = "223456789012345678";
const guild = "323456789012345678";
const channel = "423456789012345678";
const author = "523456789012345678";
const messageId = "623456789012345678";
const storageKey = "midnightcord.last-seen.v1:" + account;
const message = { id: messageId, guild_id: guild, channel_id: channel, type: 0, author: { id: author }, content: "Fictional test data" };
const minute = 60 * 1000;
const week = 7 * 24 * 60 * minute;
const tick = () => new Promise(resolve => setImmediate(resolve));
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");
const userMenu = { target: "user", id: author, userId: author, currentUserId: account };

function fixture(t, preferences, { menu = false, profileSection = true } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(`CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB);
        CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE members(k TEXT PRIMARY KEY, v BLOB);`);
    const put = (table, key, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, JSON.stringify(value));
    const store = new Map(), queries = [], toasts = [], controls = {}, hooks = new Map(), views = [], watches = [];
    const gateway = Object.fromEntries([
        "messageCreate", "typingStart", "messageReactionAdd", "presenceUpdate", "ready", "voiceStateUpdate", "voiceStateUpdateBatch"
    ].map(key => [key, key]));
    let schema, profile, action, changedAccount, unload, beforeQuery, onWait, removed = 0;
    let place = { currentUserId: account, channelId: channel, guildId: guild };
    let clock = new Date(2026, 11, 12, 12, 34, 56).getTime();
    put("meta", "me", { id: account });
    put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0 });
    const registered = registerLastSeen({
        settings: { define(spec) {
            schema = spec;
            for (const [k, item] of Object.entries(spec)) controls[k] = item.default;
            return controls;
        } },
        gateway,
        hook(signal, handler) { assert.ok(Object.hasOwn(gateway, signal)); hooks.set(signal, handler); },
        stores: { async sql(query, ...args) {
            queries.push(args);
            await beforeQuery?.();
            return db.prepare(query).all(Object.fromEntries(args.map((value, i) => [String(i + 1), value])));
        } },
        storage: store,
        sleep(ms) {
            if (!menu || ms !== 1_000) return onWait?.(ms);
            const watch = Promise.withResolvers();
            watches.push(watch);
            return watch.promise;
        },
        onAccountSwitch(handler) { changedAccount = handler; },
        onUnload(handler) { unload = handler; },
        ui: {
            currentPlace: () => place,
            ...(profileSection && { addProfileSection(spec) { profile = spec; return () => { removed++; }; } }),
            ...(menu && {
                supportsRevocablePageOnClose: true,
                addMenuAction(spec) { action = spec; return () => { removed++; }; },
                openRevocablePage(spec) {
                    const shown = { ...spec, closed: false };
                    views.push(shown);
                    return { revoke() {
                        if (shown.closed) return;
                        shown.closed = true;
                        spec.onClose();
                    } };
                }
            }),
            toast(text) { toasts.push(text); }
        }
    }, preferences, () => clock);
    return {
        registered, schema, profile, action, store, queries, toasts, views, watches, get clock() { return clock; }, get removed() { return removed; },
        owner(id) { put("meta", "me", { id }); },
        member(fields = {}) { put("members", key(guild, author), { guild_id: guild, user: { id: author }, ...fields }); },
        message(fields = {}) { put("messages", key(channel, messageId), { ...message, ...fields }); },
        channel(fields) { put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0, ...fields }); },
        seen(context = { userId: author, currentUserId: account }) { return profile.render(context); },
        receive(event = message, ok = true) { hooks.get("messageCreate").after(event, ok); },
        event(signal, fields, ok = true) { hooks.get(signal).after(fields, ok); },
        select(value) { place = value; },
        account(id) { place = { ...place, currentUserId: id }; changedAccount(id); },
        advance(ms) { clock += ms; },
        afterQuery(handler) { beforeQuery = handler; },
        wait(handler) { onWait = handler; },
        enable(enabled = true) {
            controls.lastSeenEnabled = enabled;
            schema.lastSeenEnabled.onChange();
        },
        language(language) { controls.lastSeenLanguage = language; schema.lastSeenLanguage.onChange(); },
        clear() { schema.lastSeenClear.onPress(); },
        unload() { unload(); }
    };
}

test("LastSeen is opt-in in native settings and renders the observed time in the native profile section", async t => {
    const f = fixture(t);
    assert.equal(f.schema.lastSeenEnabled.default, false);
    assert.equal(f.schema.lastSeenLanguage.default, "en");
    assert.equal(f.profile.title, "Dernière activité visible");
    f.message();
    f.receive();
    await tick();
    assert.deepEqual(f.queries, []);
    assert.equal(f.seen(), null);
    f.enable();
    f.receive();
    await tick();
    assert.deepEqual(f.queries, [[account, key(guild, channel), channel, guild, key(channel, messageId), messageId, author]]);
    assert.deepEqual(f.store.get(storageKey), [{ user: author, at: f.clock }]);
    assert.equal(f.seen(), "Today at 12:34:56 (message in an open channel)");
    f.language("fr");
    assert.equal(f.seen(), "Aujourd’hui à 12:34:56 (message dans un salon consulté)");
    assert.equal(f.seen({ userId: author, currentUserId: second }), null);
    assert.equal(f.seen({ userId: account, currentUserId: account }), null);
    f.enable(false);
    assert.equal(f.seen(), null);
});

test("the native menu reads only the selected account's existing observation for the selected user", t => {
    const f = fixture(t, { language: "fr" }, { menu: true, profileSection: false });
    const observed = [{ user: author, at: f.clock - minute }, { user: second, at: f.clock - 2 * minute }];
    f.store.set(storageKey, observed);
    f.store.set("midnightcord.last-seen.v1:" + second, [{ user: author, at: f.clock - 3 * minute }]);
    assert.ok(f.registered);
    assert.equal(f.profile, undefined);
    assert.equal(f.action.visible(userMenu), false);
    f.enable();
    f.action.onPress(userMenu);
    assert.deepEqual(f.views, []);
    for (const invalid of [{ target: "channel" }, { userId: second }, { userId: undefined }, { currentUserId: null }, { currentUserId: second }]) {
        assert.equal(f.action.visible({ ...userMenu, ...invalid }), false);
    }

    assert.equal(f.action.visible(userMenu), true);
    f.action.onPress({ ...userMenu, id: second, userId: second });
    assert.deepEqual(f.views, []);
    assert.equal(f.action.visible(userMenu), true);
    f.action.onPress(userMenu);
    const first = f.views[0];
    assert.equal(first.title, "Dernière activité visible");
    assert.deepEqual(first.sections, [{ type: "text", text: "Aujourd’hui à 12:33:56 (message dans un salon consulté)" }]);
    first.onClose();
    assert.equal(first.closed, true);

    f.account(second);
    const alternate = { ...userMenu, currentUserId: second };
    assert.equal(f.action.visible(alternate), true);
    f.action.onPress(alternate);
    assert.deepEqual(f.views[1].sections, [{ type: "text", text: "Aujourd’hui à 12:31:56 (message dans un salon consulté)" }]);
    assert.deepEqual(f.queries, []);
    assert.deepEqual(f.store.get(storageKey), observed);
});

test("the native menu declines stale clicks and closes previews on navigation and account changes", async t => {
    const f = fixture(t, { enabled: true }, { menu: true });
    f.store.set(storageKey, [{ user: author, at: f.clock }]);
    assert.equal(f.action.visible(userMenu), true);
    f.select({ currentUserId: account, channelId: second, guildId: guild });
    f.action.onPress(userMenu);
    assert.deepEqual(f.views, []);

    const open = () => {
        assert.equal(f.action.visible(userMenu), true);
        f.action.onPress(userMenu);
        return f.views.at(-1);
    };
    const navigated = open();
    f.select({ currentUserId: account, channelId: channel, guildId: guild });
    f.watches.at(-1).resolve();
    await tick();
    assert.equal(navigated.closed, true);

    const switched = open();
    f.account(second);
    f.account(account);
    assert.equal(switched.closed, true);
    assert.deepEqual(f.queries, []);
});

test("a replacement ignores the old close callback and clear, disable and unload revoke the active preview", t => {
    const f = fixture(t, { enabled: true }, { menu: true });
    f.store.set(storageKey, [{ user: author, at: f.clock }]);
    const open = () => {
        assert.equal(f.action.visible(userMenu), true);
        f.action.onPress(userMenu);
        return f.views.at(-1);
    };
    const first = open();
    const replaced = open();
    assert.equal(first.closed, true);
    first.onClose();
    assert.equal(replaced.closed, false);
    f.clear();
    assert.equal(replaced.closed, true);

    const cleared = open();
    assert.deepEqual(cleared.sections, [{ type: "text", text: "Aucune activité observée pour cet utilisateur." }]);
    f.enable(false);
    assert.equal(cleared.closed, true);
    assert.equal(f.action.visible(userMenu), false);
    f.enable();
    const shown = open();
    f.unload();
    assert.equal(shown.closed, true);
    assert.equal(f.removed, 2);
    assert.equal(f.action.visible(userMenu), false);
});

test("LastSeen rejects mismatched foreground events, permission scopes and hidden messages in the real SQLite query", async t => {
    const f = fixture(t, { enabled: true });
    f.receive({ ...message, channel_id: second });
    f.receive({ ...message, guild_id: second });
    f.receive({ ...message, author: { id: author, bot: true } });
    f.receive(message, false);
    assert.deepEqual(f.queries, []);
    for (const fields of [
        { author: { id: second } }, { type: 20 }, { deleted: true }, { flags: 1 << 6 },
        { redacted: true }, { webhook_id: second }, { author: { id: author, bot: true } }
    ]) {
        f.message(fields);
        f.receive();
        await tick();
        assert.equal(f.seen(), null);
    }
    f.message();
    f.channel({ flags: 1 << 17 });
    f.receive();
    await tick();
    assert.equal(f.seen(), null);
    f.channel({});
    f.owner(second);
    f.receive();
    await tick();
    assert.equal(f.seen(), null);
    assert.equal(f.store.size, 0);
});

test("LastSeen validates a just-cached message before recording it and throttles updates per author", async t => {
    const f = fixture(t, { enabled: true });
    f.wait(ms => {
        assert.equal(ms, 125);
        f.message();
    });
    f.receive();
    await tick();
    const first = f.clock;
    assert.deepEqual(f.store.get(storageKey), [{ user: author, at: first }]);
    assert.equal(f.queries.length, 2);
    f.advance(minute - 1);
    f.receive();
    await tick();
    assert.equal(f.queries.length, 2);
    f.advance(1);
    f.receive();
    await tick();
    assert.deepEqual(f.store.get(storageKey), [{ user: author, at: first + minute }]);
    assert.equal(f.queries.length, 3);
});

test("LastSeen drops reads across a channel change, account change or clearing the history", async t => {
    const f = fixture(t, { enabled: true });
    f.message();
    for (const invalidate of [
        () => f.select({ currentUserId: account, guildId: guild, channelId: second }),
        () => f.account(second),
        () => f.clear()
    ]) {
        const hold = Promise.withResolvers();
        f.afterQuery(() => hold.promise);
        f.receive();
        invalidate();
        hold.resolve();
        await tick();
        assert.equal(f.store.size, 0);
        f.select({ currentUserId: account, guildId: guild, channelId: channel });
        f.account(account);
    }
    f.afterQuery();
    f.receive();
    await tick();
    f.clear();
    assert.equal(f.seen(), null);
    assert.equal(f.store.size, 0);
    f.unload();
    assert.equal(f.removed, 1);
    f.receive();
    await tick();
    assert.equal(f.store.size, 0);
});

test("LastSeen isolates saved data across accounts and expires timestamps after seven days", t => {
    const f = fixture(t, { enabled: true, language: "fr" });
    f.store.set(storageKey, [{ user: author, at: f.clock - 24 * 60 * minute }, { user: second, at: f.clock + 1 }]);
    assert.equal(f.seen(), "Hier à 12:34:56 (message dans un salon consulté)");
    assert.equal(f.seen({ userId: second }), null);
    f.account(second);
    assert.equal(f.seen({ userId: author, currentUserId: second }), null);
    f.account(account);
    f.advance(week);
    assert.equal(f.seen(), null);
});

test("LastSeen recognises typing only for a recent event from a verified member of the open channel", async t => {
    const f = fixture(t, { enabled: true, language: "fr" });
    const typing = { channel_id: channel, guild_id: guild, user_id: author, timestamp: Math.floor(f.clock / 1000) };
    f.event("typingStart", { ...typing, channel_id: second });
    f.event("typingStart", { ...typing, timestamp: typing.timestamp - 61 });
    f.event("typingStart", { ...typing, member: { user: { id: second } } });
    f.event("typingStart", typing, false);
    assert.deepEqual(f.queries, []);
    f.member({ user_id: second });
    f.event("typingStart", typing);
    await tick();
    assert.equal(f.seen(), null);
    f.member();
    f.event("typingStart", typing);
    await tick();
    assert.deepEqual(f.store.get(storageKey), [{ user: author, kind: "typing", at: f.clock }]);
    assert.equal(f.seen(), "Aujourd’hui à 12:34:56 (saisie dans un salon consulté)");
});

test("LastSeen includes a verified reaction to a readable message and drops inaccessible reaction targets", async t => {
    const f = fixture(t, { enabled: true });
    const reaction = { channel_id: channel, guild_id: guild, user_id: author, message_id: messageId };
    f.member();
    f.message({ author: { id: second }, flags: 1 << 6 });
    f.event("messageReactionAdd", reaction);
    await tick();
    assert.equal(f.seen(), null);
    f.message({ author: { id: second }, redacted: true });
    f.event("messageReactionAdd", reaction);
    await tick();
    assert.equal(f.seen(), null);
    f.message({ author: { id: second } });
    f.event("messageReactionAdd", reaction);
    await tick();
    assert.deepEqual(f.store.get(storageKey), [{ user: author, kind: "reaction", at: f.clock }]);
    assert.equal(f.seen(), "Today at 12:34:56 (reaction in an open channel)");
});

test("LastSeen shows only recently verified status in the viewed place and never stores the live status", async t => {
    const f = fixture(t, { enabled: true });
    const presence = { guild_id: guild, user: { id: author }, status: "online" };
    f.event("presenceUpdate", { ...presence, status: "invisible" });
    f.event("presenceUpdate", { ...presence, guild_id: second });
    assert.deepEqual(f.queries, []);
    f.member();
    f.event("presenceUpdate", presence);
    await tick();
    assert.equal(f.seen(), "Online (presence observed in the open server)");
    assert.deepEqual(f.store.get(storageKey), [{ user: author, kind: "presence", at: f.clock }]);
    f.select({ currentUserId: account, channelId: second, guildId: guild });
    assert.equal(f.seen(), "Today at 12:34:56 (presence observed in the open server)");
    f.select({ currentUserId: account, channelId: channel, guildId: guild });
    f.advance(2 * minute);
    assert.equal(f.seen(), "Today at 12:34:56 (presence observed in the open server)");
    f.event("presenceUpdate", { ...presence, status: "dnd" });
    await tick();
    assert.equal(f.seen(), "Do Not Disturb (presence observed in the open server)");
    f.advance(1000);
    f.event("presenceUpdate", { ...presence, status: "offline" });
    await tick();
    assert.equal(f.seen(), "Today at 12:36:57 (presence observed in the open server)");
});

test("LastSeen applies the latest queued presence when rapid updates arrive during cache verification", async t => {
    const f = fixture(t, { enabled: true });
    const presence = { guild_id: guild, user: { id: author } };
    f.member();
    const held = Promise.withResolvers();
    f.afterQuery(() => held.promise);
    f.event("presenceUpdate", { ...presence, status: "online" });
    f.event("presenceUpdate", { ...presence, status: "idle" });
    f.advance(1000);
    f.event("presenceUpdate", { ...presence, status: "offline" });
    assert.equal(f.queries.length, 1);
    held.resolve();
    await tick();
    assert.equal(f.queries.length, 2);
    assert.equal(f.seen(), "Today at 12:34:57 (presence observed in the open server)");
});

test("LastSeen observes a verified call participant and their departure without persisting session details", async t => {
    const f = fixture(t, { enabled: true, language: "fr" });
    const participant = { user_id: author, guild_id: guild, channel_id: channel, session_id: "fixture-participant" };
    const own = { user_id: account, guild_id: guild, channel_id: channel, session_id: "fixture-voice" };
    f.channel({ type: 2 });
    f.member();
    f.event("voiceStateUpdate", participant);
    f.event("ready", { user: { id: account }, session_id: "fixture-ready" });
    f.event("voiceStateUpdate", participant);
    assert.deepEqual(f.queries, []);
    f.event("voiceStateUpdate", own);
    f.event("voiceStateUpdate", { ...participant, guild_id: second });
    f.event("voiceStateUpdate", { ...participant, channel_id: null });
    assert.deepEqual(f.queries, []);
    f.event("voiceStateUpdate", participant);
    await tick();
    assert.deepEqual(f.store.get(storageKey), [{ user: author, at: f.clock, kind: "voice" }]);
    assert.equal(f.seen(), "Aujourd’hui à 12:34:56 (activité dans le salon vocal rejoint)");
    f.advance(1000);
    f.event("voiceStateUpdate", { ...participant, channel_id: null, session_id: "another-participant-session" });
    await tick();
    assert.equal(f.seen(), "Aujourd’hui à 12:34:56 (activité dans le salon vocal rejoint)");
    f.event("voiceStateUpdate", { ...participant, channel_id: null });
    await tick();
    assert.deepEqual(f.store.get(storageKey), [{ user: author, at: f.clock, kind: "voice" }]);
    assert.equal(f.seen(), "Aujourd’hui à 12:34:57 (activité dans le salon vocal rejoint)");
});

test("LastSeen drops a voice observation if the foreground room or call session changes before verification", async t => {
    const f = fixture(t, { enabled: true });
    const participant = { user_id: author, guild_id: guild, channel_id: channel, session_id: "fixture-participant" };
    const own = { user_id: account, guild_id: guild, channel_id: channel, session_id: "fixture-voice" };
    f.channel({ type: 2 });
    f.member();
    f.event("ready", { user: { id: account }, session_id: "fixture-ready" });
    f.event("voiceStateUpdate", own);
    const query = Promise.withResolvers();
    f.afterQuery(() => query.promise);
    f.event("voiceStateUpdate", participant);
    f.event("voiceStateUpdate", { ...own, session_id: "new-voice" });
    query.resolve();
    await tick();
    assert.equal(f.store.size, 0);
    f.afterQuery();
    f.select({ currentUserId: account, channelId: second, guildId: guild });
    f.event("voiceStateUpdate", participant);
    assert.equal(f.queries.length, 1);
    f.select({ currentUserId: account, channelId: channel, guildId: guild });
    f.channel({ type: 2, hidden: true });
    f.event("voiceStateUpdate", participant);
    await tick();
    assert.equal(f.store.size, 0);
});

test("LastSeen checks the entire batch for the active call before recording another participant", async t => {
    const f = fixture(t, { enabled: true });
    const participant = { user_id: author, guild_id: guild, channel_id: channel, session_id: "fixture-participant" };
    const own = { user_id: account, guild_id: guild, channel_id: channel, session_id: "fixture-voice" };
    f.channel({ type: 2 });
    f.member();
    f.event("ready", { user: { id: account }, session_id: "fixture-ready" });
    f.event("voiceStateUpdateBatch", { voice_states: [participant, own, { ...own, channel_id: second }] });
    assert.deepEqual(f.queries, []);
    f.event("voiceStateUpdateBatch", { voice_states: [{ ...participant, member: { user: { id: second } } }, own] });
    assert.deepEqual(f.queries, []);
    f.event("voiceStateUpdateBatch", { voice_states: [participant, own] });
    await tick();
    assert.equal(f.seen(), "Today at 12:34:56 (activity in a joined voice channel)");
});
