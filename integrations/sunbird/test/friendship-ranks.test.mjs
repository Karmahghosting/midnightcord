/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerFriendshipRanks } from "../friendship-ranks.mts";

const account = "123456789012345678";
const friend = "223456789012345678";
const other = "323456789012345678";
const channel = "423456789012345678";
const guild = "523456789012345678";
const now = Date.UTC(2026, 11, 12, 12);
const dayMs = 86_400_000;
const dateAt = days => new Date(now - days * dayMs).toISOString();
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, { enabled = true, readGate, header = false, showFriends = false, members = false, input = false } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE relationships(k TEXT PRIMARY KEY, v BLOB);");
    t.after(() => db.close());
    const set = db.prepare("INSERT OR REPLACE INTO relationships(k,v) VALUES (?,?)");
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const queries = [];
    const profile = {};
    const pages = [];
    const notices = [];
    const settings = {
        friendshipRanksEnabled: enabled,
        ...(header && { friendshipRanksShowFriendsInChat: showFriends })
    };
    const queriesReturned = [], badgeUpdates = [], memberUpdates = [], timers = [];
    const hooks = new Map(), gateway = { relationshipAdd: {}, relationshipUpdate: {}, relationshipRemove: {} };
    let schema, action, switchAccount, unload, removed, headerAction, headerRemoved, memberAction, memberRemoved;
    let clock = now;
    const module = registerFriendshipRanks({
        stores: { async sql(query, ...args) {
            queries.push(args);
            const rows = db.prepare(query).all(...args);
            queriesReturned.push(rows.map(row => ({ ...row })));
            await readGate?.();
            return rows;
        } },
        settings: { define(value) { schema = value; return settings; } },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; },
        ...((header || members) && {
            gateway,
            hook(signal, handler) { hooks.set(signal, handler.after); },
            sleep(delay) {
                const gate = Promise.withResolvers();
                timers.push({ delay, ...gate });
                return gate.promise;
            }
        }),
        ui: {
            addProfileSection(spec) { profile.section = spec; return () => { delete profile.section; }; },
            addProfileTab(spec) { profile.tab = spec; return () => { delete profile.tab; }; },
            supportsRevocablePageOnClose: true,
            supportsRevocablePageInput: input,
            ...(members && {
                addMemberDecoration(options) {
                    memberAction = options;
                    return Object.assign(() => { memberRemoved = true; }, { update(userId) {
                        memberUpdates.push({ userId, result: userId ? memberAction.render({ userId }) : undefined });
                    } });
                }
            }),
            ...(header && {
                addMessageHeaderDecoration(options) {
                    headerAction = options;
                    const remove = () => { headerRemoved = true; };
                    remove.update = userId => {
                        badgeUpdates.push({ userId, result: userId ? headerAction.render({ userId }) : undefined });
                    };
                    return remove;
                }
            }),
            currentPlace: () => ({ ...place }),
            addMenuAction(options) {
                action = options;
                return () => { removed = true; };
            },
            openRevocablePage(options) {
                const shown = { ...options, revoked: false };
                pages.push(shown);
                return { revoke() { shown.revoked = true; shown.onClose(); } };
            },
            toast: text => notices.push(text)
        }
    }, { enabled, showFriendsInChat: showFriends }, () => clock);
    const select = (patch = {}) => ({ target: "user", id: friend, userId: friend, currentUserId: place.currentUserId, ...patch });
    const owner = id => db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('me',?)").run(JSON.stringify({ id }));
    owner(account);
    return {
        module, schema, settings, place, action, select, queries, queriesReturned, pages, notices, owner, unload, badgeUpdates, timers,
        get removed() { return removed; },
        profile,
        get headerRemoved() { return headerRemoved; },
        get memberRemoved() { return memberRemoved; },
        memberUpdates,
        rank(userId = friend) { return memberAction?.render({ userId }); },
        render(userId = friend) { return headerAction?.render({ userId }); },
        showFriends(value) { settings.friendshipRanksShowFriendsInChat = value; schema.friendshipRanksShowFriendsInChat.onChange(); },
        event(name, payload, ok = true) { hooks.get(gateway[name])?.(payload, ok); },
        advance(milliseconds) { clock += milliseconds; },
        move(next) { place.currentUserId = next; switchAccount(next); },
        put(since, options = {}, key = friend) {
            set.run(key, Buffer.from(JSON.stringify({ id: friend, type: 1, since, ...options })));
        },
        async open() {
            const item = select();
            assert.equal(action.visible(item), true);
            action.onPress(item);
            await flush();
        }
    };
}

