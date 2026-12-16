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
const thirdGuild = "823456789012345678";
const pad = id => id.padStart(20, "0");
const tick = () => new Promise(resolve => setImmediate(resolve));
const textSections = page => page.sections.filter(section => section.type === "text");

function press(page, label) {
    const button = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
    assert.ok(button, "Missing server contact action " + label);
    button.onPress();
}

function fixture(t, { enabled = true, capable = true, sorting, readGate } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec(["meta", "guilds", "members", "relationships", "users", "channels"].map(table => "CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB NOT NULL)").join(";"));
    t.after(() => db.close());
    const place = { currentUserId: account, guildId: guild, channelId: channel };
    const queries = [], rows = [], pages = [], notices = [], timers = [];
    let schema, settings, menu, switchAccount, unload, removed;
    let now = Date.UTC(2026, 11, 12, 12);
    function write(table, k, row) {
        db.prepare("INSERT OR REPLACE INTO " + table + " (k, v) VALUES (?, ?)").run(k, Buffer.from(JSON.stringify(row)));
    }
    write("meta", "me", { id: account });
    write("guilds", pad(guild), { properties: { id: guild, name: "fixture guild", owner_id: otherAccount },
        roles: [{ id: guild, permissions: "1024" }] });
    write("members", logCacheKey(guild, account), { user_id: account, roles: [] });
    write("channels", logCacheKey(guild, channel), { id: channel, guild_id: guild, type: 0, permission_overwrites: [] });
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
            await readGate?.(args.at(-1), queries.length);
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
        server(id, patch = {}) { write("guilds", pad(id), { properties: { id, name: "private guild name" }, ...patch }); },
        activeChannel(patch = {}) { write("channels", logCacheKey(guild, channel), {
            id: channel, guild_id: guild, type: 0, permission_overwrites: [], ...patch
        }); },
        relation(id, patch = {}, key = pad(id)) { write("relationships", key, { id, type: 1, ...patch }); },
        member(id, patch = {}, server = guild) { write("members", logCacheKey(server, id), { user_id: id, guild_id: server, ...patch }); },
        profile(id, patch = {}) { write("users", pad(id), { id, ...patch }); }
    };
}

test("the mutual view counts only exact memberships in local available servers", async t => {
    const f = fixture(t);
    f.server(otherGuild);
    f.server(thirdGuild, { unavailable: true });
    f.member(account, {}, otherGuild);
    f.member(account, {}, thirdGuild);
    f.member(ada);
    f.member(ada, {}, otherGuild);
    f.member(ada, {}, thirdGuild);
    f.member(zoe);
    f.member(zoe, { user_id: ada }, otherGuild);
    f.profile(ada, { global_name: "Ada", bio: "private profile text" });
    f.profile(zoe, { global_name: "Zoe" });
    await f.open();
    assert.equal(f.queries.length, 1, "opening ServerInfo does not scan other servers");
    press(f.pages[0], "Serveurs en commun");
    await tick();
    const page = f.pages.at(-1);
    assert.equal(page.title, "Membres de serveurs en commun");
    assert.match(textSections(page)[0].text, /Un membre en commun figure dans le cache/);
    assert.deepEqual(textSections(page)[1], {
        type: "text", title: "Ada", text: "Au moins 2 serveurs en commun confirmés dans le cache."
    });
    assert.doesNotMatch(JSON.stringify(page), /Zoe|private profile|private guild name|423456789012345678/);
    assert.ok(!page.sections.flatMap(section => section.buttons ?? []).some(button => /copier|exporter/i.test(button.label)));
});

