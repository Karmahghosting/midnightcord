/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerPingNotifications } from "../ping-notifications.mts";
import { registerPrivateNotifications } from "../private-notifications.mts";
import { registerSmartPingFilters } from "../smart-ping-filters.mts";
import { isPortableSmartPingKeywords } from "../smart-ping-rules.mjs";

const account = "100000000000000001";
const author = "100000000000000002";
const other = "100000000000000003";
const guildId = "200000000000000001";
const role = "200000000000000002";
const otherRole = "200000000000000003";
const staleRole = "200000000000000004";
const channelId = "300000000000000001";
const privateId = "300000000000000002";
const activeChannel = "300000000000000003";
const first = "400000000000000001";
const next = n => String(BigInt(first) + BigInt(n));
const guildScope = { accountId: account, guildId, channelId };
const privateScope = { accountId: account, guildId: null, channelId: privateId };
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");
const everyone = { id: guildId, permissions: String(1n << 10n) };
const mentioned = { mentions: [{ id: account }] };

function fixture(t, { defaults = { enabled: true }, hold, ping = false } = {}) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec(["meta", "channels", "messages", "guilds", "members"].map(name => `CREATE TABLE ${name}(k TEXT PRIMARY KEY, v BLOB)`).join(";"));
    const queries = [];
    const notices = [];
    const quiet = [];
    const callbacks = { account: [], unload: [] };
    const rules = {};
    const schema = {};
    let place = { currentUserId: account, channelId: activeChannel, guildId };
    let receive;

    function put(table, k, row) { database.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(k, JSON.stringify(row)); }
    function identity(id) { put("meta", "me", { id }); }
    function server(fields = {}) {
        put("guilds", guildId.padStart(20, "0"), {
            properties: { id: guildId, owner_id: other },
            roles: [everyone, { id: role, permissions: "0" }, { id: otherRole, permissions: "0" }], ...fields
        });
    }
    function member(fields = {}) {
        put("members", key(guildId, account), { user_id: account, guild_id: guildId, roles: [role], ...fields });
    }
    function channel(fields = {}, scope = guildScope) {
        put("channels", key(scope.guildId ?? "0", scope.channelId), {
            id: scope.channelId, type: scope.guildId ? 0 : 1, ...(scope.guildId && { guild_id: scope.guildId }), permission_overwrites: [], ...fields
        });
    }
    function message(fields = {}, scope = guildScope, id = first) {
        const event = { id, channel_id: scope.channelId, ...(scope.guildId && { guild_id: scope.guildId }), type: 0, author: { id: author } };
        put("messages", key(scope.channelId, id), { ...event, ...fields });
        return event;
    }

    identity(account);
    server();
    member();
    channel();
    channel({}, privateScope);

    const host = {
        settings: { define(spec) {
            Object.assign(schema, spec);
            for (const [field, { default: value }] of Object.entries(spec)) rules[field] = value;
            return rules;
        } },
        stores: { async sql(query, ...values) {
            if (query.includes("matched_message AS")) {
                const request = { values };
                queries.push(request);
                if (hold) await hold();
                request.result = database.prepare(query).all(Object.fromEntries(values.map((value, i) => [`?${i + 1}`, value])));
                return request.result;
            }
            return database.prepare(query).all(...values);
        } },
        gateway: { messageCreate: "messageCreate" },
        on(_signal, fn) { receive = fn; },
        ui: {
            currentPlace: () => ({ ...place }),
            notify(options) { notices.push(options); return () => {}; }
        },
        onAccountSwitch(fn) { callbacks.account.push(fn); },
        onUnload(fn) { callbacks.unload.push(fn); }
    };
    const smart = registerSmartPingFilters(host, defaults);
    if (ping) registerPingNotifications(host, { enabled: true, ignoreMuted: false }, {}, (...args) => { quiet.push(args); return true; }, smart?.suppressAlert);
    return {
        smart, rules, queries, notices, quiet, message, identity, server, member, channel,
        async push(event) { receive(event); await setImmediate(); },
        switchTo(id) { place.currentUserId = id; for (const fn of callbacks.account) fn(id); },
        unload() { for (const fn of callbacks.unload) fn(); },
        set(name, value) { rules[name] = value; schema[name].onChange(); },
        suppress(scope = guildScope, id = first, sender = author) { return smart.suppressAlert(scope, id, sender); }
    };
}

