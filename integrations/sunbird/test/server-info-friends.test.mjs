/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { logCacheKey } from "../message-log-cache-scope.mts";
import { registerServerInfoFriends } from "../server-info-friends.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const guild = "323456789012345678";
const otherGuild = "423456789012345678";
const channel = "523456789012345678";
const ada = "623456789012345678";
const zoe = "723456789012345678";
const pad = id => id.padStart(20, "0");
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, { enabled = true, capable = true, sorting, readGate } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec(["meta", "guilds", "members", "relationships", "users"].map(table => "CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB NOT NULL)").join(";"));
    t.after(() => db.close());
    const place = { currentUserId: account, guildId: guild, channelId: channel };
    const queries = [], rows = [], pages = [], notices = [], timers = [];
    let schema, settings, menu, switchAccount, unload, removed;
    let now = Date.UTC(2026, 11, 12, 12);
    function write(table, k, row) {
        db.prepare("INSERT OR REPLACE INTO " + table + " (k, v) VALUES (?, ?)").run(k, Buffer.from(JSON.stringify(row)));
    }
    write("meta", "me", { id: account });
    write("guilds", pad(guild), { properties: { id: guild, name: "fixture guild" } });
    write("members", logCacheKey(guild, account), { user_id: account });
    const module = registerServerInfoFriends({
        settings: { define(spec) {
            schema = spec;
            settings = Object.fromEntries(Object.entries(spec).map(([key, value]) => [key, value.default]));
            return settings;
        } },
        stores: { async sql(query, ...args) {
            queries.push(args);
            const result = db.prepare(query).all(...args);
            rows.push(result.map(row => ({ ...row })));
            await readGate?.();
            return result;
        } },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; },
        sleep(ms) {
            const gate = Promise.withResolvers();
            timers.push({ ms, ...gate });
            return gate.promise;
        },
        ui: {
            supportsRevocablePageOnClose: capable,
            currentPlace: () => ({ ...place }),
            addMenuAction(spec) { menu = spec; return () => { removed = true; }; },
            openRevocablePage(spec) {
                const shown = { ...spec, revoked: false };
                pages.push(shown);
                return { revoke() { if (!shown.revoked) { shown.revoked = true; shown.onClose(); } } };
            },
            toast: text => notices.push(text)
        }
    }, { enabled, sorting }, () => now);
    const context = (patch = {}) => ({ target: "guild", id: guild, currentUserId: place.currentUserId, guildId: guild, ...patch });
    return {
        module, context, place, queries, rows, pages, notices, timers, menu, schema, unload,
        get removed() { return removed; },
        async open() {
            const selected = context();
            assert.equal(menu.visible(selected), true);
            menu.onPress(selected);
            await tick();
        },
        change(key, value) { settings[key] = value; schema[key].onChange(value); },
        account(next, updatePlace = true) { if (updatePlace) place.currentUserId = next; switchAccount(next); },
        advance(ms) { now += ms; },
        write,
        relation(id, patch = {}, key = pad(id)) { write("relationships", key, { id, type: 1, ...patch }); },
        member(id, patch = {}, server = guild) { write("members", logCacheKey(server, id), { user_id: id, guild_id: server, ...patch }); },
        profile(id, patch = {}) { write("users", pad(id), { id, ...patch }); }
    };
}

test("reads only confirmed friends in the chosen guild and projects only needed names", async t => {
    const f = fixture(t);
    f.relation(ada, { since: "2020-01-01", secret: "relationship private" });
    f.member(ada, { access_token: "member private" });
    f.profile(ada, { global_name: "Ada", username: "adac", bio: "user private", session: "profile private" });
    f.relation(zoe, { user: { id: zoe, username: "zoec", global_name: "Zoe", bio: "other server" } });
    f.member(zoe, {}, otherGuild);
    assert.deepEqual(f.queries, []);
    assert.equal(f.menu.label, "Amis dans ce serveur");
    await f.open();
    assert.deepEqual(f.queries, [[account, guild, pad(guild), logCacheKey(guild, account)]]);
    assert.deepEqual(f.rows[0], [
        { kind: 0, id: null, displayName: null, username: null, bounded: 0 },
        { kind: 1, id: ada, displayName: "Ada", username: "adac", bounded: null }
    ]);
    assert.deepEqual(f.pages[0].sections[1], { type: "text", title: "Ada", text: "@adac · " + ada });
    assert.ok(!JSON.stringify(f.pages[0]).includes("Zoe"));
});

test("rejects foreign accounts, incomplete membership, and invalid or inaccessible server rows", async t => {
    for (const bad of ["owner", "self", "guild", "guild nested", "unavailable", "deleted"]) {
        const f = fixture(t);
        if (bad === "owner") f.write("meta", "me", { id: otherAccount });
        if (bad === "self") f.member(account, { user_id: otherAccount });
        if (bad === "guild") f.write("guilds", pad(guild), { properties: { id: otherGuild } });
        if (bad === "guild nested") f.write("guilds", pad(guild), { id: guild, properties: { id: otherGuild } });
        if (bad === "unavailable") f.write("guilds", pad(guild), { id: guild, unavailable: true });
        if (bad === "deleted") f.write("guilds", pad(guild), { id: guild, deleted: true });
        f.relation(ada);
        f.member(ada);
        await f.open();
        assert.deepEqual(f.pages, [], bad);
        assert.match(f.notices[0], /Impossible de vérifier le serveur/, bad);
    }
});

