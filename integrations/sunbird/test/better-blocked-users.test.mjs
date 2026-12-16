/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerBetterBlockedUsers } from "../better-blocked-users.mts";

const account = "100000000000000001";
const otherAccount = "100000000000000002";
const alice = "100000000000000003";
const bob = "100000000000000004";
const friend = "100000000000000005";
const ignored = "100000000000000006";
const conflict = "100000000000000007";
const requests = "100000000000000008";
const damaged = "100000000000000009";
const openProfile = "Ouvrir le profil Discord";

function later() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function fixture(t, { enabled = true, input = true, links = true } = {}) {
    const sql = new DatabaseSync(":memory:");
    t.after(() => sql.close());
    sql.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE relationships(k TEXT PRIMARY KEY,v BLOB); CREATE TABLE users(k TEXT PRIMARY KEY,v BLOB)");
    const putMeta = sql.prepare("INSERT OR REPLACE INTO meta VALUES ('me',?)");
    const putRelationship = sql.prepare("INSERT OR REPLACE INTO relationships VALUES (?,?)");
    const putUser = sql.prepare("INSERT OR REPLACE INTO users VALUES (?,?)");
    const pages = [];
    const notices = [];
    const copies = [];
    const opened = [];
    const reads = [];
    const options = { betterBlockedUsersEnabled: enabled };
    const methods = { delay: undefined };
    let activeAccount = account;
    let settings, switchAccount, unload;
    function owner(id) { putMeta.run(JSON.stringify({ id, email: "hidden@example.invalid" })); }
    owner(account);
    const host = {
        settings: { define(schema) { settings = schema; return options; } },
        stores: { async sql(query, ...values) {
            reads.push(values);
            await methods.delay?.();
            return sql.prepare(query).all(Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value])));
        } },
        ui: {
            supportsRevocablePageOnClose: true,
            supportsRevocablePageInput: input,
            currentPlace: () => ({ currentUserId: activeAccount }),
            openRevocablePage(spec) {
                const panel = { spec, revoked: false, revoke() { this.revoked = true; spec.onClose(); } };
                pages.push(panel);
                return panel;
            },
            copy(value) { copies.push(value); },
            ...(links && { openUrl(url) { opened.push(url); } }),
            toast(value) { notices.push(value); }
        },
        onAccountSwitch(change) { switchAccount = change; },
        onUnload(close) { unload = close; }
    };
    const module = registerBetterBlockedUsers(host, { enabled });
    const currentPage = () => pages.at(-1);
    const sections = () => currentPage().spec.sections;
    const labels = () => sections().flatMap(section => section.buttons?.map(button => button.label) ?? []);
    function press(label) {
        const button = sections().flatMap(section => section.buttons ?? []).find(button => button.label === label);
        assert.ok(button, label);
        button.onPress();
    }
    return {
        pages, notices, copies, opened, reads, module, settings, owner, currentPage, sections, labels, press,
        controls: methods,
        settingsOpen() { settings.betterBlockedUsersOpen.onPress(); },
        move(id) { activeAccount = id; switchAccount(id); },
        setEnabled(value) { options.betterBlockedUsersEnabled = value; settings.betterBlockedUsersEnabled.onChange(); },
        unload() { unload(); },
        submit(text) { sections().find(section => section.type === "input").onSubmit(text); },
        relationship(id, fields = {}, key = id) { putRelationship.run(key, Buffer.from(JSON.stringify({ id, type: 2, ...fields }))); },
        user(id, fields = {}) { putUser.run(id.padStart(20, "0"), Buffer.from(JSON.stringify({ id, ...fields }))); },
        malformed(id) { putRelationship.run(id, "{broken"); },
        remove(id) { sql.prepare("DELETE FROM relationships WHERE k=?").run(id); }
    };
}