test("native DM silence follows selected pings without filtering unrelated users, accounts or messages", t => {
    const f = fixture(t, { defaults: { enabled: true, blockedKeywords: "urgent", blockEveryone: true } });
    let decision, kind = 1;
    registerPrivateNotifications({
        gateway: { messageCreate: "messages" },
        hook(key, callback) { decision = callback.suppressNotification; },
        stores: { privateMessageState: () => ({ accountId: account, kind, hasUnread: null }) }
    }, f.smart.native);
    const base = { id: first, channel_id: privateId, author: { id: author }, type: 0, content: "URGENT" };
    const ping = { ...base, mentions: [{ id: account }] };
    assert.equal(decision(base), false);
    assert.equal(decision(ping), true);
    assert.equal(decision({ ...ping, guild_id: guildId }), false);
    assert.equal(decision({ ...ping, content: "||urgent||" }), false);
    assert.equal(decision({ ...ping, content: "x".repeat(4200) + "urgent" }), false);
    assert.equal(decision({ ...ping, mentions: [{ id: other }] }), false);
    assert.equal(decision({ ...ping, flags: 1 << 6 }), false);
    const everyone = { ...base, mention_everyone: true, content: "" };
    assert.equal(decision(everyone), false);
    kind = 3;
    assert.equal(decision(everyone), true);
    f.set("smartPingFiltersBlockEveryone", false);
    assert.equal(decision(everyone), false);
    f.set("smartPingFiltersBlockedUsers", author);
    assert.equal(decision({ ...ping, content: "bonjour" }), true);
    f.switchTo(other);
    assert.equal(decision(ping), false);
    f.switchTo(account);
    f.unload();
    assert.equal(decision(ping), false);
    assert.deepEqual(f.queries, []);
});

test("uses bounded literal Classic keywords and keeps the alert for messages that did not actually mention the account", async t => {
    const f = fixture(t, { defaults: { enabled: true, blockedKeywords: " A+B, ÉTÉ, urgent " } });
    for (const [index, [content, mentions, count]] of [
        ["AAAB et rien", mentioned, false], ["Un A+B", mentioned, true], ["l’été", mentioned, true],
        ["urgent", { mentions: [{ id: other }] }, false], ["||urgent||", mentioned, false],
        ["x".repeat(4_097) + " urgent", mentioned, false]
    ].entries()) {
        f.message({ content, ...mentions }, guildScope, next(index));
        assert.equal(await f.suppress(guildScope, next(index)), count);
    }
    assert.ok(isPortableSmartPingKeywords(""));
    assert.ok(isPortableSmartPingKeywords("ÉTÉ, a+b, x[y]"));
    assert.ok(!isPortableSmartPingKeywords("urgent\u202e"));
    assert.ok(!isPortableSmartPingKeywords("x".repeat(81)));
    assert.ok(!isPortableSmartPingKeywords("a,".repeat(40)));
});

test("recognizes role pings only through current guild membership and blocks genuine general mentions", async t => {
    const f = fixture(t, { defaults: { enabled: true, blockedUsers: author, blockEveryone: true } });
    for (const [index, [mention, expected]] of [
        [{ mention_roles: [role] }, true], [{ mention_roles: [otherRole] }, false], [{ mention_roles: [guildId] }, false],
        [{ mention_everyone: true }, true], [{ mention_everyone: "true" }, false], [{ content: "@here" }, false]
    ].entries()) {
        f.message(mention, guildScope, next(index));
        assert.equal(await f.suppress(guildScope, next(index)), expected);
    }
    f.message({ mention_roles: [staleRole] });
    f.member({ roles: [role, staleRole] });
    assert.equal(await f.suppress(), false);
    f.message({ mention_everyone: true }, guildScope, next(7));
    f.member({ pending: true });
    assert.equal(await f.suppress(guildScope, next(7)), false);
    assert.ok(f.queries.every(request => request.values.at(-1) === ""));
    assert.ok(f.queries.flatMap(request => request.result).every(row => row.content === null));
});

