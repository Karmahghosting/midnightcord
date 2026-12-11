/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerViewRawVariant } from "../view-raw-variant.mts";

const me = "123456789012345677";
const user = "123456789012345678";
const guild = "223456789012345678";
const channel = "323456789012345678";
const other = "423456789012345678";
const zero = "0".repeat(20);
const fixed = id => id.padStart(20, "0");
const redact = "fixture-info-excluded";

function fixture(t, { enabled = true, nativePage = true, onRead } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const tables = ["meta", "guilds", "channels", "users"];
    for (const table of tables) db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID");
    const statements = Object.fromEntries(tables.map(table => [table, db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)")]));
    function put(table, key, value) { statements[table].run(key, Buffer.from(JSON.stringify(value))); }
    const place = { currentUserId: me, guildId: guild, channelId: channel };
    const queries = [], toasts = [], copies = [], pages = [], removed = [];
    const actions = new Map();
    const settings = { viewRawVariantEnabled: false };
    let change, accountSwitch, unload;
    const module = registerViewRawVariant({
        settings: { define(schema) {
            settings.viewRawVariantEnabled = schema.viewRawVariantEnabled.default;
            change = schema.viewRawVariantEnabled.onChange;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            assert.doesNotMatch(query, /email|password|token|theme|overwrites|recipients|content'/);
            queries.push({ args, query });
            await onRead?.();
            return db.prepare(query).all(Object.fromEntries(args.map((param, index) => ["?" + (index + 1), param])));
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMenuAction(action) {
                actions.set(action.target, action);
                return () => { removed.push(action.target); };
            },
            ...(nativePage && { openRevocablePage(page) {
                const state = { ...page, revoked: false };
                pages.push(state);
                return { revoke() { state.revoked = true; } };
            } }),
            copy(text) { copies.push(text); },
            toast(text) { toasts.push(text); }
        },
        onAccountSwitch(listener) { accountSwitch = listener; },
        onUnload(listener) { unload = listener; }
    }, { enabled });

    put("meta", "me", { id: me, email: redact });
    put("guilds", fixed(guild), { properties: {
        name: "Communauté", owner_id: user, verification_level: 2, explicit_content_filter: 1, hidden_field: redact
    }, member_count: 21, joined_at_ms: 14701327456, vanity_url: redact });
    put("channels", fixed(guild) + ":" + fixed(channel), { id: channel, guild_id: guild, type: 0, name: "général",
        nsfw: false, flags: 16, position: 2, rate_limit_per_user: 30, topic: redact });
    put("users", fixed(user), { id: user, username: "Açai", global_name: "🍧 Açai", discriminator: "0", avatar: "f".repeat(32),
        public_flags: 4, bot: false, system: false, email: redact, phone: redact });
    put("users", fixed(other), { id: other, username: "unrelated", bot: true });

    function context(kind, overrides = {}) {
        const ids = { user: { id: user, userId: user }, channel: { id: channel, channelId: channel }, guild: { id: guild, guildId: guild } };
        return { target: kind, currentUserId: me, ...ids[kind], ...overrides };
    }
    function toggle(value) { settings.viewRawVariantEnabled = value; change(); }

    return {
        module, actions, place, context, put, queries, copies, pages, toasts, removed, toggle, accountSwitch, unload,
        start(kind, value = context(kind)) { actions.get(kind).onPress(value); },
        async open(kind, value = context(kind)) {
            actions.get(kind).onPress(value);
            await setImmediate();
            return pages.at(-1);
        },
        async copy(page = pages.at(-1)) {
            page.sections[1].buttons[0].onPress();
            await setImmediate();
        },
        json(page = pages.at(-1)) { return JSON.parse(page.sections[0].text); }
    };
}

test("opens only explicitly selected metadata from the SDK cache tables and copies JSON on demand", async t => {
    const f = fixture(t);
    assert.equal(f.module.title, "ViewRawVariant");
    assert.deepEqual([...f.actions.keys()], ["user", "channel", "guild"]);
    assert.equal(f.actions.get("user").visible(f.context("user")), true);
    assert.deepEqual(f.queries, []);
    const userPage = await f.open("user");
    assert.deepEqual(f.json(), {
        id: user, username: "Açai", global_name: "🍧 Açai", discriminator: "0", bot: false, system: false, avatar: "f".repeat(32), public_flags: 4
    });
    assert.deepEqual(f.copies, []);
    await f.copy();
    assert.deepEqual(f.copies, [userPage.sections[0].text]);
    assert.doesNotMatch(f.copies[0], /fixture-info-excluded|unrelated/);
    await f.open("channel");
    assert.equal(userPage.revoked, true);
    assert.deepEqual(f.json(), { id: channel, guild_id: guild, type: 0, name: "général", flags: 16, position: 2, nsfw: false, rate_limit_per_user: 30 });
    await f.open("guild");
    assert.deepEqual(f.json(), { id: guild, name: "Communauté", owner_id: user, member_count: 21, verification_level: 2, explicit_content_filter: 1 });
    assert.equal(f.queries.length, 4);
    assert.ok(f.pages.every(page => !page.sections[0].text.includes(redact)));
});

test("supports a visible private channel and excludes recipients, hidden and mismatched channels", async t => {
    const f = fixture(t);
    const dm = { ...f.context("channel"), currentUserId: me };
    f.place.guildId = null;
    f.put("channels", zero + ":" + fixed(channel), { id: channel, type: 3, guild_id: null, flags: 0, recipients: [user, other] });
    await f.open("channel", dm);
    assert.deepEqual(f.json(), { id: channel, guild_id: null, type: 3, flags: 0 });
    assert.equal(f.actions.get("guild").visible(f.context("guild")), false);
    assert.equal(f.actions.get("channel").visible(f.context("channel", { id: other, channelId: other })), false);

    f.place.guildId = guild;
    f.put("channels", fixed(guild) + ":" + fixed(channel), { id: channel, type: 0, flags: 1 << 17, guild_id: guild });
    await f.open("channel");
    assert.equal(f.pages.length, 1);
    assert.equal(f.pages[0].revoked, true);
    f.put("channels", fixed(guild) + ":" + fixed(channel), { id: channel, type: 0, guild_id: other });
    await f.open("channel");
    assert.equal(f.pages.length, 1);
    const queries = f.queries.length;
    await f.open("channel", f.context("channel", { id: other, channelId: other }));
    assert.equal(f.queries.length, queries);
});

test("requires matching active account and cache owner, revokes stale results on change or unload", async t => {
    let finish;
    const readPending = new Promise(resolve => { finish = resolve; });
    const f = fixture(t, { onRead: () => readPending });
    f.start("guild");
    f.place.currentUserId = other;
    f.accountSwitch(other);
    finish();
    await setImmediate();
    assert.equal(f.pages.length, 0);
    assert.equal(f.actions.get("guild").visible(f.context("guild")), false);
    f.place.currentUserId = me;
    f.accountSwitch(me);
    f.put("meta", "me", { id: other });
    await f.open("user");
    assert.equal(f.pages.length, 0);
    f.put("meta", "me", { id: me });
    const view = await f.open("user");
    f.unload();
    await f.copy(view);
    assert.equal(view.revoked, true);
    assert.equal(f.copies.length, 0);
    assert.deepEqual(f.removed, ["user", "channel", "guild"]);
});

test("data changes after opening prevent a stale copy, and labels matching secret formats are omitted", async t => {
    const f = fixture(t);
    f.put("users", fixed(user), { id: user, username: "password=not-for-public-use-92837", global_name: "safe" });
    const view = await f.open("user");
    assert.deepEqual(f.json(), { id: user, global_name: "safe" });
    f.put("users", fixed(user), { id: user, global_name: "updated" });
    await f.copy();
    assert.equal(view.revoked, true);
    assert.deepEqual(f.copies, []);

    const restored = await f.open("user");
    f.toggle(false);
    assert.equal(restored.revoked, true);
    assert.equal(f.actions.get("user").visible(f.context("user")), false);
    await f.copy(restored);
    assert.deepEqual(f.copies, []);
});

test("does not register or read with unsupported native page capability or while opt-in is off", async t => {
    const missing = fixture(t, { nativePage: false });
    assert.equal(missing.module, undefined);
    assert.equal(missing.actions.size, 0);
    const disabled = fixture(t, { enabled: false });
    assert.equal(disabled.actions.get("channel").visible(disabled.context("channel")), false);
    await disabled.open("channel");
    assert.deepEqual(disabled.queries, []);
});