test("unproven memberships and servers remain unknown in the mutual view", async t => {
    for (const [label, prepare] of [
        ["own membership missing", f => f.member(ada, {}, otherGuild)],
        ["wrong guild record", f => { f.server(otherGuild, { id: thirdGuild }); f.member(account, {}, otherGuild); f.member(ada, {}, otherGuild); }],
        ["contradictory origin membership", f => {
            f.member(ada, { guild_id: otherGuild });
            f.member(account, {}, otherGuild);
            f.member(ada, {}, otherGuild);
        }],
        ["other membership pending", f => { f.member(account, {}, otherGuild); f.member(ada, { pending: true }, otherGuild); }]
    ]) await t.test(label, async sub => {
        const f = fixture(sub);
        f.server(otherGuild);
        f.member(ada);
        f.profile(ada, { global_name: "Ada" });
        prepare(f);
        await f.open();
        press(f.pages[0], "Serveurs en commun");
        await tick();
        const shown = f.pages.at(-1);
        assert.match(textSections(shown)[0].text, /Aucun membre en commun confirmé dans le cache/);
        assert.match(textSections(shown)[0].text, /dépend des adhésions connues/);
        assert.doesNotMatch(JSON.stringify(shown), /Ada/);
    });
});

test("refuses an unproven active channel and revokes an open mutual view when proofs change", async t => {
    for (const when of ["before", "after permission", "after membership", "after channel", "after account"]) await t.test(when, async sub => {
        const f = fixture(sub);
        f.server(otherGuild);
        f.member(account, {}, otherGuild);
        f.member(ada);
        f.member(ada, {}, otherGuild);
        f.profile(ada, { global_name: "Ada" });
        await f.open();
        const deny = () => f.activeChannel({ permission_overwrites: [{ id: guild, type: 0, allow: "0", deny: "1024" }] });
        if (when === "before") deny();
        press(f.pages[0], "Serveurs en commun");
        await tick();
        const shown = f.pages.at(-1);
        if (when === "before") {
            assert.match(textSections(shown)[0].text, /Impossible de vérifier le serveur/);
            assert.doesNotMatch(JSON.stringify(shown), /Ada/);
            assert.equal(f.queries.length, 2, "no candidate scan without VIEW_CHANNEL");
            return;
        }
        assert.match(JSON.stringify(shown), /Ada/);
        if (when === "after permission") deny();
        if (when === "after membership") f.member(account, { deleted: true }, otherGuild);
        if (when === "after channel") f.place.channelId = ada;
        if (when === "after account") f.account(otherAccount);
        f.timers[0].resolve();
        await tick();
        assert.equal(shown.revoked, true);
    });
});

test("withdraws a mutual result when the active permission changes during discovery", async t => {
    const gate = Promise.withResolvers();
    const f = fixture(t, { readGate: (_key, index) => index === 3 ? gate.promise : undefined });
    f.server(otherGuild);
    f.member(account, {}, otherGuild);
    f.member(ada);
    f.member(ada, {}, otherGuild);
    f.profile(ada, { global_name: "Membre retardé" });
    await f.open();
    press(f.pages[0], "Serveurs en commun");
    const loading = f.pages.at(-1);
    await tick();
    assert.equal(f.queries.length, 3);
    f.activeChannel({ permission_overwrites: [{ id: account, type: 1, allow: "0", deny: "1024" }] });
    gate.resolve();
    await tick();
    assert.equal(loading.revoked, true);
    assert.doesNotMatch(JSON.stringify(f.pages), /Membre retardé/);
});

