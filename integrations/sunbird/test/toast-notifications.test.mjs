/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { logCacheKey } from "../message-log-cache-scope.mts";
import preferencesModule from "../preferences.ts";
import { registerToastNotifications } from "../toast-notifications.mts";

const me = "123456789012345678";
const peer = "223456789012345678";
const other = "323456789012345678";
const dm = "423456789012345678";
const group = "523456789012345678";
const guild = "623456789012345678";
const room = "723456789012345678";
const first = BigInt("823456789012345678");

function fixture(t, defaults = {}, allowAlert, navigation) {
    const db = new DatabaseSync(":memory:");
    for (const table of ["meta", "channels", "messages", "relationships", "guilds", "members", "user_guild_settings"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v TEXT)");
    }
    t.after(() => db.close());
    const setRow = (table, key, data) => db.prepare("INSERT OR REPLACE INTO " + table + " (k, v) VALUES (?, ?)").run(key, JSON.stringify(data));
    setRow("meta", "me", { id: me });
    const where = { currentUserId: me };
    const settings = {};
    const queries = [];
    const notices = [];
    const opened = [];
    const deadlines = [];
    const signal = {};
    const hooks = new Map();
    let sharing = false, change;
    let readGate, resultGate, onChange, onUnload, receive, schema;
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const module = registerToastNotifications({
        gateway: { messageCreate: signal, presenceUpdate: "presence", ready: "ready", sessionsReplace: "sessions" },
        hook(key, handler) { hooks.set(key, handler); },
        on(event, handler) { assert.equal(event, signal); receive = handler; },
        settings: {
            define(fields) {
                schema = fields;
                for (const [field, { default: value }] of Object.entries(fields)) settings[field] = value;
                return settings;
            }
        },
        ui: {
            currentPlace: () => ({ ...where }),
            ...(navigation && { openUrl(url) { opened.push(url); } }),
            notify(options) {
                const notice = { ...options, closed: false };
                notices.push(notice);
                return () => { notice.closed = true; };
            }
        },
        stores: {
            async sql(query, ...args) {
                if (readGate) await readGate;
                const bindings = Object.fromEntries(args.map((value, i) => [String(i + 1), value]));
                const rows = db.prepare(query).all(bindings);
                queries.push({ args, rows });
                if (resultGate) await resultGate;
                return rows;
            }
        },
        sleep(ms) {
            if (ms < 1000) return Promise.resolve();
            const deadline = Promise.withResolvers();
            deadlines.push(deadline.resolve);
            return deadline.promise;
        },
        onAccountSwitch(listener) { onChange = listener; },
        onUnload(listener) { onUnload = listener; }
    }, defaults, allowAlert, undefined, navigation?.allowed, {
        isStreaming: () => sharing,
        onStreamerChange(handler) { change = handler; return () => { change = undefined; }; }
    });
    const set = (key, value) => { settings[key] = value; schema[key].onChange(); };
    return {
        module, settings, notices, queries, where, flush, set, receive, schema, opened, deadlines,
        streaming(value) { sharing = value; change?.(); },
        emit(event, data, ok = true) { hooks.get(event).after(data, ok); },
        switchTo(id) { onChange(id); where.currentUserId = id; },
        unload() { onUnload(); },
        hold(promise) { readGate = promise; },
        holdResult(promise) { resultGate = promise; },
        example() { schema.toastNotificationsExample.onPress(); },
        owner(id) { setRow("meta", "me", { id }); },
        notifications(level, extra = {}) {
            setRow("user_guild_settings", guild.padStart(20, "0"), {
                guild_id: guild, message_notifications: level, ...extra
            });
        },
        channel(id, type, guildId = null, extra = {}) {
            setRow("channels", logCacheKey(guildId ?? "0", id), { id, type, guild_id: guildId, ...extra });
        },
        server(name, extra = {}) { setRow("guilds", guild.padStart(20, "0"), { properties: { id: guild, name }, ...extra }); },
        omitGuildCache() { db.exec("DROP TABLE guilds"); },
        membership(extra = {}) { setRow("members", logCacheKey(guild, me), { user_id: me, guild_id: guild, ...extra }); },
        message(n, channel, guildId = null, extra = {}) {
            const id = String(first + BigInt(n));
            const event = { id, channel_id: channel, guild_id: guildId, author: { id: peer, username: "Synthetic author" }, type: 0 };
            setRow("messages", logCacheKey(channel, id), { ...event, content: "Synthetic body", ...extra });
            return event;
        },
        removeMessage(event) {
            db.prepare("DELETE FROM messages WHERE k = ?").run(logCacheKey(event.channel_id, event.id));
        },
        befriend(id) { setRow("relationships", id, { id, type: 1 }); },
        async push(event) { receive(event); await flush(); }
    };
}

