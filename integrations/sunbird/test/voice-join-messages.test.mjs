/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerVoiceJoinMessages } from "../voice-join-messages.mts";

const account = "100000000000000001";
const friend = "100000000000000002";
const other = "100000000000000003";
const server = "200000000000000001";
const channel = "300000000000000001";
const secondRoom = "300000000000000002";
const dm = "300000000000000003";
const view = String(1n << 10n);
const key = (first, second) => first.padStart(20, "0") + ":" + second.padStart(20, "0");
const voice = (user, room) => ({ guild_id: server, user_id: user, channel_id: room });
const ready = { user: { id: account } };

function fixture(t, options = {}, messages) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "relationships", "guilds", "members", "channels"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB NOT NULL)");
    }
    function write(table, entryKey, value) {
        db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(entryKey, JSON.stringify(value));
    }
    function friendship(fields = {}) {
        write("relationships", friend.padStart(20, "0"), { id: friend, type: 1, user: { id: friend }, ...fields });
    }
    function direct(fields = {}) {
        write("channels", key("0", dm), {
            id: dm, type: 1, recipients: [{ id: friend, global_name: "Mina", username: "mina" }], ...fields
        });
    }
    function room(fields = {}, id = channel) {
        write("channels", key(server, id), {
            id, guild_id: server, type: 2, name: "Salon vocal", permission_overwrites: [], ...fields
        });
    }
    function member(id, fields = {}, guild = server) {
        write("members", key(guild, id), { user_id: id, guild_id: guild, roles: [], ...fields });
    }
    write("meta", "me", { id: account });
    write("guilds", server.padStart(20, "0"), { id: server, owner_id: other, roles: [{ id: server, permissions: view }] });
    member(account);
    friendship();
    direct();
    room();
    room({ name: "Deuxième vocal" }, secondRoom);

    const signals = Object.fromEntries(["ready", "guildCreate", "guildDelete", "voiceStateUpdate", "voiceStateUpdateBatch"].map(name => [name, name]));
    const handlers = new Map(), toasts = [], reads = [], settings = {}, timers = [];
    let beforeRead, onSwitch, onUnload, schema, currentAccount = account, currentChannel = dm, currentGuild, time = 0;
    const module = registerVoiceJoinMessages({
        messages,
        ui: {
            currentPlace: () => ({ currentUserId: currentAccount, channelId: currentChannel, guildId: currentGuild }),
            toast: value => toasts.push(value)
        },
        settings: { define(spec) {
            schema = spec;
            for (const [k, item] of Object.entries(spec)) settings[k] = item.default;
            return settings;
        } },
        stores: { async sql(query, ...values) {
            reads.push(values);
            await beforeRead?.(values);
            return db.prepare(query).all(Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value])));
        } },
        gateway: signals,
        hook(signal, handler) { handlers.set(signal, handler.after); },
        sleep(ms) { return new Promise(resolve => timers.push({ ms, resolve })); },
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { onUnload = fn; }
    }, { enabled: true, ...options }, () => time);
    const dispatch = (name, value, ok = true) => handlers.get(name)?.(value, ok);
    return {
        module, toasts, reads, room, direct, friendship, dispatch, schema, member,
        navigate(id, guild) { currentChannel = id; currentGuild = guild; },
        timers,
        async tick(elapsed = 1_000) {
            time += elapsed;
            const timer = timers.shift();
            if (timer) { assert.equal(timer.ms, 1_000); timer.resolve(); }
            await setImmediate();
        },
        switchTo(id) { currentAccount = id; onSwitch(id); },
        stop() { onUnload(); },
        hold(fn) { beforeRead = fn; },
        set(name, value) { settings[name] = value; schema[name].onChange(); },
        async start(rows = []) {
            dispatch("ready", ready);
            dispatch("guildCreate", { id: server, voice_states: rows });
            await setImmediate();
        },
        async update(user, room, ok = true) {
            dispatch("voiceStateUpdate", voice(user, room), ok);
            await setImmediate();
        }
    };
}

