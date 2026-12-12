/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerBetterRoleDot } from "../better-role-dot.mts";

const account = "100000000000000001";
const otherAccount = "100000000000000002";
const target = "100000000000000003";
const stranger = "100000000000000004";
const guild = "200000000000000001";
const otherGuild = "200000000000000002";
const channel = "300000000000000001";
const otherChannel = "300000000000000002";
const violet = "400000000000000001";
const orange = "400000000000000002";
const unassigned = "400000000000000003";
const color = (id, name, position, primary) => ({ id, name, position, color: primary });
const roles = [
    color(guild, "@everyone", 0, 0),
    color(orange, "Orange", 2, 0xff7700),
    { ...color(violet, "Violet", 4, 0xff0000), colors: { primary_color: 0x660099, secondary_color: 0xabeedc, tertiary_color: 0x0000fe } },
    color(unassigned, "Confidentiel", 10, 0x888888)
];
const guildKey = guild.padStart(20, "0");
const memberKey = `${guildKey}:${target.padStart(20, "0")}`;

function later() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function fixture(t, { enabled = true, revocable = true } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE members(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE guilds(k TEXT PRIMARY KEY, v BLOB);");
    const meta = db.prepare("INSERT OR REPLACE INTO meta VALUES ('me',?)");
    const member = db.prepare("INSERT OR REPLACE INTO members VALUES (?,?)");
    const guildRecord = db.prepare("INSERT OR REPLACE INTO guilds VALUES (?,?)");
    const calls = { reads: [], pages: [], toasts: [], copies: [], delay: undefined };
    const values = { betterRoleDotEnabled: enabled };
    let place = { currentUserId: account, channelId: channel, guildId: guild };
    let action, schema, switchAccount, unload, removed;
    function putOwner(id) { meta.run(JSON.stringify({ id, email: "hidden@example.invalid" })); }
    function putMember(fields = {}, key = memberKey) { member.run(key, Buffer.from(JSON.stringify({ user_id: target, guild_id: guild, roles: [orange, violet], ...fields }))); }
    function putGuild(fields = {}, key = guildKey) { guildRecord.run(key, Buffer.from(JSON.stringify({ id: guild, roles, ...fields }))); }
    putOwner(account);
    putMember();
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
            copy(value) { calls.copies.push(value); },
            toast(value) { calls.toasts.push(value); }
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    const module = registerBetterRoleDot(host, { enabled });
    function ctx(who = target) { return { ...place, target: "user", id: who, userId: who }; }
    const currentPage = () => calls.pages.at(-1);
    const sections = () => currentPage().spec.sections;
    const buttons = () => sections().flatMap(section => section.buttons ?? []);
    return {
        ...calls, calls, module, schema, action, ctx, currentPage, sections, buttons, putGuild, putMember, putOwner,
        get removed() { return removed; },
        show() { const selected = ctx(); if (action?.visible(selected)) action.onPress(selected); },
        press(label) { const button = buttons().find(button => button.label === label); assert.ok(button, label); button.onPress(); },
        switch(id) { place = { ...place, currentUserId: id }; switchAccount(id); },
        move(change) { place = { ...place, ...change }; },
        enable(on) { values.betterRoleDotEnabled = on; schema.betterRoleDotEnabled.onChange(); },
        unload() { unload(); }
    };
}

test("lists only the exact member's assigned colors, preferring actual current profile role colors", async t => {
    const f = fixture(t);
    assert.equal(f.module.title, "BetterRoleDot");
    assert.equal(f.action.target, "user");
    assert.deepEqual(f.reads, []);
    f.show();
    await setImmediate();
    assert.deepEqual(f.reads, [[account, memberKey, guildKey, target, guild]]);
    assert.deepEqual(f.buttons().map(button => button.label), ["Violet · #660099", "Orange · #FF7700"]);
    assert.doesNotMatch(JSON.stringify(f.sections()), /Confidentiel|888888|@everyone|hidden@example/i);
    f.press("Violet · #660099");
    assert.deepEqual(f.sections()[0], { type: "text", title: "Violet", text: "Couleur principale · #660099\nCouleur secondaire · #ABEEDC\nCouleur tertiaire · #0000FE" });
    f.press("Copier #ABEEDC");
    await setImmediate();
    assert.deepEqual(f.copies, ["#ABEEDC"]);
    assert.equal(f.reads.length, 2);
});

test("uses legacy color when newer color values are absent and recognizes the properties role-map shape", async t => {
    const f = fixture(t);
    f.putGuild({ id: undefined, roles: undefined, unavailable: null, properties: { id: guild, roles: { [orange]: roles[1] } } });
    f.putMember({ user: null, roles: [orange] });
    f.show();
    await setImmediate();
    assert.deepEqual(f.buttons().map(button => button.label), ["Orange · #FF7700"]);
});

test("rejects foreign account cache, wrong guild/member identities, stale menu and unsupported host", async t => {
    const unsupported = fixture(t, { revocable: false });
    assert.equal(unsupported.module, undefined);
    const f = fixture(t, { enabled: false });
    assert.equal(f.schema.betterRoleDotEnabled.default, false);
    f.show();
    assert.deepEqual(f.reads, []);
    f.enable(true);
    for (const context of [
        { ...f.ctx(), target: "guild" }, { ...f.ctx(), userId: stranger }, { ...f.ctx(), currentUserId: otherAccount },
        { ...f.ctx(), channelId: otherChannel }, { ...f.ctx(), guildId: otherGuild }
    ]) {
        assert.equal(f.action.visible(context), false);
        f.action.onPress(context);
    }
    const old = f.ctx();
    assert.equal(f.action.visible(old), true);
    f.switch(otherAccount);
    f.switch(account);
    f.action.onPress(old);
    assert.deepEqual(f.reads, []);
    f.putOwner(otherAccount);
    f.show();
    await setImmediate();
    f.putOwner(account);
    f.putGuild({ id: otherGuild });
    f.show();
    await setImmediate();
    f.putGuild();
    f.putMember({ user: { id: stranger } });
    f.show();
    await setImmediate();
    f.putMember({ guild_id: otherGuild });
    f.show();
    await setImmediate();
    assert.deepEqual(f.pages, []);
    assert.equal(f.toasts.length, 4);
});

test("ignores uncolored roles, rejects malformed shapes and never guesses a color", async t => {
    const f = fixture(t);
    f.putGuild({ roles: [color(orange, "No color", 1, 0), { ...roles[2], colors: { primary_color: "12" } }] });
    f.show();
    await setImmediate();
    assert.match(f.sections()[0].text, /Aucun rôle coloré vérifié/);
    const duplicate = fixture(t);
    duplicate.putGuild({ roles: [roles[1], roles[1]] });
    duplicate.show();
    await setImmediate();
    assert.deepEqual(duplicate.pages, []);
    assert.match(duplicate.toasts[0], /Impossible de vérifier/);
});

test("revalidates role assignment and the selected color before using the clipboard", async t => {
    const f = fixture(t);
    f.show();
    await setImmediate();
    f.press("Violet · #660099");
    f.putGuild({ roles: roles.map(role => role.id === violet ? { ...role, colors: { primary_color: 0x002211 } } : role) });
    f.press("Copier #660099");
    await setImmediate();
    assert.deepEqual(f.copies, []);
    assert.match(f.sections()[0].text, /#002211/);
    f.putMember({ roles: [orange] });
    f.press("Copier #002211");
    await setImmediate();
    assert.deepEqual(f.copies, []);
    assert.deepEqual(f.buttons().map(button => button.label), ["Orange · #FF7700"]);
});

test("revokes pages and pending copy when the native foreground account, channel or plugin changes", async t => {
    for (const depart of [f => f.switch(otherAccount), f => f.move({ channelId: otherChannel }), f => f.enable(false), f => f.unload()]) {
        const f = fixture(t);
        f.show();
        await setImmediate();
        f.press("Violet · #660099");
        const pane = f.currentPage();
        const waiting = later();
        f.calls.delay = () => waiting.promise;
        f.press("Copier #660099");
        depart(f);
        waiting.resolve();
        await setImmediate();
        assert.deepEqual(f.copies, []);
        assert.equal(pane.revoked, true);
    }
});

test("keeps controls usable with multiple native pages of assigned roles", async t => {
    const f = fixture(t);
    const assigned = Array.from({ length: 10 }, (_, index) => color(String(500000000000000001n + BigInt(index)), `Rôle ${index}`, 10 - index, 0xdeface));
    f.putMember({ roles: assigned.map(role => role.id) });
    f.putGuild({ roles: assigned });
    f.show();
    await setImmediate();
    assert.equal(f.buttons().length, 8);
    f.press("Page suivante");
    assert.deepEqual(f.buttons().map(button => button.label), ["Rôle 7 · #DEFACE", "Rôle 8 · #DEFACE", "Rôle 9 · #DEFACE", "Page précédente"]);
    f.press("Rôle 8 · #DEFACE");
    f.press("Retour aux rôles");
    assert.equal(f.buttons()[0].label, "Rôle 7 · #DEFACE");
});
