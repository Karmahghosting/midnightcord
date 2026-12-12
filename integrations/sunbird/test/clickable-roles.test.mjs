/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerClickableRoles } from "../clickable-roles.mts";

const account = "100000000000000001";
const otherAccount = "100000000000000002";
const target = "100000000000000003";
const alice = "100000000000000004";
const bob = "100000000000000005";
const foreignMember = "100000000000000006";
const misleading = "100000000000000007";
const guild = "200000000000000001";
const otherGuild = "200000000000000002";
const channel = "300000000000000001";
const otherChannel = "300000000000000002";
const helper = "400000000000000001";
const organizer = "400000000000000002";
const unassigned = "400000000000000003";
const guildKey = guild.padStart(20, "0");
const key = (server, id) => `${server.padStart(20, "0")}:${id.padStart(20, "0")}`;
const newRole = (id, name, position) => ({ id, name, position, permissions: "private fixture" });
const ordinaryRoles = [
    newRole(guild, "@everyone", 0), newRole(helper, "Assistance", 2),
    newRole(organizer, "Organisation", 4), newRole(unassigned, "Administration", 10)
];

function later() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function fixture(t, { enabled = true, revocable = true } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE members(k TEXT PRIMARY KEY, v BLOB);"
        + "CREATE TABLE guilds(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE users(k TEXT PRIMARY KEY, v BLOB);");
    const put = (table, id, fields) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?,?)`).run(id, Buffer.from(JSON.stringify(fields)));
    const calls = { reads: [], pages: [], toasts: [], delay: undefined };
    const values = { clickableRolesEnabled: enabled };
    let place = { currentUserId: account, channelId: channel, guildId: guild };
    let action, schema, switchAccount, unload, removed;
    const putOwner = id => put("meta", "me", { id, email: "hidden@example.invalid" });
    const putMember = (id, roles, fields = {}, server = guild) => put("members", key(server, id), { user_id: id, roles, guild_id: server, ...fields });
    const putGuild = (fields = {}) => put("guilds", guildKey, { id: guild, roles: ordinaryRoles, ...fields });
    const putUser = (id, fields = {}) => put("users", id.padStart(20, "0"), { id, ...fields });
    putOwner(account);
    putMember(target, [helper, organizer], { nick: "Membre cliqué" });
    putGuild();
    const host = {
        settings: { define(spec) { schema = spec; return values; } },
        stores: { async sql(query, ...values) {
            calls.reads.push(values);
            await calls.delay?.();
            return db.prepare(query).all(Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value])));
        } },
        ui: {
            supportsRevocablePageOnClose: revocable,
            currentPlace: () => place,
            addMenuAction(spec) { action = spec; return () => { removed = true; }; },
            openRevocablePage(spec) {
                const panel = { spec, revoked: false, revoke() { this.revoked = true; spec.onClose(); } };
                calls.pages.push(panel);
                return panel;
            },
            toast(value) { calls.toasts.push(value); }
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    const module = registerClickableRoles(host, { enabled });
    function context(who = target) { return { ...place, target: "user", id: who, userId: who }; }
    const currentPage = () => calls.pages.at(-1);
    const sections = () => currentPage().spec.sections;
    const buttons = () => sections().flatMap(section => section.buttons ?? []);
    return {
        ...calls, calls, db, module, schema, action, context, currentPage, sections, buttons, putGuild, putMember, putUser, putOwner,
        get removed() { return removed; },
        show() { const selected = context(); if (action?.visible(selected)) action.onPress(selected); },
        press(label) { const button = buttons().find(button => button.label === label); assert.ok(button, label); button.onPress(); },
        switch(id) { place = { ...place, currentUserId: id }; switchAccount(id); },
        move(change) { place = { ...place, ...change }; },
        enable(on) { values.clickableRolesEnabled = on; schema.clickableRolesEnabled.onChange(); },
        unload() { unload(); }
    };
}

test("lists actual member roles and bounded exact known holders from this guild without broader data", async t => {
    const f = fixture(t);
    f.putMember(alice, [helper], { nick: "Alice du serveur" });
    f.putUser(alice, { global_name: "Alice partout", username: "alice", email: "private@example.invalid" });
    f.putMember(bob, [organizer], { nick: "Autre rôle" });
    f.putUser(bob, { username: "bob" });
    f.putMember(foreignMember, [helper], { nick: "Membre ailleurs" }, otherGuild);
    f.putMember(misleading, [helper], { user_id: foreignMember, nick: "Identifiant étranger" });
    assert.equal(f.module.title, "ClickableRoles");
    assert.equal(f.action.visible(f.context()), true);
    assert.deepEqual(f.reads, []);
    f.action.onPress(f.context());
    await setImmediate();
    assert.deepEqual(f.buttons().map(button => button.label), ["Organisation", "Assistance"]);
    f.press("Assistance");
    await setImmediate();
    assert.deepEqual(f.reads, [[account, guildKey, key(guild, target), target, guild], [account, guildKey, key(guild, target), target, guild, helper]]);
    assert.deepEqual(f.sections()[0], { type: "text", title: "Assistance", text: "Membre cliqué\nAlice du serveur · @alice" });
    assert.match(f.sections()[1].text, /cache de Discord/);
    assert.doesNotMatch(JSON.stringify(f.sections()), /Autre rôle|partout|Membre ailleurs|Identifiant étranger|private fixture|private@example/);
});

test("scopes the menu and refuses foreign account, member, or guild cache documents", async t => {
    const unsupported = fixture(t, { revocable: false });
    assert.equal(unsupported.module, undefined);
    const f = fixture(t, { enabled: false });
    f.show();
    assert.equal(f.schema.clickableRolesEnabled.default, false);
    assert.deepEqual(f.reads, []);
    f.enable(true);
    const base = f.context();
    for (const context of [
        { ...base, target: "guild" }, { ...base, userId: alice }, { ...base, currentUserId: otherAccount },
        { ...base, channelId: otherChannel }, { ...base, guildId: otherGuild }
    ]) {
        assert.equal(f.action.visible(context), false);
        f.action.onPress(context);
    }
    f.putOwner(otherAccount);
    f.show();
    await setImmediate();
    f.putOwner(account);
    f.putGuild({ id: otherGuild });
    f.show();
    await setImmediate();
    f.putGuild();
    f.putMember(target, [helper], { user: { id: alice } });
    f.show();
    await setImmediate();
    assert.deepEqual(f.pages, []);
    assert.equal(f.toasts.length, 3);
});

test("opens legacy role maps but excludes an invalidated current role or deleted selected member", async t => {
    const f = fixture(t);
    f.putGuild({ id: undefined, roles: undefined, properties: { id: guild, roles: { [helper]: ordinaryRoles[1] } } });
    f.show();
    await setImmediate();
    assert.deepEqual(f.buttons().map(button => button.label), ["Assistance"]);
    f.putMember(target, [organizer]);
    f.press("Assistance");
    await setImmediate();
    assert.equal(f.pages.length, 1);
    assert.match(f.toasts.at(-1), /Impossible de vérifier/);
    f.putMember(target, [helper], { deleted_at: "2026-12-12T10:00:00Z" });
    f.show();
    await setImmediate();
    assert.equal(f.pages.length, 1);
});

test("rejects duplicate assigned role identities and excludes membership tombstones or mismatching user profiles", async t => {
    const invalid = fixture(t);
    invalid.putGuild({ roles: [...ordinaryRoles, ordinaryRoles[1]] });
    invalid.show();
    await setImmediate();
    assert.deepEqual(invalid.pages, []);
    const f = fixture(t);
    f.putMember(alice, [helper], { deleted: true, nick: "Départ" });
    f.putMember(bob, [helper]);
    f.putUser(bob, { id: otherAccount, username: "Autre personne" });
    f.show();
    await setImmediate();
    f.press("Assistance");
    await setImmediate();
    assert.match(f.sections()[0].text, new RegExp(bob));
    assert.doesNotMatch(f.sections()[0].text, /Départ|Autre personne/);
});

test("caps results at 20 and reports a separately bounded cache scan", async t => {
    const f = fixture(t);
    f.db.exec("BEGIN");
    for (let index = 0; index < 2050; index++) {
        const id = String(110000000000000000n + BigInt(index));
        f.putMember(id, [organizer], { nick: "Membre supplémentaire" });
    }
    f.db.exec("COMMIT");
    f.show();
    await setImmediate();
    f.press("Organisation");
    await setImmediate();
    assert.equal(f.sections()[0].text.split("\n").length, 20);
    assert.match(f.sections()[1].text, /20 premiers membres/);
    f.press("Retour aux rôles");
    f.press("Assistance");
    await setImmediate();
    assert.equal(f.sections()[0].text, "Membre cliqué");
    assert.match(f.sections()[1].text, /2048 premières fiches/);
});

test("closes old native pages and rejects deferred queries after account or context changes", async t => {
    for (const leave of [f => f.switch(otherAccount), f => f.move({ channelId: otherChannel }), f => f.enable(false), f => f.unload()]) {
        const f = fixture(t);
        f.show();
        await setImmediate();
        const old = f.currentPage();
        const wait = later();
        f.calls.delay = () => wait.promise;
        f.press("Assistance");
        leave(f);
        wait.resolve();
        await setImmediate();
        assert.equal(old.revoked, true);
        assert.deepEqual(f.pages, [old]);
        assert.deepEqual(f.toasts, []);
    }
});