test("a local-only row replaces the toast for an observed friend in the exact open DM", async t => {
    const rows = [];
    const f = fixture(t, {}, { addLocal(...args) { rows.push(args); return "local-id"; } });
    await f.start();
    await f.update(friend, channel);
    await f.update(friend, channel);
    assert.deepEqual(rows, [[dm, "Mina a rejoint « Salon vocal ». Personne d’autre dans ce salon.", { author: "Midnightcord · Vocal" }]]);
    assert.deepEqual(f.toasts, []);
    f.set("voiceJoinMessagesInline", false);
    await f.start();
    await f.update(friend, channel);
    assert.equal(rows.length, 1);
    assert.equal(f.toasts.length, 1);
});

test("the optional inbox defers a verified arrival until its own DM opens, preserving the latest participant list", async t => {
    const rows = [];
    const f = fixture(t, { allowedFriends: friend }, { addLocal(...args) { rows.push(args); } });
    assert.equal(f.schema.voiceJoinMessagesRecent.default, false);
    f.set("voiceJoinMessagesRecent", true);
    f.navigate(channel, server);
    f.member(other, { nick: "Jo" });
    await f.start();
    await f.update(friend, channel);
    await f.update(other, channel);
    assert.deepEqual(f.reads, []);
    assert.equal(f.timers.length, 1);
    f.navigate(secondRoom);
    await f.tick();
    await f.tick();
    assert.equal(f.reads.length, 1);
    assert.deepEqual(rows, []);
    f.navigate(dm);
    await f.tick();
    assert.deepEqual(rows, [[dm, "Mina a rejoint « Salon vocal ». Avec Jo.", { author: "Midnightcord · Vocal" }]]);
    assert.deepEqual(f.toasts, []);
    assert.equal(f.timers.length, 0);
    await f.update(friend, channel);
    assert.equal(rows.length, 1);
    await f.update(friend, null);
    await f.update(friend, channel);
    assert.equal(rows.length, 2);
    assert.equal(f.timers.length, 0);
});

test("only explicit non-ignored friends with a proved transition can create a deferred arrival", async t => {
    for (const reason of ["blank", "ignored", "unlisted", "same", "moving", "initial", "disabled", "failed"]) {
        const f = fixture(t, { allowedFriends: reason === "blank" ? "" : reason === "unlisted" ? other : friend,
            ignoredFriends: reason === "ignored" ? friend : "" });
        if (reason !== "disabled") f.set("voiceJoinMessagesRecent", true);
        f.navigate(channel, server);
        if (reason === "initial") f.dispatch("ready", ready);
        else await f.start(reason === "moving" ? [voice(friend, secondRoom)] : []);
        f.dispatch("voiceStateUpdateBatch", { guild_id: server,
            voice_states: [voice(friend, channel), ...(reason === "same" ? [voice(account, channel)] : [])]
        }, reason !== "failed");
        await setImmediate();
        assert.deepEqual(f.timers, [], reason);
        assert.deepEqual(f.reads, [], reason);
        assert.deepEqual(f.toasts, [], reason);
    }
});

