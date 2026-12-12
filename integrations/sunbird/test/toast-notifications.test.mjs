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

function fixture(t, defaults = {}, allowAlert) {
    const db = new DatabaseSync(":memory:");
    for (const table of ["meta", "channels", "messages", "relationships"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v TEXT)");
    }
    t.after(() => db.close());
    const setRow = (table, key, data) => db.prepare("INSERT OR REPLACE INTO " + table + " (k, v) VALUES (?, ?)").run(key, JSON.stringify(data));
    setRow("meta", "me", { id: me });
    const where = { currentUserId: me };
    const settings = {};
    const queries = [];
    const notices = [];
    const signal = {};
    let readGate, onChange, onUnload, receive, schema;
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const module = registerToastNotifications({
        gateway: { messageCreate: signal },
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
                return rows;
            }
        },
        sleep(ms) { return ms < 1000 ? Promise.resolve() : new Promise(() => {}); },
        onAccountSwitch(listener) { onChange = listener; },
        onUnload(listener) { onUnload = listener; }
    }, defaults, allowAlert);
    const set = (key, value) => { settings[key] = value; schema[key].onChange(); };
    return {
        module, settings, notices, queries, where, flush, set, receive,
        switchTo(id) { onChange(id); where.currentUserId = id; },
        unload() { onUnload(); },
        hold(promise) { readGate = promise; },
        example() { schema.toastNotificationsExample.onPress(); },
        owner(id) { setRow("meta", "me", { id }); },
        channel(id, type, guildId = null, extra = {}) {
            setRow("channels", logCacheKey(guildId ?? "0", id), { id, type, guild_id: guildId, ...extra });
        },
        message(n, channel, guildId = null, extra = {}) {
            const id = String(first + BigInt(n));
            const event = { id, channel_id: channel, guild_id: guildId, author: { id: peer, username: "Synthetic author" }, type: 0 };
            setRow("messages", logCacheKey(channel, id), { ...event, content: "Synthetic body", ...extra });
            return event;
        },
        befriend(id) { setRow("relationships", id, { id, type: 1 }); },
        async push(event) { receive(event); await flush(); }
    };
}

test("registers native settings, restores supported Classic options, and requires local activation", async t => {
    const { ToastNotifications } = preferencesModule.readSunbirdPreferencesFromObject({
        plugins: { ToastNotifications: { enabled: true, timeout: 7, maxNotifications: 2, notifyFor: room, groupMessages: false } }
    }, { preserveMissing: true });
    const f = fixture(t, ToastNotifications);
    assert.ok(f.module);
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
