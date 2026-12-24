/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerWaitForSlot } from "../wait-for-slot.mts";

const account = "100000000000000001";
const owner = "100000000000000002";
const member = "100000000000000003";
const second = "100000000000000004";
const guild = "200000000000000001";
const otherGuild = "200000000000000002";
const channel = "300000000000000001";
const another = "300000000000000002";
const voiceAccess = (1n << 20n) | (1n << 10n);
const key = (server, id) => server.padStart(20, "0") + ":" + id.padStart(20, "0");
const menuContext = { id: channel, channelId: channel, guildId: guild, currentUserId: account, target: "channel" };

function fixture(t, { enabled = true, support = true, holdPermissions, openUrl, join, autoJoin } = {}) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB);"
        + "CREATE TABLE guilds(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE members(k TEXT PRIMARY KEY, v BLOB)");
    function put(table, k, row) { database.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(k, JSON.stringify(row)); }
    function guildRecord(permissions = voiceAccess) {
        put("guilds", guild.padStart(20, "0"), {
            properties: { id: guild, owner_id: owner }, roles: [{ id: guild, permissions: permissions.toString() }]
        });
    }
    function room(fields = {}) {
        put("channels", key(guild, channel), {
            id: channel, guild_id: guild, type: 2, name: "Vocal développement", user_limit: 2, permission_overwrites: [], ...fields
        });
    }
    put("meta", "me", { id: account });
    guildRecord();
    room();
    put("members", key(guild, account), { user_id: account, guild_id: guild, roles: [] });

    const menus = [];
    const notices = [];
    const dismissed = [];
    const toasts = [];
    const queries = [];
    const sleeps = [];
    const hooks = new Map();
    const accountSwitch = [];
    const unloads = [];
    const joins = [];
    const prefs = { waitForSlotEnabled: enabled, ...(join && { waitForSlotAutoJoin: autoJoin === true }) };
    let place = { currentUserId: account, guildId: guild };
    let render;
    let schema;
    let clock = 0;
    const feature = registerWaitForSlot({
        platform: "windows",
        ...(join && { discord: { async voice(...args) { joins.push(args); return join(...args); } } }),
        ui: {
            supportsVisibleChannelDecorationContext: support,
            currentPlace: () => ({ ...place }),
            addChannelDecoration(options) { render = options.render; return Object.assign(() => { render = undefined; }, { update() {} }); },
            addMenuAction(spec) {
                const menu = { ...spec, closed: false };
                menus.push(menu);
                return () => { menu.closed = true; };
            },
            notify(options) { notices.push(options); return () => dismissed.push(options); },
            openUrl,
            toast(value) { toasts.push(value); }
        },
        settings: { define(spec) { schema = spec; return prefs; } },
        gateway: { guildCreate: "create", voiceStateUpdate: "voice", voiceStateUpdateBatch: "batch", guildDelete: "deleted" },
        hook(signal, handler) { hooks.set(signal, handler.after); },
        stores: { async sql(query, ...values) {
            if (values.length === 6 && holdPermissions) await holdPermissions();
            queries.push(values);
            return database.prepare(query).all(Object.fromEntries(values.map((value, i) => [`?${i + 1}`, value])));
        } },
        sleep(ms) { return new Promise(resolve => sleeps.push({ ms, resolve })); },
        onAccountSwitch(fn) { accountSwitch.push(fn); },
        onUnload(fn) { unloads.push(fn); }
    }, { enabled }, () => clock);
    return {
        feature, menus, notices, dismissed, toasts, queries, room, guildRecord, joins, get schema() { return schema; },
        get menu() { return menus.findLast(item => item.label === "Attendre une place en vocal" && !item.closed); },
        get leave() { return menus.findLast(item => item.label === "Annuler l’attente dans ce salon" && !item.closed); },
        enable(next) { prefs.waitForSlotEnabled = next; schema.waitForSlotEnabled.onChange(); },
        cancel() { schema.waitForSlotCancel.onPress(); },
        press(context = menuContext) { this.menu?.onPress(context); },
        observe(signal, payload, ok = true) { hooks.get(signal)?.(payload, ok); },
        draw(id = channel) { return render?.({ channelId: id, currentUserId: account, visible: true }); },
        switchTo(value) { place.currentUserId = value; for (const fn of accountSwitch) fn(value); },
        goTo(value) { place.guildId = value; },
        advance(ms) { clock += ms; },
        unload() { for (const fn of unloads) fn(); },
        async tick() {
            const index = sleeps.findIndex(entry => entry.ms === 500);
            if (index >= 0) { clock += 500; sleeps.splice(index, 1)[0].resolve(); }
            await setImmediate();
        }
    };
}

function voice(user, destination) { return { user_id: user, guild_id: guild, channel_id: destination }; }

async function seed(f, users = [member, second]) {
    assert.equal(f.draw(), null);
    await setImmediate();
    f.observe("create", { id: guild, voice_states: users.map(user => voice(user, channel)) });
}