test("deferred arrivals expire, track departures and lose authority on private, room or account changes", async t => {
    for (const reason of ["expired", "left", "moved", "same", "guild", "account", "ready", "settings", "stop",
        "group", "blocked", "redacted", "hidden", "denied", "malformed"]) {
        const f = fixture(t, { allowedFriends: friend });
        f.set("voiceJoinMessagesRecent", true);
        f.navigate(channel, server);
        await f.start();
        await f.update(friend, channel);
        assert.equal(f.timers.length, 1);
        if (reason === "left") await f.update(friend, null);
        if (reason === "moved") await f.update(friend, secondRoom);
        if (reason === "same") await f.update(account, channel);
        if (reason === "guild") f.dispatch("guildDelete", { id: server });
        if (reason === "account") { f.switchTo(other); f.switchTo(account); }
        if (reason === "ready") f.dispatch("ready", ready);
        if (reason === "settings") f.set("voiceJoinMessagesIgnored", friend);
        if (reason === "stop") f.stop();
        if (reason === "group") f.direct({ type: 3 });
        if (reason === "redacted") f.direct({ recipients: [{ id: friend, redacted: true }] });
        if (reason === "blocked") f.friendship({ type: 2 });
        if (reason === "hidden") f.room({ hidden: true });
        if (reason === "denied") f.room({ permission_overwrites: [{ id: account, type: 1, allow: "0", deny: view }] });
        if (reason === "malformed") f.dispatch("voiceStateUpdate", { guild_id: server, user_id: friend });
        f.navigate(dm);
        await f.tick(reason === "expired" ? 300_000 : 1_000);
        assert.deepEqual(f.toasts, [], reason);
        f.stop();
        await f.tick();
        assert.deepEqual(f.timers, [], reason);
    }
});

test("a delayed access check cannot publish to the wrong DM or restore a cancelled arrival", async t => {
    for (const reason of ["changed", "cancelled", "expired"]) {
        const rows = [];
        const f = fixture(t, { allowedFriends: friend }, { addLocal(...args) { rows.push(args); } });
        f.set("voiceJoinMessagesRecent", true);
        f.navigate(channel, server);
        await f.start();
        await f.update(friend, channel);
        const released = Promise.withResolvers();
        f.hold(args => args.length === 11 ? released.promise : undefined);
        f.navigate(dm);
        await f.tick();
        assert.equal(f.reads.at(-1).length, 11);
        if (reason === "changed") f.navigate(secondRoom);
        if (reason === "cancelled") await f.update(friend, null);
        if (reason === "expired") await f.tick(300_000);
        released.resolve();
        await setImmediate();
        assert.deepEqual(rows, [], reason);
        assert.deepEqual(f.toasts, [], reason);
    }
});

test("Markdown in cached names cannot turn the local row into a link or mention", async t => {
    const rows = [];
    const f = fixture(t, {}, { addLocal(_id, text) { rows.push(text); } });
    f.direct({ recipients: [{ id: friend, global_name: "@everyone" }] });
    f.room({ name: "[click](https://example.invalid)" });
    f.member(other, { nick: "**mod**" });
    await f.start([voice(other, channel)]);
    await f.update(friend, channel);
    assert.equal(rows.length, 1);
    assert.doesNotMatch(rows[0], /@everyone|https:\/\/|\*\*mod\*\*/u);
    assert.match(rows[0], /click/u);
    assert.match(rows[0], /mod/u);
});

test("a missing native message handler falls back to one toast and revoked DM access never emits", async t => {
    let attempts = 0;
    const f = fixture(t, {}, { addLocal() { attempts++; throw Error("unavailable"); } });
    await f.start();
    await f.update(friend, channel);
    assert.equal(attempts, 1);
    assert.equal(f.toasts.length, 1);
    await f.update(friend, null);
    f.hold(() => f.navigate(secondRoom));
    await f.update(friend, channel);
    assert.equal(attempts, 1);
    assert.equal(f.toasts.length, 1);
});

test("VoiceJoinMessages only announces a verified visible friend joining a voice channel", async t => {
    const f = fixture(t);
    assert.equal(f.module.title, "VoiceJoinMessages");
    assert.equal(f.schema.voiceJoinMessagesEnabled.type, "switch");
    await f.update(friend, channel);
    assert.deepEqual(f.reads, []);
    await f.start();
    await f.update(other, channel);
    await f.update(friend, channel, false);
    assert.deepEqual(f.toasts, []);
    await f.update(friend, channel);
    assert.deepEqual(f.toasts, ["Mina a rejoint « Salon vocal »."]);
    await f.update(friend, channel);
    await f.update(friend, secondRoom);
    assert.equal(f.toasts.length, 1);
    await f.update(friend, null);
    await f.update(friend, secondRoom);
    assert.deepEqual(f.toasts, ["Mina a rejoint « Salon vocal ».", "Mina a rejoint « Deuxième vocal ». Personne d’autre dans ce salon."]);
});