test("rejects malformed or contradictory relationship and membership witnesses", async t => {
    for (const bad of ["duplicate", "relationship wrong user", "profile wrong user", "removed", "negative", "member wrong id", "member wrong guild", "member redacted"]) {
        const f = fixture(t);
        f.relation(ada, { user: { id: ada, username: "adac" } });
        f.profile(ada, { username: "cached Ada" });
        f.member(ada);
        if (bad === "duplicate") f.relation(ada, { id: zoe }, ada);
        if (bad === "relationship wrong user") f.relation(ada, { user: { id: zoe, username: "wrong" } });
        if (bad === "profile wrong user") f.profile(ada, { id: zoe, username: "wrong" });
        if (bad === "removed") f.relation(ada, { deleted: true });
        if (bad === "negative") f.relation(ada, { type: "1" });
        if (bad === "member wrong id") f.member(ada, { user: { id: zoe } });
        if (bad === "member wrong guild") f.member(ada, { guild_id: otherGuild });
        if (bad === "member redacted") f.member(ada, { redacted: true });
        await f.open();
        if (bad === "profile wrong user") {
            assert.equal(f.pages[0].sections[1].title, "adac");
        } else {
            assert.match(f.pages[0].sections[0].text, /Aucun ami confirmé/, bad);
        }
        assert.ok(!JSON.stringify(f.pages[0]).includes("wrong"), bad);
    }
});

test("honors Classic sorting, keeps only safe labels, and paginates without reading again", async t => {
    for (const [sorting, expected] of [["displayname", "Ada"], ["username", "Zoe"], ["none", "Ada"]]) {
        const f = fixture(t, { sorting });
        f.relation(ada);
        f.member(ada);
        f.profile(ada, { username: "zora", global_name: "Ada" });
        f.relation(zoe);
        f.member(zoe);
        f.profile(zoe, { username: "albert", global_name: "Zoe" });
        for (let index = 0; index < 8; index++) {
            const friend = String(823456789012345678n + BigInt(index));
            f.relation(friend);
            f.member(friend);
            f.profile(friend, { username: "personnal@example.test", global_name: "Membre " + index });
        }
        await f.open();
        assert.equal(f.pages[0].sections[1].title, expected);
        f.pages[0].sections.at(-1).buttons[0].onPress();
        assert.equal(f.pages[0].revoked, true);
        assert.equal(f.pages.length, 2);
        assert.equal(f.pages[1].sections.length, 4);
        assert.equal(f.queries.length, 1);
        assert.ok(!JSON.stringify(f.pages).includes("@example.test"));
    }
});

test("ignores stale menus and cache results after an account, channel, or setting change", async t => {
    const stale = fixture(t);
    assert.equal(stale.menu.visible(stale.context({ id: otherGuild })), false);
    assert.equal(stale.menu.visible(stale.context({ currentUserId: otherAccount })), false);
    assert.equal(stale.menu.visible(stale.context()), true);
    stale.account(otherAccount, false);
    stale.menu.onPress(stale.context());
    assert.equal(stale.queries.length, 0);

    for (const change of ["account", "channel", "setting"]) {
        const gate = Promise.withResolvers();
        const f = fixture(t, { readGate: () => gate.promise });
        f.relation(ada);
        f.member(ada);
        await f.open();
        if (change === "account") f.account(otherAccount);
        if (change === "channel") f.place.channelId = ada;
        if (change === "setting") f.change("serverInfoFriendsEnabled", false);
        gate.resolve();
        await tick();
        assert.equal(f.pages.length, 0, change);
    }
});

test("withdraws native pages when the selection changes, time expires, or the plugin unloads", async t => {
    const moved = fixture(t);
    await moved.open();
    moved.place.guildId = otherGuild;
    moved.timers[0].resolve();
    await tick();
    assert.equal(moved.pages[0].revoked, true);

    const expired = fixture(t);
    await expired.open();
    expired.advance(30_001);
    expired.timers[0].resolve();
    await tick();
    assert.equal(expired.pages[0].revoked, true);

    const unloaded = fixture(t);
    await unloaded.open();
    unloaded.unload();
    assert.equal(unloaded.pages[0].revoked, true);
    assert.equal(unloaded.removed, true);
});

test("limits the local results and leaves account data untouched when the module is disabled", async t => {
    const unsupported = fixture(t, { capable: false });
    assert.equal(unsupported.module, undefined);
    const disabled = fixture(t, { enabled: false });
    assert.equal(disabled.menu.visible(disabled.context()), false);
    assert.equal(disabled.queries.length, 0);

    const f = fixture(t);
    for (let index = 0; index < 108; index++) {
        const friend = String(923456789012345678n + BigInt(index));
        f.relation(friend);
        f.member(friend);
    }
    await f.open();
    assert.equal(f.rows[0].length, 102);
    assert.match(f.pages[0].sections[0].text, /100 amis.*limite locale/);
});