test("registers native settings, restores supported Classic options, and requires local activation", async t => {
    const { ToastNotifications } = preferencesModule.readSunbirdPreferencesFromObject({
        plugins: { ToastNotifications: { enabled: true, timeout: 7, maxNotifications: 2, notifyFor: room, groupMessages: false,
            toastNotificationsContextTitle: true } }
    }, { preserveMissing: true });
    const f = fixture(t, ToastNotifications);
    assert.ok(f.module);
    assert.equal(f.settings.toastNotificationsContextTitle, false);
    assert.equal(Object.hasOwn(ToastNotifications, "toastNotificationsContextTitle"), false);
    for (const [key, min, max, initial] of [
        ["toastNotificationsTimeout", 1, 15, 7], ["toastNotificationsMax", 1, 5, 2]
    ]) {
        const { type, writable, min: lower, max: upper, default: value } = f.schema[key];
        assert.deepEqual({ type, writable, lower, upper, value }, { type: "number", writable: true, lower: min, upper: max, value: initial });
    }
    f.channel(dm, 1);
    f.channel(group, 3);
    const draft = f.message(1, dm);
    await f.push(draft);
    assert.deepEqual(f.queries, []);
    f.example();
    assert.equal(f.notices[0].durationMs, 7000);
    f.set("toastNotificationsEnabled", true);
    assert.equal(f.notices[0].closed, true);
    await f.push(draft);
    await f.push(f.message(2, group));
    assert.deepEqual(f.notices.slice(1), [{ title: "Nouveau message privé", body: "Discord", durationMs: 7000, closed: false }]);
    assert.ok(f.queries.every(({ rows }) => rows.every(row => row.body === null && row.author === null)));
    assert.equal(f.settings.toastNotificationsChannels, room);
});

test("Streamer mode closes previews and cancels in-flight banners even for a short share", async t => {
    const f = fixture(t);
    f.channel(dm, 1);
    f.set("toastNotificationsEnabled", true);
    assert.equal(f.settings.toastNotificationsStreamer, true);
    await f.push(f.message(1, dm));
    const hold = Promise.withResolvers();
    f.holdResult(hold.promise);
    f.receive(f.message(2, dm));
    await f.flush();
    f.streaming(true);
    assert.equal(f.notices[0].closed, true);
    const before = f.queries.length;
    await f.push(f.message(3, dm));
    assert.equal(f.queries.length, before);
    f.streaming(false);
    hold.resolve();
    await f.flush();
    assert.equal(f.notices.length, 1);
    f.streaming(true);
    f.set("toastNotificationsStreamer", false);
    await f.push(f.message(4, dm));
    assert.equal(f.notices.length, 2);
});