test("announces a friend joining a visible Stage but withholds other or unreadable room types", async t => {
    const f = fixture(t);
    f.room({ type: 13, name: null });
    await f.start();
    await f.update(friend, channel);
    assert.deepEqual(f.toasts, ["Mina a rejoint une scène. Personne d’autre dans ce salon."]);
    await f.update(friend, null);
    f.room({ type: 13, hidden: true });
    await f.update(friend, channel);
    await f.update(friend, null);
    f.room({ type: 13, permission_overwrites: [{ id: account, type: 1, allow: "0", deny: view }] });
    await f.update(friend, channel);
    await f.update(friend, null);
    f.room({ type: 13, guild_id: "200000000000000002" });
    await f.update(friend, channel);
    await f.update(friend, null);
    f.room({ type: 15 });
    await f.update(friend, channel);
    assert.deepEqual(f.toasts, ["Mina a rejoint une scène. Personne d’autre dans ce salon."]);
});

test("supports the Classic same-room option and correct self ordering in a gateway batch", async t => {
    const f = fixture(t);
    await f.start();
    f.dispatch("voiceStateUpdateBatch", { guild_id: server, voice_states: [voice(friend, channel), voice(account, channel)] });
    await setImmediate();
    assert.deepEqual(f.toasts, []);
    f.set("voiceJoinMessagesSameRoom", true);
    await f.start([voice(account, channel)]);
    await f.update(friend, channel);
    assert.deepEqual(f.toasts, ["Mina a rejoint « Salon vocal »."]);
});

test("rejects hidden rooms, blocked contacts, ambiguous DMs and removed friendship", async t => {
    for (const kind of ["blocked", "group", "denied", "hidden", "unfriended", "wrong recipient", "disallowed", "ignored"]) {
        const f = fixture(t, kind === "disallowed" ? { allowedFriends: other } : kind === "ignored" ? { ignoredFriends: friend } : {});
        if (kind === "blocked") f.friendship({ type: 2 });
        if (kind === "group") f.direct({ type: 3 });
        if (kind === "wrong recipient") f.direct({ recipients: [{ id: other }] });
        await f.start();
        if (kind === "denied") f.room({ permission_overwrites: [{ id: account, type: 1, allow: "0", deny: view }] });
        if (kind === "hidden") f.room({ hidden: true });
        if (kind === "unfriended") f.friendship({ deleted: true });
        await f.update(friend, channel);
        assert.deepEqual(f.toasts, [], kind);
    }
});

test("withholds a pending alert after channel, account, permission, or connection authority changes", async t => {
    for (const changed of ["navigate", "account", "disconnect", "guild removed", "disable", "stop", "permission"]) {
        const f = fixture(t);
        const pending = Promise.withResolvers();
        const release = Promise.withResolvers();
        f.hold(async args => {
            if (args.length === 11) {
                pending.resolve();
                await release.promise;
            }
        });
        await f.start();
        f.dispatch("voiceStateUpdate", voice(friend, channel));
        await pending.promise;
        if (changed === "navigate") f.navigate(secondRoom);
        else if (changed === "account") f.switchTo(other);
        else if (changed === "disconnect") await f.update(friend, null);
        else if (changed === "guild removed") f.dispatch("guildDelete", { id: server });
        else if (changed === "disable") f.set("voiceJoinMessagesEnabled", false);
        else if (changed === "stop") f.stop();
        else f.room({ permission_overwrites: [{ id: account, type: 1, allow: "0", deny: view }] });
        release.resolve();
        await setImmediate();
        assert.deepEqual(f.toasts, [], changed);
    }
});

