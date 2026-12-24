/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerVoiceButtons } from "../voice-buttons.mts";

const account = "100000000000000001";
const peer = "100000000000000002";
const other = "100000000000000003";
const guild = "200000000000000001";
const room = "300000000000000001";
const dm = "300000000000000002";
const otherDm = "300000000000000003";
const session = "local-session";
const channelContext = { target: "channel", id: room, channelId: room, guildId: guild, currentUserId: account };
const userContext = { target: "user", id: peer, userId: peer, currentUserId: account };
const key = (first, second) => first.padStart(20, "0") + ":" + second.padStart(20, "0");
const voice = (user, fields = {}) => ({ user_id: user, guild_id: guild, channel_id: room, session_id: user === account ? session : "other",
    self_mute: false, self_deaf: false, ...fields });

function fixture(t, { defaults = {}, native = true, operation, delay } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT)");
    function owner(id) { db.prepare("INSERT OR REPLACE INTO meta VALUES ('me', ?)").run(JSON.stringify({ id })); }
    function direct(fields = {}, id = dm) {
        db.prepare("INSERT OR REPLACE INTO channels VALUES (?, ?)").run(key("0", id),
            JSON.stringify({ id, type: 1, recipients: [{ id: peer }], ...fields }));
    }
    owner(account);
    direct();
    db.prepare("INSERT INTO channels VALUES (?, ?)").run(key(guild, room), JSON.stringify({ id: room, guild_id: guild, type: 2 }));
    const settings = {}, menus = [], opened = [], controls = [], notices = [], reads = [], switches = [], unloads = [];
    const hooks = new Map();
    const place = { currentUserId: account, channelId: room, guildId: guild };
    let schema, render, current = account;
    const plugin = registerVoiceButtons({
        platform: "windows",
        settings: { define(spec) {
            schema = spec;
            for (const [k, item] of Object.entries(spec)) settings[k] = item.default;
            return settings;
        } },
        ui: {
            supportsVisibleChannelDecorationContext: native,
            currentPlace: () => ({ ...place }),
            addChannelDecoration(options) {
                render = options.render;
                return Object.assign(() => { render = undefined; }, { update() {} });
            },
            addMenuAction(options) {
                const action = { ...options, removed: false };
                menus.push(action);
                return () => { action.removed = true; };
            },
            toast: value => notices.push(value),
            openUrl: value => opened.push(value)
        },
        discord: { foregroundUser: () => current, voice(action) { controls.push(action); return operation?.() ?? Promise.resolve(); } },
        gateway: { ready: "ready", guildCreate: "create", voiceStateUpdate: "voice", voiceStateUpdateBatch: "batch" },
        hook(signal, handler) {
            if (!hooks.has(signal)) hooks.set(signal, []);
            hooks.get(signal).push(handler.after);
        },
        stores: { async sql(query, ...values) {
            reads.push(values);
            if (values.length === 2 && delay) await delay.promise;
            return db.prepare(query).all(Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value])));
        } },
        sleep: () => new Promise(() => {}),
        onAccountSwitch(fn) { switches.push(fn); },
        onUnload(fn) { unloads.push(fn); }
    }, { enabled: true, ...defaults });
    function emit(name, event, ok = true) { for (const fn of hooks.get(name) ?? []) fn(event, ok); }
    const menu = pattern => menus.find(item => !item.removed && pattern.test(item.label));
    return {
        plugin, schema, menus, opened, controls, notices, reads, place, owner, direct, emit, menu,
        get chat() { return menu(/Ouvrir/); },
        async start(fields = {}, { visible = true, ready = true } = {}) {
            if (ready) emit("ready", { user: { id: account }, session_id: session });
            render?.({ currentUserId: account, channelId: room, visible });
            await setImmediate();
            emit("create", { id: guild, voice_states: [voice(account, fields), voice(peer)] });
        },
        set(field, value) { settings[field] = value; schema[field].onChange(); },
        switchTo(value) { place.currentUserId = current = value; switches.forEach(fn => fn(value)); },
        changeForeground(value) { current = value; },
        stop() { unloads.forEach(fn => fn()); }
    };
}

test("requires Windows room visibility, a successful READY and the local voice session", async t => {
    const absent = fixture(t, { native: false });
    assert.equal(absent.plugin, undefined);
    for (const reason of ["disabled", "invisible", "no ready", "other device"]) {
        const f = fixture(t, { defaults: { enabled: reason !== "disabled" } });
        await f.start(reason === "other device" ? { session_id: "another" } : {},
            { visible: reason !== "invisible", ready: reason !== "no ready" });
        assert.ok(!f.chat?.visible(userContext));
        f.menu(/micro/)?.onPress(channelContext);
        assert.deepEqual(f.controls, []);
    }
});