test("DND is opt-in and follows only successful events for the active account and its own session", async t => {
    const { ToastNotifications } = preferencesModule.readSunbirdPreferencesFromObject({
        plugins: { ToastNotifications: { respectDoNotDisturb: true, disableInStreamerMode: false } }
    }, { preserveMissing: true });
    const f = fixture(t, ToastNotifications);
    assert.equal(f.settings.toastNotificationsDnd, true);
    assert.equal(f.settings.toastNotificationsStreamer, false);
    f.set("toastNotificationsEnabled", true);
    f.channel(dm, 1);
    const status = (id, status) => ({ user: { id }, status });
    f.emit("presence", status(peer, "dnd"));
    f.emit("presence", status(me, "dnd"), false);
    await f.push(f.message(1, dm));
    f.emit("ready", { user: { id: me }, session_id: "local", sessions: [{ session_id: "local", status: "dnd" }] });
    assert.equal(f.notices[0].closed, true);
    f.emit("sessions", [{ session_id: "all", status: "online" }, { session_id: "foreign" }]);
    await f.push(f.message(2, dm));
    assert.equal(f.notices.length, 1);
    f.emit("sessions", [{ session_id: "local" }, { session_id: "all", status: "online" }]);
    await f.push(f.message(3, dm));
    assert.equal(f.notices.length, 2);
    f.emit("presence", status(me, "dnd"));
    await f.push(f.message(4, dm));
    assert.equal(f.notices.length, 2);
    f.switchTo(other);
    f.switchTo(me);
    f.emit("sessions", [{ session_id: "local", status: "dnd" }]);
    await f.push(f.message(5, dm));
    assert.equal(f.notices.length, 3);
    f.unload();
    f.streaming(true);
});

test("reply titles show only the locally approved author of the exact same-channel reference", async t => {
    const f = fixture(t);
    f.channel(dm, 1);
    f.set("toastNotificationsEnabled", true);
    const reply = async (n, fields = {}) => {
        const event = f.message(n, dm, null, {
            type: 19, message_reference: { channel_id: dm, message_id: String(first) },
            referenced_message: { channel_id: dm, id: String(first), author: { id: other, username: "Camille" },
                content: "Contenu cité privé", ...fields }
        });
        await f.push({ ...event, type: 19 });
        return f.notices.at(-1).title;
    };
    await reply(1);
    assert.ok(!Object.hasOwn(f.queries.at(-1).rows[0], "replyAuthor"));
    f.set("toastNotificationsPreview", true);
    await reply(2);
    assert.ok(!Object.hasOwn(f.queries.at(-1).rows[0], "replyAuthor"));
    f.set("toastNotificationsReplyTitle", true);
    assert.match(await reply(3), /Synthetic author répond à Camille/u);
    assert.ok(!JSON.stringify(f.queries).includes("Contenu cité privé"));
    for (const [i, fields] of [
        { channel_id: group }, { id: String(first + 1n) }, { guild_id: guild }, { flags: 64 },
        { deleted: true }, { redacted: true }, { author: { username: "https://example.invalid/" } }
    ].entries()) assert.doesNotMatch(await reply(4 + i, fields), /répond à/u);
    f.set("toastNotificationsPreview", false);
    assert.doesNotMatch(await reply(12), /Camille/u);
    assert.ok(!Object.hasOwn(f.queries.at(-1).rows[0], "replyAuthor"));
});