test("uses the complete room roster and shows only verified cached names from that guild", async t => {
    const f = fixture(t, { friendDirectMessagesShowMemberCount: true });
    const remoteRoomMember = "100000000000000004";
    const foreignGuildMember = "100000000000000005";
    const mismatchedMember = "100000000000000006";
    const hiddenMember = "100000000000000007";
    const later = "100000000000000008";
    const differentGuild = "200000000000000002";
    f.member(other, { nick: "Jo", user: { id: other, username: "jo_123" } });
    f.member(remoteRoomMember, { nick: "Hors-salon" });
    f.member(foreignGuildMember, { nick: "Hors-serveur" }, differentGuild);
    f.member(mismatchedMember, { nick: "Ne pas afficher", user: { id: remoteRoomMember } });
    f.member(hiddenMember, { nick: "Profil retiré", redacted: true });
    f.member(later, { user: { id: later, global_name: "Lou" } });
    await f.start([voice(other, channel), voice(remoteRoomMember, secondRoom), voice(foreignGuildMember, channel),
        voice(mismatchedMember, channel), voice(hiddenMember, channel)]);
    f.dispatch("voiceStateUpdateBatch", { guild_id: server, voice_states: [voice(friend, channel), voice(later, channel)] });
    await setImmediate();
    assert.deepEqual(f.toasts, ["Mina a rejoint « Salon vocal ». Avec 5 autres personnes (Jo, …)."]);
    assert.deepEqual(JSON.parse(f.reads.at(-1).at(-1)), [other, foreignGuildMember, mismatchedMember, hiddenMember]);
});

test("respects count and member-name options independently and omits unavailable details", async t => {
    const countOnly = fixture(t, { friendDirectMessagesShowMemberCount: true, friendDirectMessagesShowMembers: false });
    countOnly.member(other, { nick: "Jo" });
    await countOnly.start([voice(other, channel)]);
    await countOnly.update(friend, channel);
    assert.deepEqual(countOnly.toasts, ["Mina a rejoint « Salon vocal ». Avec 1 autre personne."]);
    assert.equal(countOnly.reads.at(-1).at(-1), "[]");

    const nameOnly = fixture(t);
    nameOnly.member(other, { nick: "Jo" });
    await nameOnly.start([voice(other, channel)]);
    await nameOnly.update(friend, channel);
    assert.deepEqual(nameOnly.toasts, ["Mina a rejoint « Salon vocal ». Avec Jo."]);

    const withoutSnapshot = fixture(t, { friendDirectMessagesShowMemberCount: true });
    withoutSnapshot.dispatch("ready", ready);
    await withoutSnapshot.update(account, null);
    await withoutSnapshot.update(friend, null);
    await withoutSnapshot.update(friend, channel);
    assert.deepEqual(withoutSnapshot.toasts, ["Mina a rejoint « Salon vocal »."]);
});

test("does not show participant details after voice evidence or the display preference changes during the lookup", async t => {
    for (const change of ["departure", "partial event", "display preference"]) {
        const f = fixture(t, { friendDirectMessagesShowMemberCount: true });
        f.member(other, { nick: "Jo" });
        await f.start([voice(other, channel)]);
        const pending = Promise.withResolvers();
        const release = Promise.withResolvers();
        f.hold(async args => {
            if (args.length !== 11) return;
            pending.resolve();
            await release.promise;
        });
        f.dispatch("voiceStateUpdate", voice(friend, channel));
        await pending.promise;
        if (change === "departure") await f.update(other, null);
        else if (change === "partial event") f.dispatch("voiceStateUpdate", { user_id: other, channel_id: null });
        else f.set("voiceJoinMessagesShowMembers", false);
        release.resolve();
        await setImmediate();
        assert.deepEqual(f.toasts, ["Mina a rejoint « Salon vocal »."], change);
    }
});