test("the Windows profile and member decoration loads only requested validated ranks, independently of chat", async t => {
    const f = fixture(t, { members: true, header: true });
    f.put(dateAt(365), { user: { id: friend, username: "not projected" } }, friend.padStart(20, "0"));
    assert.equal(f.render(), null);
    assert.equal(f.rank(account), null);
    assert.equal(f.rank("bad"), null);
    assert.equal(f.rank(), null);
    assert.equal(f.rank(), null);
    assert.equal(f.rank(other), null);
    await flush();
    assert.deepEqual(f.queries, [[account, JSON.stringify([friend, other])]]);
    assert.deepEqual(f.queriesReturned[0], [{ owner: 1, id: null, since: null }, { owner: 0, id: friend, since: dateAt(365) }]);
    assert.equal(f.rank(), "Star");
    assert.equal(f.rank(other), null);
    assert.deepEqual(f.memberUpdates.at(-1), { userId: friend, result: "Star" });
    assert.deepEqual(f.badgeUpdates, []);
    f.event("relationshipRemove", { id: friend });
    assert.equal(f.rank(), null);
    f.advance(30_001);
    f.timers[0].resolve();
    await flush();
    assert.equal(f.rank(), null, "an older row cannot restore a revoked friendship");
    f.put(dateAt(10), {}, friend.padStart(20, "0"));
    f.event("relationshipAdd", { id: friend });
    f.rank();
    await flush();
    assert.equal(f.rank(), "Sprout");
    f.unload();
    assert.equal(f.memberRemoved, true);
    assert.equal(f.rank(), null);
});

test("profile decorations discard delayed dates after account changes, removals or disabling", async t => {
    for (const stop of [f => f.move(other), f => f.event("relationshipRemove", { id: friend }),
        f => { f.settings.friendshipRanksEnabled = false; f.schema.friendshipRanksEnabled.onChange(); }]) {
        const gate = Promise.withResolvers();
        const f = fixture(t, { members: true, readGate: () => gate.promise });
        f.put(dateAt(35));
        f.rank();
        await flush();
        stop(f);
        gate.resolve();
        await flush();
        assert.equal(f.rank(), null);
        assert.ok(!f.memberUpdates.some(item => item.result));
    }
});

test("settings and Backpack list all seven ranks and look up only a current, selected friendship", async t => {
    const f = fixture(t, { input: true, members: true });
    f.put(dateAt(365));
    assert.equal(f.schema.friendshipRanksOpen.onPress, f.module.buttons[0].onPress);
    f.schema.friendshipRanksOpen.onPress();
    const picker = f.pages.at(-1);
    assert.deepEqual(picker.sections.slice(1).map(row => row.title), ["Sprout", "Blooming", "Burning", "Fighter", "Star", "Royal", "Besties"]);
    const input = picker.sections[0];
    input.onSubmit(account);
    input.onSubmit("invalid");
    assert.deepEqual(f.queries, []);
    input.onSubmit(friend);
    input.onSubmit(friend);
    await flush();
    assert.equal(picker.revoked, true);
    assert.deepEqual(f.queries, [[account, friend]]);
    assert.equal(f.pages.at(-1).sections[0].title, "Star");
    f.event("relationshipRemove", { id: friend });
    assert.equal(f.pages.at(-1).revoked, true);
    f.schema.friendshipRanksOpen.onPress();
    const stale = f.pages.at(-1).sections[0];
    f.move(other);
    f.move(account);
    stale.onSubmit(friend);
    assert.equal(f.queries.length, 1);
});

test("shows the verified rank in profile surfaces and invalidates it on removal", async t => {
    const f = fixture(t, { header: true });
    f.put(dateAt(365));
    f.module.refresh();
    assert.equal(await f.profile.section.render({ userId: friend }), "Star");
    assert.equal((await f.profile.tab.render({ userId: friend }))[0].title, "Star");
    assert.deepEqual(await f.profile.tab.render({ userId: account }), []);
    f.event("relationshipRemove", { id: friend });
    assert.deepEqual(await f.profile.tab.render({ userId: friend }), []);
    f.unload();
    assert.deepEqual(f.profile, {});
});

