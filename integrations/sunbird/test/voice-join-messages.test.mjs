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

function fixture(t, options = {}) {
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
    write("meta", "me", { id: account });
    write("guilds", server.padStart(20, "0"), { id: server, owner_id: other, roles: [{ id: server, permissions: view }] });
    write("members", key(server, account), { user_id: account, guild_id: server, roles: [] });
    friendship();
    direct();
    room();
    room({ name: "Deuxième vocal" }, secondRoom);

    const signals = Object.fromEntries(["ready", "guildCreate", "guildDelete", "voiceStateUpdate", "voiceStateUpdateBatch"].map(name => [name, name]));
    const handlers = new Map(), toasts = [], reads = [], settings = {};
    let beforeRead, onSwitch, onUnload, schema, currentAccount = account, currentChannel = dm;
    const module = registerVoiceJoinMessages({
        ui: {
            currentPlace: () => ({ currentUserId: currentAccount, channelId: currentChannel }),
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
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { onUnload = fn; }
    }, { enabled: true, ...options });
    const dispatch = (name, value, ok = true) => handlers.get(name)?.(value, ok);
    return {
        module, toasts, reads, room, direct, friendship, dispatch, schema,
        navigate(id) { currentChannel = id; },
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
    assert.deepEqual(f.toasts, ["Mina a rejoint « Salon vocal ».", "Mina a rejoint « Deuxième vocal »."]);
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
            if (args.length === 10) {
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