test("bounds mutual discovery and verifies exact memberships again before showing a later page", async t => {
    const f = fixture(t, { sorting: "none" });
    f.server(otherGuild);
    f.member(account, {}, otherGuild);
    for (let index = 0; index < 134; index++) {
        const id = String(923456789012345678n + BigInt(index));
        f.member(id);
        f.member(id, {}, otherGuild);
        f.profile(id, { global_name: "Page membre " + index });
    }
    await f.open();
    press(f.pages[0], "Serveurs en commun");
    await tick();
    const first = f.pages.at(-1);
    assert.match(textSections(first)[0].text, /127 membres en commun.*limite locale/);
    assert.equal(textSections(first).length, 9);
    assert.doesNotMatch(JSON.stringify(first), /Page membre 8/);
    f.member("923456789012345686", { deleted: true }, otherGuild);
    press(first, "Suivante");
    await tick();
    assert.equal(first.revoked, true);
    assert.doesNotMatch(JSON.stringify(f.pages), /Page membre 8/);
    const checkedPairs = JSON.parse(f.queries.at(-1).at(-1));
    assert.equal(checkedPairs.length, 8);
    assert.deepEqual(checkedPairs[0], ["923456789012345686", otherGuild]);
});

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
    assert.deepEqual(f.queries, [[account, guild, pad(guild), logCacheKey(guild, account), "friends"]]);
    assert.deepEqual(f.rows[0], [
        { kind: 0, id: null, displayName: null, username: null, bounded: 0 },
        { kind: 1, id: ada, displayName: "Ada", username: "adac", bounded: null }
    ]);
    assert.deepEqual(textSections(f.pages[0])[1], { type: "text", title: "Ada", text: "@adac · " + ada });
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
            assert.equal(textSections(f.pages[0])[1].title, "adac");
        } else {
            assert.match(textSections(f.pages[0])[0].text, /Aucun ami confirmé/, bad);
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
        assert.equal(textSections(f.pages[0])[1].title, expected);
        press(f.pages[0], "Suivante");
        assert.equal(f.pages[0].revoked, true);
        assert.equal(f.pages.length, 2);
        assert.equal(textSections(f.pages[1]).length, 3);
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
    assert.match(textSections(f.pages[0])[0].text, /100 amis.*limite locale/);
});

test("queries blocked and ignored separately on explicit navigation and proves exact active membership", async t => {
    const f = fixture(t);
    const friend = ada, blocked = zoe, ignored = "823456789012345678";
    const ignoredElsewhere = "823456789012345679", ambiguous = "823456789012345680";
    const wrongType = "823456789012345681", overlap = "823456789012345682";
    f.relation(friend);
    f.member(friend);
    f.profile(friend, { global_name: "Ami visible" });
    f.relation(blocked, { type: 2 });
    f.member(blocked);
    f.profile(blocked, { global_name: "Compte bloqué" });
    f.relation(ignored, { type: 0, user_ignored: true });
    f.member(ignored);
    f.profile(ignored, { global_name: "Compte ignoré" });
    f.relation(ignoredElsewhere, { type: 0, user_ignored: true });
    f.member(ignoredElsewhere, {}, otherGuild);
    f.relation(ambiguous, { type: 2, user_ignored: true });
    f.relation(ambiguous, { type: 1 }, ambiguous);
    f.member(ambiguous);
    f.relation(wrongType, { type: "2", user_ignored: "true" });
    f.member(wrongType);
    f.relation(overlap, { type: 1, user_ignored: true });
    f.member(overlap);
    await f.open();
    assert.deepEqual(f.queries.map(args => args.at(-1)), ["friends"]);
    assert.deepEqual(f.rows[0].slice(1).map(row => row.id), [friend, overlap]);
    const first = f.pages[0];
    assert.equal(first.title, "Amis dans ce serveur");

    press(first, "Utilisateurs bloqués");
    assert.equal(first.revoked, true);
    assert.match(textSections(f.pages.at(-1))[0].text, /Vérification du cache/);
    await tick();
    const blockedPage = f.pages.at(-1);
    assert.equal(blockedPage.title, "Utilisateurs bloqués dans ce serveur");
    assert.deepEqual(f.rows[1].slice(1).map(row => row.id), [blocked]);
    assert.equal(textSections(blockedPage)[1].title, "Compte bloqué");
    assert.doesNotMatch(JSON.stringify(blockedPage), /Compte ignoré|Ami visible/);

    press(blockedPage, "Utilisateurs ignorés");
    await tick();
    const ignoredPage = f.pages.at(-1);
    assert.equal(ignoredPage.title, "Utilisateurs ignorés dans ce serveur");
    assert.deepEqual(f.rows[2].slice(1).map(row => row.id), [ignored, overlap]);
    assert.match(JSON.stringify(ignoredPage), /Compte ignoré/);
    assert.doesNotMatch(JSON.stringify(ignoredPage), /Compte bloqué|Ami visible/);

    press(ignoredPage, "Amis");
    await tick();
    assert.equal(f.pages.at(-1).title, "Amis dans ce serveur");
    assert.deepEqual(f.queries.map(args => args.at(-1)), ["friends", "blocked", "ignored", "friends"]);
});