test("all Classic thresholds yield one native rank, including exact threshold days", async t => {
    const f = fixture(t);
    assert.equal(f.module.title, "FriendshipRanks");
    assert.equal(f.schema.friendshipRanksEnabled.default, true);
    for (const [days, rank] of [
        [0, "Sprout"], [29.99, "Sprout"], [30, "Blooming"], [89, "Blooming"],
        [90, "Burning"], [182.99, "Burning"], [183, "Fighter"], [364, "Fighter"],
        [365, "Star"], [730, "Royal"], [1826.99, "Royal"], [1827, "Besties"]
    ]) {
        f.put(dateAt(days));
        await f.open();
        const page = f.pages.at(-1);
        assert.equal(page.title, "Rang d’amitié");
        assert.equal(page.sections[0].title, rank, "At " + days + " days");
        assert.match(page.sections[1].text, /^Amis depuis le /u);
    }
    assert.ok(f.queries.every(args => args[0] === account && args[1] === friend));
});

test("no rank for foreign caches, non-friends, duplicates, unknown dates or identity mismatches", async t => {
    const f = fixture(t);
    for (const [since, options] of [[null, {}], [dateAt(-1), {}], ["2024-02-31T12:00:00Z", {}],
        [dateAt(180), { type: 2 }], [dateAt(180), { type: 3 }], [dateAt(180), { user: { id: other } }],
        [dateAt(180), { deleted: true }], [dateAt(180), { deleted_at: dateAt(1) }], [dateAt(180), { redacted: true }]]) {
        f.put(since, options);
        await f.open();
    }
    f.put(dateAt(180));
    f.owner(other);
    await f.open();
    f.owner(account);
    f.put(dateAt(400), { type: 2 }, "second");
    await f.open();
    assert.deepEqual(f.pages, []);
    assert.equal(f.notices.length, 11);
});

test("suppresses stale and malformed offers before reading any cache", async t => {
    const f = fixture(t, { enabled: false });
    f.put(dateAt(180));
    const valid = f.select();
    assert.equal(f.action.visible(valid), false);
    f.action.onPress(valid);
    f.settings.friendshipRanksEnabled = true;
    f.schema.friendshipRanksEnabled.onChange();
    for (const patch of [{ id: other }, { currentUserId: other }, { userId: other }, { target: "channel" },
        { id: account, userId: account }]) {
        assert.equal(f.action.visible(f.select(patch)), false);
        f.action.onPress(f.select(patch));
    }
    assert.equal(f.action.visible(valid), true);
    f.place.channelId = other;
    f.action.onPress(valid);
    assert.deepEqual(f.queries, []);
});

test("drops obsolete asynchronous results when changing channel or switching accounts", async t => {
    let finish;
    const paused = new Promise(resolve => { finish = resolve; });
    const f = fixture(t, { readGate: () => paused });
    f.put(dateAt(30));
    await f.open();
    f.place.channelId = other;
    finish();
    await flush();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.notices, []);
    await f.open();
    assert.equal(f.pages.length, 1);
    f.move(other);
    assert.equal(f.pages[0].revoked, true);
    f.move(account);
    await f.open();
    assert.equal(f.pages.length, 2);
    f.unload();
    assert.equal(f.pages[1].revoked, true);
    assert.equal(f.removed, true);
});

test("releases the earlier rank page safely and resets when its setting changes", async t => {
    const f = fixture(t);
    f.put(dateAt(30));
    await f.open();
    f.put(dateAt(90));
    await f.open();
    assert.equal(f.pages[0].revoked, true);
    f.pages[0].onClose();
    assert.equal(f.pages[1].revoked, false);
    assert.equal(f.pages[1].sections[0].title, "Burning");
    f.settings.friendshipRanksEnabled = false;
    f.schema.friendshipRanksEnabled.onChange();
    assert.equal(f.pages[1].revoked, true);
});

test("omits the module without revocable native pages", () => {
    assert.equal(registerFriendshipRanks({ settings: { define() { assert.fail(); } }, ui: {} }), undefined);
});

test("draws an opt-in native friend icon only after the account’s exact relationship is confirmed", async t => {
    const f = fixture(t, { header: true });
    assert.equal(f.schema.friendshipRanksShowFriendsInChat.default, false);
    f.put(null, { user: { id: friend, username: "not projected" }, privateText: "fixture-private" });
    assert.equal(f.render(), null);
    await flush();
    assert.equal(f.queries.length, 0);
    f.showFriends(true);
    assert.equal(f.render(account), null);
    assert.equal(f.render("invalid"), null);
    assert.equal(f.render(), null);
    await flush();

    const badge = f.render();
    assert.equal(badge.text, "Ami");
    assert.equal(badge.icons.length, 1);
    assert.match(badge.icons[0].svg, /<svg/);
    assert.deepEqual(f.queries, [[account, JSON.stringify([friend])]]);
    assert.deepEqual(f.queriesReturned[0], [{ owner: 1, id: null }, { owner: 0, id: friend }]);
    assert.ok(f.badgeUpdates.some(update => update.userId === friend && update.result === badge));
    await f.open();
    assert.deepEqual(f.pages, []);
    assert.match(f.notices.at(-1), /Aucun rang/);

    f.showFriends(false);
    assert.equal(f.render(), null);
    assert.equal(f.badgeUpdates.at(-1).userId, undefined);
    f.unload();
    assert.equal(f.headerRemoved, true);
});