test("lists only confirmed blocked users and prefers their exact current cached names", async t => {
    const f = fixture(t);
    f.relationship(alice, { user: { id: alice, username: "stale", global_name: "Ancienne" } });
    f.user(alice, { username: "alice", global_name: "Élodie" });
    f.relationship(bob, { user: { id: bob, username: "originalBob" } });
    f.user(bob, { id: friend, username: "foreign name", global_name: "Hidden" });
    f.relationship(friend, { type: 1, user: { id: friend, username: "friend" } });
    f.relationship(ignored, { type: 0, user_ignored: true, user: { id: ignored, username: "ignore-only" } });
    f.relationship(requests, { type: 3, user: { id: requests, username: "pending" } });
    f.relationship(conflict, { user: { id: conflict, username: "conflicting" } });
    f.relationship(conflict, { type: 1 }, "duplicate");
    f.relationship(damaged, { user: { id: friend, username: "corrupt" } });
    f.malformed("100000000000000090");
    assert.deepEqual(f.reads, []);
    f.settingsOpen();
    await setImmediate();
    assert.equal(f.currentPage().spec.title, "Utilisateurs bloqués");
    assert.deepEqual(f.labels(), ["Élodie · @alice", "originalBob", "Actualiser"]);
    assert.doesNotMatch(JSON.stringify(f.sections()), /hidden@|foreign name|ignore-only|conflicting|stale|corrupt|pending/iu);
});

test("filters by accent-insensitive name, username and exact ID, and retains exact scoped copy", async t => {
    const f = fixture(t);
    f.relationship(alice, { user: { id: alice, username: "lili", global_name: "Élodie" } });
    f.relationship(bob, { user: { id: bob, username: "bob" } });
    f.module.buttons[0].onPress();
    await setImmediate();
    f.submit(" ELODIE  LILI ");
    assert.deepEqual(f.labels(), ["Élodie · @lili", "Actualiser"]);
    f.submit("absent");
    assert.match(JSON.stringify(f.sections()), /Aucun utilisateur/);
    f.submit(bob);
    assert.deepEqual(f.labels(), ["bob", "Actualiser"]);
    f.press("bob");
    await setImmediate();
    f.press("Copier le nom");
    await setImmediate();
    f.press("Copier l’identifiant");
    await setImmediate();
    assert.deepEqual(f.copies, ["bob", bob]);
    assert.deepEqual(f.reads, [[account, ""], [account, bob], [account, bob], [account, bob]]);
});

test("copy rechecks the exact relationship and uses the latest eligible name", async t => {
    const f = fixture(t);
    f.relationship(alice, { user: { id: alice, username: "initial" } });
    f.settingsOpen();
    await setImmediate();
    f.press("initial");
    await setImmediate();
    f.user(alice, { username: "modified" });
    f.press("Copier le nom");
    await setImmediate();
    f.relationship(alice, { type: 1 });
    f.press("Copier l’identifiant");
    await setImmediate();
    assert.deepEqual(f.copies, ["modified"]);
    assert.match(JSON.stringify(f.sections()), /Aucun utilisateur/);
    assert.match(f.notices.at(-1), /Aucun blocage confirmé/);
});

test("opens only the fixed Discord URL for the freshly confirmed blocked account", async t => {
    const f = fixture(t);
    f.relationship(alice, { user: { id: alice, username: "alice", url: "https://example.invalid/fixture" } });
    f.relationship(bob, { user: { id: bob, username: "bob" } });
    f.settingsOpen();
    await setImmediate();
    assert.ok(!f.labels().includes(openProfile));
    f.press("alice");
    await setImmediate();
    f.user(alice, { username: "alice2", url: "https://example.invalid/fixture" });
    assert.deepEqual(f.opened, []);
    f.press(openProfile);
    await setImmediate();
    assert.deepEqual(f.opened, [`https://discord.com/users/${alice}`]);
    assert.deepEqual(f.reads, [[account, ""], [account, alice], [account, alice]]);
});

test("does not open a blocked user's profile after the view, account or relationship changes during verification", async t => {
    const cases = [
        ["revoked view", f => f.currentPage().revoke()],
        ["account switch and return", f => { f.move(otherAccount); f.move(account); }],
        ["user unblocked", f => f.relationship(alice, { type: 1 })]
    ];
    for (const [label, invalidate] of cases) await t.test(label, async child => {
        const f = fixture(child);
        f.relationship(alice, { user: { id: alice, username: "alice" } });
        f.settingsOpen();
        await setImmediate();
        f.press("alice");
        await setImmediate();
        const read = later();
        f.controls.delay = () => read.promise;
        f.press(openProfile);
        f.press(openProfile);
        invalidate(f);
        read.resolve();
        await setImmediate();
        assert.deepEqual(f.opened, []);
        assert.deepEqual(f.reads, [[account, ""], [account, alice], [account, alice]]);
        if (label === "user unblocked") assert.match(f.notices.at(-1), /Aucun blocage confirmé/);
    });
});