test("adds only exact in-cache location names to existing banners when both local choices are enabled", async t => {
    const f = fixture(t, { notifyFor: room });
    f.set("toastNotificationsEnabled", true);
    f.channel(room, 0, guild, { name: "discussion" });
    f.server("Serveur de test");
    f.membership();
    f.set("toastNotificationsPreview", true);
    await f.push(f.message(1, room, guild));
    assert.equal(f.notices[0].title, "Nouveau message dans un serveur · Synthetic author");
    assert.equal(Object.hasOwn(f.queries[0].rows[0], "channelName"), false);
    f.set("toastNotificationsContextTitle", true);
    await f.push(f.message(2, room, guild));
    assert.deepEqual(f.notices[1], {
        title: "Nouveau message dans un serveur · Synthetic author · #discussion · Serveur de test",
        body: "Synthetic body", durationMs: 5000, closed: false
    });
    assert.equal(f.queries.length, 2, "location uses the same notice cache read");
    assert.deepEqual(f.queries[1].args.slice(-2), [guild.padStart(20, "0"), logCacheKey(guild, me)]);

    f.set("toastNotificationsPreview", false);
    await f.push(f.message(3, room, guild));
    assert.deepEqual(f.notices[2], {
        title: "Nouveau message dans un serveur", body: "Discord", durationMs: 5000, closed: false
    });
    assert.equal(f.queries.at(-1).rows[0].author, null);
    assert.equal(f.queries.at(-1).rows[0].body, null);
    assert.equal(Object.hasOwn(f.queries.at(-1).rows[0], "channelName"), false);

    f.set("toastNotificationsPreview", true);
    f.channel(dm, 1, null, { name: "Nom privé" });
    await f.push(f.message(4, dm));
    assert.equal(f.notices[3].title, "Nouveau message privé · Synthetic author");
    assert.equal(Object.hasOwn(f.queries.at(-1).rows[0], "channelName"), false);
});

test("falls back to the existing title for untrusted channel or server metadata", async t => {
    const f = fixture(t, { notifyFor: room });
    f.set("toastNotificationsEnabled", true);
    f.set("toastNotificationsPreview", true);
    f.set("toastNotificationsContextTitle", true);
    const generic = "Nouveau message dans un serveur · Synthetic author";
    f.server("Serveur de test");
    f.membership();
    for (const [index, extra] of [
        { name: "mcc1-" + "A".repeat(43) }, { name: "privé", redacted: true },
        { name: "privé", deleted: true }, { name: "privé", guild_id: null }, { name: { hidden: "privé" } }
    ].entries()) {
        f.channel(room, 0, guild, extra);
        await f.push(f.message(index + 1, room, guild));
        assert.equal(f.notices.at(-1).title, generic);
    }
    f.channel(room, 0, guild, { name: "discussion" });
    f.membership({ user_id: other });
    await f.push(f.message(6, room, guild));
    assert.equal(f.notices.at(-1).title, generic + " · #discussion");
    f.membership();
    f.server("Ne pas afficher", { id: other });
    await f.push(f.message(7, room, guild));
    assert.equal(f.notices.at(-1).title, generic + " · #discussion");
    f.server("https://example.invalid/private");
    await f.push(f.message(8, room, guild));
    assert.equal(f.notices.at(-1).title, generic + " · #discussion");

    f.channel(room, 0, guild, { name: "privé", guild_id: other });
    await f.push(f.message(9, room, guild));
    assert.equal(f.notices.length, 8, "a mismatched source keeps the existing eligibility filter");
});

test("keeps the existing banner if the host cannot read the optional location", async t => {
    const f = fixture(t, { notifyFor: room });
    f.set("toastNotificationsEnabled", true);
    f.set("toastNotificationsPreview", true);
    f.set("toastNotificationsContextTitle", true);
    f.channel(room, 0, guild, { name: "discussion" });
    f.membership();
    f.omitGuildCache();

    await f.push(f.message(1, room, guild));
    assert.deepEqual(f.notices, [{
        title: "Nouveau message dans un serveur · Synthetic author",
        body: "Synthetic body", durationMs: 5000, closed: false
    }]);
    assert.equal(f.queries.length, 1, "the only successful cache query uses the original eligibility checks");
    assert.equal(Object.hasOwn(f.queries[0].rows[0], "channelName"), false);
});

test("a deferred title cannot publish after the local preview or foreground account changes", async t => {
    for (const revoke of [
        f => f.set("toastNotificationsPreview", false),
        f => f.set("toastNotificationsContextTitle", false),
        f => f.switchTo(other)
    ]) {
        const f = fixture(t, { notifyFor: room });
        f.set("toastNotificationsEnabled", true);
        f.set("toastNotificationsPreview", true);
        f.set("toastNotificationsContextTitle", true);
        f.channel(room, 0, guild, { name: "discussion" });
        f.server("Serveur de test");
        f.membership();
        const gate = Promise.withResolvers();
        f.hold(gate.promise);
        f.receive(f.message(1, room, guild));
        revoke(f);
        gate.resolve();
        await f.flush();
        assert.deepEqual(f.notices, []);
    }
});