test("supports padded relationship keys and rejects duplicate, deleted, forged and foreign cache rows", async t => {
    for (const [options, mode] of [
        [{ type: 2 }, "not friend"], [{ type: "1" }, "malformed"],
        [{ user: { id: other } }, "wrong nested user"], [{ id: other }, "wrong row"],
        [{ deleted: true }, "deleted"], [{ redacted: true }, "redacted"],
        [{}, "duplicate"], [{}, "foreign"], [{}, "padded"]
    ]) {
        const f = fixture(t, { header: true, showFriends: true });
        f.put(null, options, friend.padStart(20, "0"));
        if (mode === "duplicate") f.put(null);
        if (mode === "foreign") f.owner(other);
        assert.equal(f.render(), null);
        await flush();
        assert.equal(Boolean(f.render()), mode === "padded", mode);
    }
});

test("revokes a positive icon on verified relationship changes and refreshes the cache after expiry", async t => {
    const f = fixture(t, { header: true, showFriends: true });
    f.put(null);
    f.render();
    await flush();
    assert.equal(f.render().text, "Ami");
    assert.equal(f.timers[0].delay, 30_000);
    f.event("relationshipRemove", { id: friend }, false);
    assert.equal(f.render().text, "Ami");
    f.event("relationshipRemove", { id: friend, user: { id: other } });
    assert.equal(f.render().text, "Ami");
    f.event("relationshipRemove", { id: friend });
    assert.equal(f.render(), null);
    await flush();
    assert.equal(f.render(), null);
    assert.equal(f.queries.length, 1, "the older cache row cannot restore a revoked badge");

    f.put(null);
    f.event("relationshipAdd", { id: friend });
    await flush();
    assert.equal(f.render().text, "Ami");
    f.put(null, { type: 3 });
    f.advance(30_001);
    f.timers[0].resolve();
    await flush();
    assert.equal(f.badgeUpdates.at(-1).userId, undefined);
    assert.equal(f.render(), null);
    await flush();
    assert.equal(f.render(), null);
});

test("clears native memoization if another author renders before the expiration callback", async t => {
    const f = fixture(t, { header: true, showFriends: true });
    f.put(null);
    f.render();
    await flush();
    assert.equal(f.render().text, "Ami");
    f.advance(30_001);
    f.put(null, { type: 2 });
    assert.equal(f.render(other), null);
    await flush();
    assert.ok(f.badgeUpdates.some(update => update.userId === undefined));
    assert.equal(f.render(), null);
    await flush();
    assert.equal(f.render(), null);
});

test("discards badge reads across accounts or intervening relationship changes", async t => {
    for (const mode of ["account", "relationship", "disabled"]) {
        const gate = Promise.withResolvers();
        const f = fixture(t, { header: true, showFriends: true, readGate: () => gate.promise });
        f.put(null);
        f.render();
        await flush();
        assert.equal(f.queriesReturned[0][1].id, friend);
        if (mode === "account") {
            f.move(other);
            f.owner(other);
            f.put(null, { type: 2 });
        }
        if (mode === "relationship") {
            f.put(null, { type: 2 });
            f.event("relationshipUpdate", { id: friend, user: { id: friend } });
        }
        if (mode === "disabled") f.showFriends(false);
        gate.resolve();
        await flush();
        assert.equal(f.render(), null, mode);
        assert.ok(!f.badgeUpdates.some(update => update.result), mode);
        await flush();
        assert.equal(f.render(), null, mode);
    }
});

test("limits the visible-author badge lookups to bounded batches without date data", async t => {
    const f = fixture(t, { header: true, showFriends: true });
    for (let index = 0n; index < 280n; index++) f.render(String(623456789012345678n + index));
    await flush();
    const counts = f.queries.map((args, index) => {
        assert.equal(args[0], account);
        assert.deepEqual(f.queriesReturned[index], [{ owner: 1, id: null }]);
        return JSON.parse(args[1]).length;
    });
    assert.ok(counts.every(count => count > 0 && count <= 16));
    assert.equal(counts.reduce((sum, count) => sum + count, 0), 256);
});