test("voice actions use only the foreground user's controls and wait for an acknowledged state change", async t => {
    const f = fixture(t);
    await f.start();
    assert.equal(f.plugin.title, "VoiceButtons");
    const mute = f.menu(/Couper mon micro/);
    assert.ok(mute.visible(channelContext));
    for (const ctx of [userContext, { ...channelContext, currentUserId: peer }, { ...channelContext, channelId: dm },
        { ...channelContext, id: dm }, { ...channelContext, guildId: other }]) {
        assert.equal(mute.visible(ctx), false);
        mute.onPress(ctx);
    }
    await mute.onPress(channelContext);
    await mute.onPress(channelContext);
    assert.deepEqual(f.controls, ["toggleMute"]);
    f.emit("voice", voice(account, { self_mute: true }), false);
    assert.equal(mute.removed, false);
    f.emit("batch", { guild_id: guild, voice_states: [voice(account, { self_mute: true })] });
    assert.equal(mute.removed, true);
    assert.ok(f.menu(/Réactiver mon micro/));
    mute.onPress(channelContext);
    await f.menu(/Couper mon son/).onPress(channelContext);
    assert.deepEqual(f.controls, ["toggleMute", "toggleDeafen"]);
    f.emit("voice", voice(account, { channel_id: null }));
    assert.ok(f.menus.every(menu => menu.removed));
});

test("chat navigates to one verified existing DM for a participant and does not touch messages", async t => {
    const f = fixture(t);
    await f.start();
    assert.equal(f.chat.visible(userContext), true);
    for (const ctx of [channelContext, { ...userContext, userId: account }, { ...userContext, currentUserId: peer },
        { ...userContext, id: other, userId: other }, { ...userContext, id: account, userId: account }]) {
        assert.equal(f.chat.visible(ctx), false);
        f.chat.onPress(ctx);
    }
    f.chat.onPress(userContext);
    f.chat.onPress(userContext);
    await setImmediate();
    assert.deepEqual(f.opened, ["discord://-/channels/@me/" + dm]);
    assert.deepEqual(f.reads.slice(1), [[account, peer]]);
    assert.deepEqual(f.controls, []);
});

test("ambiguous, ineligible or stale DM actions never navigate", async t => {
    for (const reason of ["duplicate", "recipient", "redacted", "hidden", "group", "owner", "account", "guild", "peer", "call",
        "setting", "disabled", "unload", "foreground"]) {
        const delay = Promise.withResolvers();
        const f = fixture(t, { delay });
        await f.start();
        f.chat.onPress(userContext);
        if (reason === "duplicate") f.direct({}, otherDm);
        if (reason === "recipient") f.direct({ recipients: [{ id: other }] });
        if (reason === "redacted") f.direct({ recipients: [{ id: peer, redacted: true }] });
        if (reason === "hidden") f.direct({ hidden: true });
        if (reason === "group") f.direct({ type: 3 });
        if (reason === "owner") f.owner(other);
        if (reason === "account") { f.switchTo(other); f.switchTo(account); }
        if (reason === "guild") f.place.guildId = other;
        if (reason === "peer") f.emit("voice", voice(peer, { channel_id: null }));
        if (reason === "call") f.emit("voice", voice(account, { channel_id: null }));
        if (reason === "setting") f.set("voiceButtonsChat", false);
        if (reason === "disabled") f.set("voiceButtonsEnabled", false);
        if (reason === "unload") f.stop();
        if (reason === "foreground") f.changeForeground(other);
        delay.resolve();
        await setImmediate();
        assert.deepEqual(f.opened, [], reason);
    }
});

test("a rejected action never retries, respects individual switches and drops old menu callbacks", async t => {
    const f = fixture(t, { operation() { throw new Error("refused"); }, defaults: { showChatButton: false, showMuteButton: false } });
    await f.start({ self_deaf: true });
    const restore = f.menu(/Réactiver mon son/);
    assert.equal(f.menu(/micro/), undefined);
    assert.equal(f.chat, undefined);
    await restore.onPress(channelContext);
    assert.equal(f.notices.length, 1);
    f.set("voiceButtonsDeafen", false);
    f.set("voiceButtonsMute", true);
    await restore.onPress(channelContext);
    assert.deepEqual(f.controls, ["toggleDeafen"]);
    assert.ok(f.menu(/micro/));
    f.stop();
    assert.ok(f.menus.every(menu => menu.removed));
});