test("uses verified friendships or selected guild channels, filters ignored authors and the active channel", async t => {
    const f = fixture(t);
    f.set("toastNotificationsEnabled", true);
    f.channel(room, 0, guild);
    const event = f.message(1, room, guild);
    await f.push(event);
    assert.equal(f.notices.length, 0);

    f.befriend(peer);
    await f.push(event);
    assert.equal(f.notices.length, 1);
    await f.push(event);
    assert.equal(f.notices.length, 1);

    f.set("toastNotificationsFriends", false);
    f.set("toastNotificationsChannels", room);
    await f.push(f.message(2, room, guild));
    assert.equal(f.notices.length, 2);

    f.where.channelId = room;
    await f.push(f.message(3, room, guild));
    assert.equal(f.notices.length, 2);

    delete f.where.channelId;
    f.set("toastNotificationsIgnoreUsers", peer);
    await f.push(f.message(4, room, guild));
    assert.equal(f.notices.length, 2);
});

test("follows guild, category and channel levels and verifies direct mentions in the cached message", async t => {
    const f = fixture(t, { friendServerNotifications: false });
    f.set("toastNotificationsEnabled", true);
    f.channel(room, 0, guild, { parent_id: group });
    f.notifications(0);
    await f.push(f.message(1, room, guild));
    assert.equal(f.notices.length, 1);
    f.notifications(2);
    await f.push(f.message(2, room, guild, { mentions: [{ id: me }] }));
    assert.equal(f.notices.length, 1);
    f.notifications(0, { channel_overrides: [
        { channel_id: group, message_notifications: 1 }, { channel_id: room, message_notifications: 3 }
    ] });
    await f.push({ ...f.message(3, room, guild, { content: "<@" + me + ">" }), mentions: [{ id: me }] });
    await f.push(f.message(4, room, guild, { mentions: [{ id: other }] }));
    assert.equal(f.notices.length, 1);
    await f.push(f.message(5, room, guild, { mentions: [{ id: me }] }));
    assert.equal(f.notices.length, 2);
    f.notifications(2, { channel_overrides: { [group]: { message_notifications: 2 }, [room]: { message_notifications: 0 } } });
    await f.push(f.message(6, room, guild));
    assert.equal(f.notices.length, 3);
    assert.ok(f.queries.every(({ rows }) => rows.every(row => row.body == null && row.author == null)));
});

test("mutes at any level block notices until expiry, with Classic channel and friend exceptions", async t => {
    const f = fixture(t);
    f.set("toastNotificationsEnabled", true);
    f.channel(room, 0, guild, { parent_id: group });
    for (const policy of [
        { muted: true },
        { channel_overrides: [{ channel_id: group, muted: true, mute_config: { end_time: "invalid" } }] },
        { channel_overrides: [{ channel_id: room, muted: true, mute_config: { end_time: "2099-01-01T00:00:00Z" } }] }
    ]) {
        f.notifications(0, policy);
        await f.push(f.message(1, room, guild));
        assert.equal(f.notices.length, 0);
    }
    f.notifications(0, { muted: true, mute_config: { end_time: "2001-01-01T00:00:00Z" } });
    await f.push(f.message(1, room, guild));
    assert.equal(f.notices.length, 1);
    f.notifications(2, { muted: true });
    f.befriend(peer);
    await f.push(f.message(2, room, guild));
    f.set("toastNotificationsFriends", false);
    f.set("toastNotificationsChannels", room);
    await f.push(f.message(3, room, guild));
    assert.equal(f.notices.length, 3);
});