test("keeps the blocked user detail available without the optional openUrl capability", async t => {
    const f = fixture(t, { links: false });
    f.relationship(alice, { user: { id: alice, username: "alice" } });
    f.settingsOpen();
    await setImmediate();
    f.press("alice");
    await setImmediate();
    assert.deepEqual(f.labels(), ["Copier le nom", "Copier l’identifiant", "Retour à la liste"]);
    assert.deepEqual(f.opened, []);
});

test("foreign database and unavailable capabilities never render a blocked list", async t => {
    const unsupported = fixture(t, { input: false });
    assert.equal(unsupported.module, undefined);
    assert.equal(unsupported.settings, undefined);
    const f = fixture(t, { enabled: false });
    assert.equal(f.settings.betterBlockedUsersEnabled.default, false);
    f.settingsOpen();
    assert.deepEqual(f.reads, []);
    f.setEnabled(true);
    f.relationship(alice, { user: { id: alice, username: "private" } });
    f.owner(otherAccount);
    f.settingsOpen();
    await setImmediate();
    assert.deepEqual(f.pages, []);
    assert.equal(f.notices.length, 1);
});

test("revokes all pages and stale results on account switch, dismiss, setting change and unload", async t => {
    const f = fixture(t);
    f.relationship(alice, { user: { id: alice, username: "alice" } });
    const read = later();
    f.controls.delay = () => read.promise;
    f.settingsOpen();
    f.settingsOpen();
    f.move(otherAccount);
    f.move(account);
    read.resolve();
    await setImmediate();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.reads, [[account, ""]]);
    f.controls.delay = undefined;
    f.settingsOpen();
    await setImmediate();
    const panel = f.currentPage();
    const stale = panel.spec.sections[1].buttons[0];
    panel.revoke();
    stale.onPress();
    assert.equal(f.reads.length, 2);
    f.settingsOpen();
    await setImmediate();
    f.setEnabled(false);
    assert.equal(f.currentPage().revoked, true);
    f.setEnabled(true);
    f.settingsOpen();
    await setImmediate();
    f.move(otherAccount);
    assert.equal(f.currentPage().revoked, true);
    f.move(account);
    f.settingsOpen();
    await setImmediate();
    f.unload();
    assert.equal(f.currentPage().revoked, true);
});

test("paginates bounded native rows and can find an exact account beyond the preview limit", async t => {
    const f = fixture(t);
    for (let index = 0; index < 1025; index++) {
        const id = String(110000000000000000n + BigInt(index));
        const name = "user" + String(index).padStart(4, "0");
        f.relationship(id, { user: { id, username: name } });
    }
    const last = "110000000000001024";
    f.settingsOpen();
    await setImmediate();
    assert.equal(f.labels().filter(label => label.startsWith("user")).length, 7);
    assert.match(JSON.stringify(f.sections()), /1024/);
    f.press("Page suivante");
    assert.equal(f.labels()[0], "user0007");
    f.submit(last);
    await setImmediate();
    assert.deepEqual(f.labels(), ["user1024", "Actualiser"]);
    f.press("user1024");
    await setImmediate();
    f.press("Retour à la liste");
    assert.equal(f.labels()[0], "user1024");
});

test("does not resurrect a display name removed from an exact current profile", async t => {
    const f = fixture(t);
    f.relationship(alice, { user: { id: alice, username: "alice", global_name: "Obsolete" } });
    f.user(alice, { username: "alice", global_name: null });
    f.settingsOpen();
    await setImmediate();
    assert.deepEqual(f.labels(), ["alice", "Actualiser"]);
    f.submit("Obsolete");
    assert.match(JSON.stringify(f.sections()), /Aucun utilisateur/);
});