test("filters authors only for a verified private ping and leaves ordinary private messages alone", async t => {
    const f = fixture(t, { defaults: { enabled: true, blockedUsers: author, blockEveryone: true } });
    f.message({ content: "first" }, privateScope);
    assert.equal(await f.suppress(privateScope), false);
    f.message(mentioned, privateScope);
    assert.equal(await f.suppress(privateScope), true);
    assert.equal(await f.suppress(privateScope, first, other), false);
    f.message({ mention_everyone: true }, privateScope);
    assert.equal(await f.suppress(privateScope), false);
    f.channel({ type: 3 }, privateScope);
    assert.equal(await f.suppress(privateScope), true);
    f.channel({ type: 3, is_message_request: true }, privateScope);
    assert.equal(await f.suppress(privateScope), false);
});

test("does not filter from the wrong cache, hidden messages, or a channel the member cannot see", async t => {
    const f = fixture(t, { defaults: { enabled: true, blockEveryone: true } });
    const general = { mention_everyone: true };
    for (const hidden of [{ flags: 1 << 6 }, { flags: 1 << 7 }, { flags: 1 << 12 }, { flags: 1 << 14 },
        { deleted: true }, { redacted: true }, { author: { id: other } }, { guild_id: other }]) {
        f.message({ ...general, ...hidden });
        assert.equal(await f.suppress(), false);
    }
    f.message(general);
    f.identity(other);
    assert.equal(await f.suppress(), false);
    f.identity(account);
    f.channel({ permission_overwrites: [{ id: account, type: 1, allow: "0", deny: String(1n << 10n) }] });
    assert.equal(await f.suppress(), false);
    f.channel({ flags: 1 << 17 });
    assert.equal(await f.suppress(), false);
    f.channel();
    assert.equal(await f.suppress(), true);
});

test("coalesces concurrent exact queries and discards stale settings and foreground-account results", async t => {
    const pending = Promise.withResolvers();
    const f = fixture(t, { defaults: { enabled: true, blockedKeywords: "urgent" }, hold: () => pending.promise });
    f.message({ ...mentioned, content: "urgent" });
    const one = f.suppress();
    const two = f.suppress();
    assert.equal(one, two);
    assert.equal(f.queries.length, 1);
    f.set("smartPingFiltersBlockedKeywords", "elsewhere");
    const changed = f.suppress();
    f.switchTo(other);
    f.switchTo(account);
    pending.resolve();
    assert.deepEqual(await Promise.all([one, two, changed]), [false, false, false]);
    f.set("smartPingFiltersBlockedKeywords", "urgent");
    assert.equal(await f.suppress(), true);
    f.unload();
    assert.equal(f.suppress(), false);
    assert.equal(f.queries.length, 3);
});

test("filters actual local alerts before quiet hours and never publishes a stale alert after the filter awaits", async t => {
    const gate = Promise.withResolvers();
    let hold = false;
    const f = fixture(t, { defaults: { enabled: true, blockedKeywords: "urgent" }, ping: true, hold: () => hold && gate.promise });
    await f.push(f.message({ ...mentioned, content: "urgent" }));
    assert.deepEqual(f.quiet, []);
    assert.deepEqual(f.notices, []);
    await f.push(f.message({ ...mentioned, content: "bonjour" }, guildScope, next(1)));
    assert.equal(f.notices.length, 1);
    assert.equal(f.quiet.length, 1);
    hold = true;
    await f.push(f.message({ ...mentioned, content: "bonjour" }, guildScope, next(2)));
    f.switchTo(other);
    f.switchTo(account);
    gate.resolve();
    await setImmediate();
    assert.equal(f.notices.length, 1);
    assert.equal(f.quiet.length, 1);
});