test("rejects foreign, missing, ambiguous or stale notification rules before reading a preview", async t => {
    const f = fixture(t, { friendServerNotifications: false });
    f.set("toastNotificationsEnabled", true);
    f.set("toastNotificationsPreview", true);
    f.channel(room, 0, guild);
    const event = f.message(1, room, guild);
    await f.push(event);
    for (const policy of [
        { guild_id: other }, { user_id: other }, { message_notifications: "0" },
        { channel_overrides: { [room]: { channel_id: other, muted: true } } },
        { channel_overrides: [{ channel_id: room, guild_id: other, message_notifications: 0 }] },
        { channel_overrides: [{ channel_id: room }, { channel_id: room }] }
    ]) {
        f.notifications(0, policy);
        await f.push(event);
    }
    f.notifications(0);
    f.owner(other);
    await f.push(event);
    f.owner(me);
    const gate = Promise.withResolvers();
    f.holdResult(gate.promise);
    f.receive(event);
    await f.flush();
    f.switchTo(other);
    gate.resolve();
    await f.flush();
    assert.equal(f.notices.length, 0);
    assert.ok(f.queries.every(({ rows }) => rows.every(row => !Object.hasOwn(row, "body"))));
});

test("reads only exact eligible cache rows, with optional text that masks secrets, links and spoilers", async t => {
    const f = fixture(t);
    f.set("toastNotificationsEnabled", true);
    f.set("toastNotificationsPreview", true);
    f.channel(dm, 1);
    await f.push(f.message(1, dm, null, { content: "Public ||spoiler|| https://example.invalid/path" }));
    assert.equal(f.notices[0].body, "Public [spoiler masqué] [lien]");
    await f.push(f.message(2, dm, null, { content: "mcc1-" + "A".repeat(43) }));
    assert.equal(f.notices[1].body, "[valeur masquée]");
    await f.push(f.message(3, dm, null, { author: { id: other } }));
    await f.push(f.message(4, dm, null, { flags: 1 << 12 }));
    f.channel(dm, 1, null, { is_message_request: true });
    await f.push(f.message(5, dm));
    f.channel(dm, 1, null, { muted: true });
    await f.push(f.message(6, dm));
    f.owner(other);
    f.channel(dm, 1);
    await f.push(f.message(7, dm));
    assert.equal(f.notices.length, 2);
});

test("respects quiet-hour filtering, the maximum, and invalidation during a cache read", async t => {
    let quiet = true;
    const f = fixture(t, { maxNotifications: 1 }, () => !quiet);
    f.set("toastNotificationsEnabled", true);
    f.channel(dm, 1);
    await f.push(f.message(1, dm));
    assert.equal(f.notices.length, 0);

    quiet = false;
    await f.push(f.message(2, dm));
    await f.push(f.message(3, dm));
    assert.equal(f.notices[0].closed, true);
    assert.equal(f.notices[1].closed, false);

    let release;
    f.hold(new Promise(resolve => { release = resolve; }));
    f.receive(f.message(4, dm));
    f.switchTo(other);
    release();
    await f.flush();
    assert.equal(f.notices[1].closed, true);
    assert.equal(f.notices.length, 2);
    f.unload();
    f.example();
    assert.equal(f.notices.length, 2);
});

