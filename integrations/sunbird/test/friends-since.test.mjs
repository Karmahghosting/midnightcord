/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerFriendsSince } from "../friends-since.mts";

const account = "123456789012345678";
const friend = "223456789012345678";
const other = "323456789012345678";
const since = "2024-02-29T12:04:00.123456+00:00";
const clock = () => Date.UTC(2026, 11, 12);
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, { enabled = true, readGate } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE relationships(k TEXT PRIMARY KEY, v BLOB);");
    t.after(() => db.close());
    const set = db.prepare("INSERT OR REPLACE INTO relationships(k,v) VALUES (?,?)");
    const setOwner = db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('me',?)");
    const owner = id => setOwner.run(JSON.stringify({ id, email: "private@example.invalid" }));
    owner(account);
    const controls = { friendsSinceEnabled: enabled };
    const queries = [];
    const pages = [];
    const notices = [];
    let switchAccount, unload, schema, action, removed;
    let foreground = account;
    const host = {
        settings: { define(value) { schema = value; return controls; } },
        stores: { async sql(query, ...args) {
            queries.push(args);
            await readGate?.();
            return db.prepare(query).all(...args);
        } },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; },
        ui: {
            supportsRevocablePageOnClose: true,
            currentPlace: () => ({ currentUserId: foreground }),
            addMenuAction(options) {
                action = options;
                return () => { removed = true; };
            },
            openRevocablePage(options) {
                const pane = { ...options, revoked: false };
                pages.push(pane);
                return { revoke() { pane.revoked = true; pane.onClose(); } };
            },
            toast: text => notices.push(text)
        }
    };
    const module = registerFriendsSince(host, { enabled }, clock);
    const context = (user = friend, who = foreground) => ({ target: "user", id: user, userId: user, currentUserId: who });
    return {
        module, schema, pages, notices, queries, action, context, owner, unload,
        get removed() { return removed; },
        move(user) { foreground = user; switchAccount(user); },
        setEnabled(value) { controls.friendsSinceEnabled = value; schema.friendsSinceEnabled.onChange(); },
        put(user, fields = {}, key = user) {
            set.run(key, Buffer.from(JSON.stringify({ id: user, type: 1, since, ...fields })));
        },
        malformed(user) { set.run(user, "{unfinished"); },
        press(user = friend) {
            const here = context(user);
            assert.equal(action.visible(here), true);
            action.onPress(here);
        },
        tick
    };
}

test("the native user menu reads the exact friendship date in the active account's cache", async t => {
    const f = fixture(t);
    f.put(friend, { user: { id: friend, global_name: "Hidden fixture data" } });
    f.put(other, { since: "2020-03-05T05:30:00Z" });
    assert.equal(f.module.title, "FriendsSince");
    assert.equal(f.action.label, "Date d’amitié");
    assert.equal(f.schema.friendsSinceEnabled.default, true);
    assert.deepEqual(f.queries, []);
    f.press();
    await f.tick();
    assert.deepEqual(f.queries, [[account, friend]]);
    assert.equal(f.pages[0].title, "Date d’amitié");
    assert.deepEqual(f.pages[0].sections, [{ type: "text", text: "Amis depuis le 29 février 2024." }]);
    assert.doesNotMatch(JSON.stringify(f.pages[0]), /Hidden fixture|private@example|2020/u);
});

test("rejects foreign caches, non-friends, conflicting rows and another user's nested identity", async t => {
    const f = fixture(t);
    f.put(friend);
    f.owner(other);
    f.press();
    await f.tick();
    f.owner(account);
    for (const fields of [{ type: 2 }, { type: 3 }, { type: "1" }, { user: { id: other } }]) {
        f.put(friend, fields);
        f.press();
        await f.tick();
    }
    f.put(friend);
    f.put(friend, { type: 2 }, "duplicate-fixture");
    f.press();
    await f.tick();
    assert.deepEqual(f.pages, []);
    assert.equal(f.notices.length, 6);
    assert.ok(f.notices.every(text => /aucune date/i.test(text)));
});

test("rejects invalid, absent and future dates without inventing timestamps", async t => {
    const f = fixture(t);
    for (const bad of [null, 1709208000, "2024-02-30T12:04:00Z", "2040-02-29T00:00:00Z",
        "2024-02-29", "2024-02-29T25:04:00Z", "2024-02-29T12:04:00Z\n", "2014-12-10T00:00:00Z"]) {
        f.put(friend, { since: bad });
        f.press();
        await f.tick();
    }
    f.malformed(friend);
    f.press();
    await f.tick();
    assert.equal(f.pages.length, 0);
    assert.equal(f.notices.length, 9);
});

test("a stale menu, inconsistent user context and disabled setting never trigger a read", async t => {
    const f = fixture(t, { enabled: false });
    f.put(friend);
    assert.equal(f.action.visible(f.context()), false);
    f.action.onPress(f.context());
    f.setEnabled(true);
    assert.equal(f.action.visible(f.context(account)), false);
    assert.equal(f.action.visible({ ...f.context(), userId: other }), false);
    assert.equal(f.action.visible({ ...f.context(), target: "channel" }), false);
    assert.equal(f.action.visible(f.context()), true);
    f.action.onPress(f.context(other));
    f.move(other);
    f.action.onPress(f.context(friend));
    assert.deepEqual(f.queries, []);
});

test("prevents duplicate reads and discards a pending result across A to B to A", async t => {
    let finish;
    const pause = new Promise(resolve => { finish = resolve; });
    const f = fixture(t, { readGate: () => pause });
    f.put(friend);
    f.press();
    f.press();
    assert.equal(f.queries.length, 1);
    f.move(other);
    f.move(account);
    finish();
    await f.tick();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.notices, []);
    f.press();
    await f.tick();
    assert.equal(f.pages.length, 1);
});

test("revokes native output on account switch, setting change and unload", async t => {
    const f = fixture(t);
    f.put(friend);
    f.press();
    await f.tick();
    f.move(other);
    assert.equal(f.pages[0].revoked, true);
    f.move(account);
    f.press();
    await f.tick();
    f.setEnabled(false);
    assert.equal(f.pages[1].revoked, true);
    f.setEnabled(true);
    f.press();
    await f.tick();
    f.unload();
    assert.equal(f.pages[2].revoked, true);
    assert.equal(f.removed, true);
    assert.equal(f.action.visible(f.context()), false);
});

test("omits the module on hosts without revocable native pages", () => {
    assert.equal(registerFriendsSince({
        settings: { define() { assert.fail("unsupported module defined settings"); } },
        ui: { addMenuAction() { assert.fail("unsupported module mounted an action"); } }
    }), undefined);
});