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

function fixture(t, { enabled = true, readGate } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE relationships(k TEXT PRIMARY KEY, v BLOB);");
    t.after(() => db.close());
    const set = db.prepare("INSERT OR REPLACE INTO relationships(k,v) VALUES (?,?)");
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const queries = [];
    const pages = [];
    const notices = [];
    const settings = { friendshipRanksEnabled: enabled };
    let schema, action, switchAccount, unload, removed;
    const module = registerFriendshipRanks({
        stores: { async sql(query, ...args) {
            queries.push(args);
            await readGate?.();
            return db.prepare(query).all(...args);
        } },
        settings: { define(value) { schema = value; return settings; } },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; },
        ui: {
            supportsRevocablePageOnClose: true,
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
    }, { enabled }, () => now);
    const select = (patch = {}) => ({ target: "user", id: friend, userId: friend, currentUserId: place.currentUserId, ...patch });
    const owner = id => db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('me',?)").run(JSON.stringify({ id }));
    owner(account);
    return {
        module, schema, settings, place, action, select, queries, pages, notices, owner, unload,
        get removed() { return removed; },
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
        [dateAt(180), { type: 2 }], [dateAt(180), { type: 3 }], [dateAt(180), { user: { id: other } }]]) {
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
    assert.equal(f.notices.length, 8);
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