test("opens only the channel or conversation proven for the banner whose native Open button was pressed", async t => {
    const f = fixture(t, { notifyFor: room }, undefined, {});
    f.set("toastNotificationsEnabled", true);
    f.set("toastNotificationsPreview", true);
    f.example();
    assert.equal(f.notices[0].onPress, undefined);
    assert.deepEqual(f.opened, []);

    const destinations = [[room, 0, guild], [dm, 1, null], [group, 3, null]];
    for (const [index, [channelId, type, guildId]] of destinations.entries()) {
        f.channel(channelId, type, guildId);
        const event = f.message(index + 1, channelId, guildId);
        await f.push(event);
        const banner = f.notices.at(-1);
        assert.equal(typeof banner.onPress, "function");
        assert.equal(f.opened.length, index);
        const before = f.queries.length;

        banner.onPress();
        banner.onPress();
        await f.flush();
        assert.equal(f.opened.at(-1), "discord://-/channels/" + (guildId ?? "@me") + "/" + channelId);
        assert.equal(f.opened.length, index + 1);
        assert.equal(f.queries.length, before + 1);
        const fresh = f.queries.at(-1);
        assert.deepEqual(fresh.args, [me, logCacheKey(guildId ?? "0", channelId), channelId, guildId ?? "",
            logCacheKey(channelId, event.id), event.id, peer, ""]);
        assert.deepEqual(fresh.rows.map(row => ({ ...row })), [{ type, author: null, body: null }]);
        assert.equal(banner.closed, true);
        banner.onPress();
        await f.flush();
        assert.equal(f.opened.length, index + 1);
        assert.equal(f.queries.length, before + 1);
    }
});

test("rejects opening when the matching message, author, or channel is no longer visible in the cache", async t => {
    const changes = [
        (f, event) => f.removeMessage(event),
        f => f.message(1, room, guild, { author: { id: other } }),
        f => f.channel(room, 0, guild, { hidden: true }),
        f => f.channel(room, 0, guild, { unavailable: true }),
        f => f.channel(room, 0, guild, { guild_id: other }),
        f => f.owner(other)
    ];
    for (const change of changes) {
        const f = fixture(t, { notifyFor: room }, undefined, {});
        f.set("toastNotificationsEnabled", true);
        f.channel(room, 0, guild);
        const event = f.message(1, room, guild);
        await f.push(event);
        const banner = f.notices[0];
        change(f, event);
        banner.onPress();
        await f.flush();
        assert.deepEqual(f.queries.at(-1).rows, []);
        assert.deepEqual(f.opened, []);
        assert.equal(banner.closed, true);
    }
});

test("invalidates clicks while a successful lookup is pending after a user action, privacy change or deadline", async t => {
    const changes = [
        f => f.switchTo(other),
        f => { f.where.channelId = group; },
        f => f.set("toastNotificationsPreview", true),
        f => f.set("toastNotificationsEnabled", false),
        (f, hide) => hide(),
        f => f.deadlines[0](),
        f => f.unload()
    ];
    for (const change of changes) {
        let visible = true;
        const f = fixture(t, {}, undefined, { allowed: () => visible });
        f.set("toastNotificationsEnabled", true);
        f.channel(dm, 1);
        await f.push(f.message(1, dm));
        const banner = f.notices[0];
        const gate = Promise.withResolvers();
        f.holdResult(gate.promise);
        banner.onPress();
        await f.flush();
        assert.equal(f.queries.at(-1).rows[0].type, 1, "the permission race occurs after a successful cache read");
        change(f, () => { visible = false; });
        gate.resolve();
        await f.flush();
        banner.onPress();
        await f.flush();
        assert.deepEqual(f.opened, []);
        assert.equal(f.queries.length, 2);
    }
});

test("ignores expired, evicted, and privacy-blocked banner callbacks without reading the cache again", async t => {
    let visible = true;
    const f = fixture(t, { maxNotifications: 1 }, undefined, { allowed: () => visible });
    f.set("toastNotificationsEnabled", true);
    f.channel(dm, 1);
    await f.push(f.message(1, dm));
    await f.push(f.message(2, dm));
    assert.equal(f.notices[0].closed, true);
    f.notices[0].onPress();
    f.deadlines[1]();
    await f.flush();
    f.notices[1].onPress();
    assert.equal(f.queries.length, 2);

    await f.push(f.message(3, dm));
    visible = false;
    f.notices[2].onPress();
    await f.flush();
    assert.deepEqual(f.opened, []);
    assert.equal(f.queries.length, 3);
    assert.equal(f.notices[2].closed, true);
});