test("enables the native queue menu only with a verified visible roster", async t => {
    const unsupported = fixture(t, { support: false });
    assert.equal(unsupported.feature, undefined);
    const f = fixture(t, { enabled: false });
    assert.equal(f.feature.title, "WaitForSlot");
    assert.equal(f.menu, undefined);
    f.enable(true);
    assert.equal(f.menu.visible(menuContext), false);
    f.observe("voice", voice(member, channel));
    assert.equal(f.menu.visible(menuContext), false);
    await seed(f);
    assert.equal(f.menu.visible(menuContext), true);
    assert.equal(f.menu.visible({ ...menuContext, guildId: undefined }), true);
    assert.equal(f.menu.visible({ ...menuContext, id: another, channelId: another }), false);
    assert.equal(f.menu.visible({ ...menuContext, guildId: otherGuild }), false);
    assert.equal(f.menu.visible({ ...menuContext, currentUserId: owner }), false);
});

test("watches one full channel and notifies once when the last occupied seat frees", async t => {
    const f = fixture(t);
    await seed(f);
    f.press({ ...menuContext, guildId: undefined });
    await setImmediate();
    assert.match(f.toasts[0], /attente dans Vocal développement/);
    assert.equal(f.queries.length, 2);
    await f.tick();
    assert.deepEqual(f.notices, []);
    f.observe("voice", voice(member, null));
    await f.tick();
    assert.equal(f.queries.length, 3);
    assert.deepEqual(f.notices, [{ title: "Une place est libre en vocal", body: "Tu peux rejoindre Vocal développement depuis la liste des salons." }]);
    f.observe("voice", voice(second, null));
    await f.tick();
    assert.equal(f.notices.length, 1);
});

test("rejects unlimited, already open, unjoinable, and capacity-bypassing rooms", async t => {
    for (const kind of ["unlimited", "open", "locked", "bypassed", "stage", "joined"]) {
        const f = fixture(t);
        if (kind === "unlimited") f.room({ user_limit: 0 });
        if (kind === "open") f.room({ user_limit: 3 });
        if (kind === "locked") f.room({ permission_overwrites: [{ id: account, type: 1, allow: "0", deny: String(1n << 20n) }] });
        if (kind === "bypassed") f.guildRecord(voiceAccess | (1n << 24n));
        if (kind === "stage") f.room({ type: 13 });
        await seed(f, kind === "joined" ? [account, member] : undefined);
        f.press();
        await setImmediate();
        assert.ok(f.toasts.length === 0 || f.toasts[0].includes("disponible"), kind);
        f.observe("voice", voice(member, null));
        await f.tick();
        assert.deepEqual(f.notices, [], kind);
    }
});

test("rechecks capacity and permissions before notifying and discards stale account actions", async t => {
    for (const reason of ["permissions", "capacity", "guild", "account", "cancel", "disable", "unload", "roster"]) {
        const f = fixture(t);
        await seed(f);
        f.press();
        await setImmediate();
        if (reason === "permissions") f.guildRecord(1n << 10n);
        if (reason === "capacity") f.room({ user_limit: 1 });
        if (reason === "guild") f.goTo(otherGuild);
        if (reason === "account") f.switchTo(owner);
        if (reason === "cancel") f.cancel();
        if (reason === "disable") f.enable(false);
        if (reason === "unload") f.unload();
        if (reason === "roster") f.observe("create", { id: guild, voice_states: [voice(member, channel), voice(member, channel)] });
        f.observe("voice", voice(member, null));
        await f.tick();
        assert.deepEqual(f.notices, [], reason);
    }
});

test("keeps waiting when the room fills again during the fresh permission check", async t => {
    const pending = Promise.withResolvers();
    let reads = 0;
    const f = fixture(t, { holdPermissions: () => { if (++reads === 2) return pending.promise; } });
    await seed(f);
    f.press();
    await setImmediate();
    f.observe("voice", voice(member, null));
    await f.tick();
    assert.equal(reads, 2);
    f.observe("voice", voice(member, channel));
    pending.resolve();
    await setImmediate();
    assert.deepEqual(f.notices, []);
    f.observe("voice", voice(second, null));
    await f.tick();
    assert.equal(f.notices.length, 1);
});

async function offer(t, holdPermissions) {
    const opened = [];
    const f = fixture(t, { openUrl(url) { opened.push(url); }, holdPermissions });
    await seed(f);
    f.press();
    await setImmediate();
    f.observe("voice", voice(member, null));
    await f.tick();
    assert.equal(f.notices.length, 1);
    assert.deepEqual(opened, []);
    return { f, opened, click: f.notices[0].onPress };
}

test("the banner opens the verified room on explicit click only, and only once", async t => {
    const { f, opened, click } = await offer(t);
    click();
    click();
    await setImmediate();
    assert.deepEqual(opened, [`discord://-/channels/${guild}/${channel}`]);
    assert.equal(f.queries.length, 4);
});