test("a superseded list response and buttons from a revoked page cannot change the active list", async t => {
    const gate = Promise.withResolvers();
    const f = fixture(t, { readGate: list => list === "blocked" ? gate.promise : undefined });
    f.relation(ada, { type: 2, user: { id: ada, username: "blocage ancien" } });
    f.member(ada);
    f.relation(zoe, { type: 0, user_ignored: true, user: { id: zoe, username: "ignore actif" } });
    f.member(zoe);
    await f.open();
    const first = f.pages[0];
    press(first, "Utilisateurs bloqués");
    const loading = f.pages.at(-1);
    assert.equal(loading.title, "Utilisateurs bloqués dans ce serveur");
    press(loading, "Utilisateurs ignorés");
    await tick();
    const latest = f.pages.at(-1);
    assert.equal(latest.title, "Utilisateurs ignorés dans ce serveur");
    assert.match(JSON.stringify(latest), /ignore actif/);
    gate.resolve();
    await tick();
    assert.equal(f.pages.at(-1), latest);
    assert.doesNotMatch(JSON.stringify(latest), /blocage ancien/);
    press(first, "Utilisateurs bloqués");
    assert.equal(f.queries.length, 3);
});

test("the selected list uses the latest exact profile and rejects duplicates beyond the relationship scan", async t => {
    const f = fixture(t);
    f.relation(ada, { type: 2, user: { id: ada, username: "ancien_compte", global_name: "Ancien nom" } });
    f.member(ada);
    f.profile(ada, { username: "nouveau_compte", global_name: null });
    f.relation(zoe, { type: 2 });
    f.relation(zoe, { type: 1 }, zoe);
    f.member(zoe);
    for (let index = 0; index < 2048; index++) f.relation(String(923456789012345678n + BigInt(index)), { type: 0 });
    await f.open();
    press(f.pages[0], "Utilisateurs bloqués");
    await tick();
    const shown = f.pages.at(-1);
    assert.deepEqual(f.rows[1].slice(1).map(row => row.id), [ada]);
    assert.equal(textSections(shown)[1].title, "nouveau_compte");
    assert.doesNotMatch(JSON.stringify(shown), /Ancien nom|ancien_compte/);
});

test("changing account or entering a DM revokes a pending category and its previous results", async t => {
    for (const change of ["account", "dm"]) {
        const gate = Promise.withResolvers();
        const f = fixture(t, { readGate: list => list === "ignored" ? gate.promise : undefined });
        f.relation(ada, { type: 0, user_ignored: true, user: { id: ada, username: "nom restreint" } });
        f.member(ada);
        await f.open();
        press(f.pages[0], "Utilisateurs ignorés");
        const loading = f.pages.at(-1);
        if (change === "account") {
            f.account(otherAccount, false);
            f.account(account);
        } else {
            f.place.guildId = null;
            f.timers[0].resolve();
        }
        gate.resolve();
        await tick();
        assert.equal(loading.revoked, true, change);
        assert.equal(f.pages.at(-1), loading, change);
        press(loading, "Amis");
        assert.equal(f.queries.length, 2, change);
        assert.doesNotMatch(JSON.stringify(f.pages), /nom restreint/, change);
    }
});
