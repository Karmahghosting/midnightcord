/* SPDX-License-Identifier: GPL-3.0-or-later */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { registerWhosWatching } from "../whos-watching.mts";

const me = "123456789012345678";
const who = "223456789012345678";
const channel = "323456789012345678";
const guild = "423456789012345678";
const stream_key = ["guild", guild, channel, me].join(":");
const data = { stream_key, viewer_ids: [me, who, who] };

function fixture(t, override, ui = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE users(k TEXT PRIMARY KEY, v TEXT);");
    db.prepare("INSERT INTO meta VALUES('me',?)").run(JSON.stringify({ id: me }));
    db.prepare("INSERT INTO users VALUES(?,?)").run(who.padStart(20, "0"), JSON.stringify({ id: who, global_name: "Mina" }));
    const hooks = {}, buttons = [], pages = [], toasts = [], reads = [];
    let switchAccount, unload, schema, foreground = me;
    const values = {};
    const host = {
        discord: { foregroundUser: () => foreground },
        ui: {
            ...ui,
            currentPlace: () => ({ currentUserId: me }),
            supportsRevocablePageOnClose: true,
            addHeaderButton(b) {
                buttons.push(b);
                return Object.assign(() => buttons.splice(buttons.indexOf(b), 1), { update(patch) { Object.assign(b, patch); } });
            },
            openRevocablePage(page) { pages.push(page); return { revoke() { page.closed = true; page.onClose(); } }; },
            toast(text) { toasts.push(text); }
        },
        settings: { define(spec) {
            schema = spec;
            for (const [k,v] of Object.entries(spec)) values[k] = v.default;
            return values;
        } },
        stores: { async sql(query, ...args) {
            reads.push(args);
            if (override) return override();
            return db.prepare(query).all(...args);
        } },
        gateway: { streamCreate: "create", streamUpdate: "update", streamDelete: "end", ready: "ready" },
        hook(key, { after }) { hooks[key] = after; },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    const plugin = registerWhosWatching(host, { enabled: true });
    plugin.refresh();
    return {
        hooks, buttons, pages, reads, toasts, switchAccount, unload, db,
        foreground(value) { foreground = value; },
        change(key, value) { values[key] = value; schema[key].onChange(); },
        show() { schema.whosWatchingOpen.onPress(); },
        tick: () => new Promise(resolve => setImmediate(resolve))
    };
}

test("Shows only viewers on my own stream, looks up their local names on demand and clears on delete", async t => {
    const f = fixture(t);
    f.hooks.create(data, true);
    assert.equal(f.buttons.length, 1);
    assert.match(f.buttons[0].label, /\(1\)/);
    assert.deepEqual(f.reads, []);
    f.buttons[0].onPress({ currentUserId: me });
    await f.tick();
    assert.equal(f.pages[0].sections[0].text, "Mina · " + who);
    assert.deepEqual(f.reads, [[who.padStart(20, "0"), me]]);
    f.hooks.update(data, true);
    assert.equal(f.reads.length, 1);
    f.hooks.update({ stream_key, viewer_ids: [] }, true);
    await f.tick();
    assert.equal(f.pages[0].closed, true);
    assert.match(f.pages[1].sections[0].text, /Personne/);
    f.hooks.end({ stream_key }, true);
    assert.equal(f.pages[1].closed, true);
    assert.equal(f.buttons.length, 0);
});

test("viewer profiles open only from the current page with validated avatar hashes", async t => {
    const opened = [];
    const f = fixture(t, undefined, { supportsPageImages: true, openUrl: url => opened.push(url) });
    const avatar = "a_" + "f".repeat(32);
    f.db.prepare("UPDATE users SET v = ?").run(JSON.stringify({ id: who, global_name: "Mina", avatar }));
    f.hooks.create(data, true);
    f.show();
    await f.tick();
    const [image, action] = f.pages.at(-1).sections;
    assert.equal(image.url, `https://cdn.discordapp.com/avatars/${who}/${avatar}.png?size=64`);
    f.db.prepare("UPDATE users SET v = ?").run(JSON.stringify({ id: who, global_name: "Mina", avatar: "../not-an-avatar" }));
    f.show();
    await f.tick();
    action.buttons[0].onPress();
    assert.deepEqual(opened, []);
    const button = f.pages.at(-1).sections[0].buttons[0];
    button.onPress();
    button.onPress();
    assert.deepEqual(opened, ["discord://-/users/" + who]);
});

test("viewer pages stay bounded and revoke old profile actions on stream updates", async t => {
    const f = fixture(t, undefined, { openUrl: assert.fail });
    const ids = Array.from({ length: 10 }, (_, n) => String(BigInt(who) + BigInt(n)));
    f.hooks.create({ stream_key, viewer_ids: ids }, true);
    f.show();
    await f.tick();
    assert.equal(f.reads.at(-1).length, 9);
    f.pages.at(-1).sections.at(-1).buttons[0].onPress();
    await f.tick();
    assert.equal(f.reads.at(-1).length, 3);
    const stale = f.pages.at(-1).sections[0].buttons[0];
    f.hooks.update(data, true);
    await f.tick();
    assert.match(f.pages.at(-1).sections[0].buttons[0].label, /Mina/);
    stale.onPress();
    f.foreground(who);
    f.pages.at(-1).sections[0].buttons[0].onPress();
});

test("native hover labels are opt-in, bounded and never expose unresolved viewer IDs", async t => {
    const f = fixture(t);
    f.hooks.create(data, true);
    await f.tick();
    assert.deepEqual(f.reads, []);
    f.change("whosWatchingHoverNames", true);
    await f.tick();
    assert.match(f.buttons[0].label, /\(1\) · Mina$/u);
    const ids = Array.from({ length: 10 }, (_, n) => String(BigInt(who) + BigInt(n)));
    f.hooks.update({ stream_key, viewer_ids: ids }, true);
    await f.tick();
    assert.equal(f.reads.at(-1).length, 5);
    assert.match(f.buttons[0].label, /\(10\) · Mina \+9$/u);
    assert.doesNotMatch(f.buttons[0].label, /[0-9]{17,}/u);
    f.change("whosWatchingHoverNames", false);
    assert.doesNotMatch(f.buttons[0].label, /Mina/u);
    assert.deepEqual(f.pages, []);
});

test("pending hover reads cannot update a revoked header or another session", async t => {
    for (const revoke of [
        f => f.change("whosWatchingHoverNames", false),
        f => f.change("whosWatchingShowPanel", false),
        f => f.hooks.update({ stream_key, viewer_ids: [] }, true),
        f => f.switchAccount(who), f => f.foreground(who), f => f.unload()
    ]) {
        const result = Promise.withResolvers();
        const f = fixture(t, () => result.promise);
        f.change("whosWatchingHoverNames", true);
        f.hooks.create(data, true);
        const before = f.buttons[0];
        revoke(f);
        result.resolve([{ id: who, name: "Mina" }]);
        await f.tick();
        assert.doesNotMatch(before.label, /Mina/u);
        assert.ok(!f.buttons.some(button => button.label.includes("Mina")));
    }
});

test("Does not infer an audience from other streams, stale sessions or malformed viewer lists", t => {
    const f = fixture(t);
    f.hooks.create(data, false);
    for (const key of ["guild:1:2:" + me, "call:" + channel + ":" + who, stream_key + ":foo", ""]) {
        f.hooks.update({ ...data, stream_key: key }, true);
    }
    for (const viewer_ids of [[1], ["invalid"], Array(101).fill(who), undefined]) {
        f.hooks.update({ ...data, viewer_ids }, true);
    }
    assert.equal(f.buttons.length, 0);
    f.hooks.create({ ...data, stream_key: "call:" + channel + ":" + me }, true);
    const old = f.buttons[0];
    f.hooks.ready({}, true);
    old.onPress();
    assert.equal(f.buttons.length, 0);
    assert.equal(f.reads.length, 0);
});

test("Disabling, switching or ending a stream invalidates pending reads", async t => {
    for (const stop of [f => f.change("whosWatchingEnabled", false), f => f.switchAccount(who),
        f => f.foreground(who), f => f.unload(), f => f.hooks.end({ stream_key }, true)]) {
        let resume;
        const f = fixture(t, () => new Promise(resolve => { resume = resolve; }));
        f.hooks.create(data, true);
        f.show();
        stop(f);
        resume([{ id: who, name: "other" }]);
        await f.tick();
        assert.equal(f.pages.length, 0);
    }
});

test("Can use settings without the header and never shows names from the wrong account database", async t => {
    const f = fixture(t);
    f.change("whosWatchingShowPanel", false);
    f.hooks.create(data, true);
    assert.equal(f.buttons.length, 0);
    f.db.prepare("UPDATE meta SET v = ?").run(JSON.stringify({ id: who }));
    f.show();
    await f.tick();
    assert.equal(f.pages[0].sections[0].text, who);
    f.unload();
    assert.equal(f.pages[0].closed, true);
});