test("the free-slot action becomes inert when stale or the room can no longer be joined", async t => {
    for (const reason of ["permission", "full", "joined", "guild", "account", "cancel", "disable", "unload", "expired", "replaced"]) {
        const { f, click, opened } = await offer(t);
        if (reason === "permission") f.guildRecord(1n << 10n);
        if (reason === "full") f.observe("voice", voice(member, channel));
        if (reason === "joined") f.observe("voice", voice(account, channel));
        if (reason === "guild") f.goTo(otherGuild);
        if (reason === "account") { f.switchTo(owner); f.switchTo(account); }
        if (reason === "cancel") f.cancel();
        if (reason === "disable") { f.enable(false); f.enable(true); }
        if (reason === "unload") f.unload();
        if (reason === "expired") f.advance(15_000);
        if (reason === "replaced") f.press();
        click();
        await setImmediate();
        assert.deepEqual(opened, [], reason);
    }
});

test("a delayed click cannot open the room after an account switch", async t => {
    const pending = Promise.withResolvers();
    let reads = 0;
    const { f, opened, click } = await offer(t, () => { if (++reads === 3) return pending.promise; });
    click();
    assert.equal(reads, 3);
    f.switchTo(owner);
    pending.resolve();
    await setImmediate();
    assert.deepEqual(opened, []);
});

test("the selected channel menu swaps queue and leave actions and rejects a stale leave", async t => {
    const f = fixture(t);
    await seed(f);
    assert.equal(f.leave, undefined);
    f.press();
    await setImmediate();
    const leave = f.leave;
    assert.equal(f.menu.visible(menuContext), false);
    assert.equal(leave.visible(menuContext), true);
    for (const context of [
        { ...menuContext, id: another, channelId: another },
        { ...menuContext, guildId: otherGuild },
        { ...menuContext, currentUserId: owner },
        { ...menuContext, target: "user" }
    ]) {
        assert.equal(leave.visible(context), false);
        leave.onPress(context);
        assert.equal(f.leave, leave);
    }
    leave.onPress({ ...menuContext, guildId: undefined });
    assert.equal(f.leave, undefined);
    assert.equal(f.menu.visible(menuContext), true);
    assert.equal(f.toasts.at(-1), "Attente annulée.");
    f.press();
    await setImmediate();
    leave.onPress(menuContext);
    assert.equal(f.leave.visible(menuContext), true);
    f.observe("voice", voice(member, null));
    await f.tick();
    await f.tick();
    assert.equal(f.leave, undefined);
    assert.equal(f.notices.length, 1);
});

test("leaving via the channel menu invalidates the slot even during its final cache check", async t => {
    const pending = Promise.withResolvers();
    let reads = 0;
    const f = fixture(t, { holdPermissions: () => { if (++reads === 2) return pending.promise; } });
    await seed(f);
    f.press();
    await setImmediate();
    f.observe("voice", voice(member, null));
    await f.tick();
    assert.equal(reads, 2);
    f.leave.onPress(menuContext);
    pending.resolve();
    await setImmediate();
    assert.equal(f.leave, undefined);
    assert.deepEqual(f.notices, []);
});

test("the temporary room offer is dismissed on expiry or when leaving the server", async t => {
    for (const reason of ["expired", "guild"]) {
        const { f, click, opened } = await offer(t);
        assert.equal(f.notices[0].durationMs, 15_000);
        if (reason === "expired") f.advance(15_000);
        else f.goTo(otherGuild);
        await f.tick();
        assert.deepEqual(f.dismissed, f.notices);
        f.goTo(guild);
        click();
        await setImmediate();
        assert.deepEqual(opened, []);
    }
});

async function freed(f) {
    await seed(f);
    f.press();
    await setImmediate();
    f.observe("voice", voice(member, null));
    await f.tick();
    await setImmediate();
}

test("with a voice host the banner joins the room, and auto join skips the banner", async t => {
    const f = fixture(t, { join: async () => {} });
    assert.equal(f.schema.waitForSlotAutoJoin.default, false);
    await freed(f);
    assert.deepEqual(f.joins, []);
    assert.equal(f.notices.length, 1);
    assert.equal(f.notices[0].body, "Rejoindre Vocal développement.");
    f.notices[0].onPress();
    await setImmediate();
    await setImmediate();
    assert.deepEqual(f.joins, [["join", channel]]);
    assert.match(f.toasts.at(-1), /Connexion à Vocal développement/);

    const auto = fixture(t, { join: async () => {}, autoJoin: true });
    await freed(auto);
    assert.deepEqual(auto.joins, [["join", channel]]);
    assert.deepEqual(auto.notices, []);
    assert.match(auto.toasts.at(-1), /Place libre : connexion à Vocal développement/);
});

test("a failed auto join falls back to the banner and its link", async t => {
    const opened = [];
    const f = fixture(t, { join: async () => { throw new Error("not in build"); }, autoJoin: true, openUrl: url => opened.push(url) });
    await freed(f);
    assert.equal(f.joins.length, 1);
    assert.equal(f.notices.length, 1);
    f.notices[0].onPress();
    await setImmediate();
    await setImmediate();
    assert.equal(f.joins.length, 2);
    assert.deepEqual(opened, [`discord://-/channels/${guild}/${channel}`]);
});
