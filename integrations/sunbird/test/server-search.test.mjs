/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerServerSearch } from "../server-search.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const guildId = "323456789012345678";
const secondId = "423456789012345678";

function fixture(t, { enabled = true, closable = true } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE guilds(k TEXT PRIMARY KEY, v BLOB)");
    const storeOwner = db.prepare("INSERT OR REPLACE INTO meta VALUES('me', ?)");
    const insertGuild = db.prepare("INSERT OR REPLACE INTO guilds VALUES(?, ?)");
    const setOwner = id => storeOwner.run(Buffer.from(JSON.stringify({ id })));
    setOwner(account);
    const calls = { pages: [], toasts: [], opened: [], reads: [] };
    const read = (query, ...values) => db.prepare(query).all(Object.fromEntries(values.map((value, index) => ["?" + (index + 1), value])));
    let activeAccount = account;
    let mounted, schema, switchAccount, unload, defer;
    const settings = {};
    const host = {
        settings: { define(spec) {
            schema = spec;
            for (const [key, option] of Object.entries(schema)) settings[key] = option.default;
            return settings;
        } },
        stores: { async sql(query, ...values) {
            calls.reads.push(values);
            return defer ? defer(query, ...values) : read(query, ...values);
        } },
        ui: {
            supportsRevocablePageInput: true,
            supportsRevocablePageOnClose: closable,
            currentPlace: () => ({ currentUserId: activeAccount }),
            addServerListButton(button) {
                mounted = button;
                return () => { if (mounted === button) mounted = undefined; };
            },
            openRevocablePage(spec) {
                const panel = { spec, revoked: false, revoke() { this.revoked = true; spec.onClose(); } };
                calls.pages.push(panel);
                return panel;
            },
            openUrl(url) { calls.opened.push(url); },
            toast(message) { calls.toasts.push(message); }
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    const plugin = registerServerSearch(host, { enabled });
    plugin?.refresh();
    return {
        host, plugin, calls,
        get toolbar() { return mounted; },
        get page() { return calls.pages.at(-1); },
        setEnabled(value) { settings.serverSearchEnabled = value; schema.serverSearchEnabled.onChange(); },
        pressSetting() { schema.serverSearchOpen.onPress(); },
        setOwner,
        setForeground(id) { activeAccount = id; },
        write(id, fields = { properties: { id, name: "Équipe laboratoire" } }, key = id.padStart(20, "0")) {
            insertGuild.run(key, Buffer.from(JSON.stringify(fields)));
        },
        writeInvalid(id) { insertGuild.run(id, Buffer.from("{")); },
        delete(id) { db.prepare("DELETE FROM guilds WHERE k IN (?, ?)").run(id, id.padStart(20, "0")); },
        switch(id) { activeAccount = id; switchAccount(id); },
        signalSwitch(id) { switchAccount(id); },
        unload() { unload(); },
        delayRead() {
            let resolvePending;
            defer = (query, ...values) => {
                const result = read(query, ...values);
                return new Promise(resolve => { resolvePending = () => resolve(result); });
            };
            return () => { defer = undefined; resolvePending(); };
        }
    };
}

function buttons(panel) {
    return panel.spec.sections.flatMap(section => section.buttons ?? []);
}

function search(panel, query) {
    panel.spec.sections.find(section => section.type === "input").onSubmit(query);
}

test("mounts the native server-list entry only when enabled and opens it from settings or Backpack", async t => {
    const f = fixture(t, { enabled: false });
    assert.equal(f.toolbar, undefined);
    f.pressSetting();
    assert.equal(f.calls.reads.length, 0);
    assert.match(f.calls.toasts[0], /Active la recherche/);
    f.setEnabled(true);
    assert.equal(f.toolbar.label, "Rechercher un serveur");
    f.write(guildId);
    f.pressSetting();
    await setImmediate();
    assert.equal(f.page.spec.title, "Rechercher un serveur");
    assert.deepEqual(buttons(f.page).map(button => button.label), ["Équipe laboratoire"]);
    f.page.spec.onClose();
    f.plugin.buttons[0].onPress();
    await setImmediate();
    assert.equal(f.calls.pages.length, 2);
    f.setEnabled(false);
    assert.equal(f.toolbar, undefined);
    assert.equal(f.page.revoked, true);
});

test("matches multiple normalized terms, preferring current cache keys and validating a selected link", async t => {
    const f = fixture(t);
    f.write(guildId);
    f.write(guildId, { name: "Ancien nom" }, guildId);
    f.write(secondId, { name: "Cuisine" }, secondId);
    f.write("523456789012345678", { id: guildId, name: "Mauvaise identité" });
    f.write("623456789012345678", { name: "Invisible", deleted: true });
    f.write("623456789012345678", { name: "Ancienne entrée supprimée" }, "623456789012345678");
    f.write("723456789012345678", { name: "Visible\u202e?" });
    f.writeInvalid("823456789012345678");
    f.toolbar.onPress();
    await setImmediate();
    assert.deepEqual(buttons(f.page).map(button => button.label), ["Cuisine", "Équipe laboratoire"]);
    const previous = f.page;
    search(previous, "LABORATOIRE equipe");
    assert.equal(previous.revoked, true);
    assert.deepEqual(buttons(f.page).map(button => button.label), ["Équipe laboratoire"]);
    buttons(f.page)[0].onPress();
    await setImmediate();
    assert.deepEqual(f.calls.opened, [`discord://-/channels/${guildId}`]);
    assert.equal(f.page.revoked, true);
    assert.deepEqual(f.calls.reads[1], [account, guildId.padStart(20, "0"), guildId]);
});

test("paginates bounded native results, searches by id and rejects stale or multiline input", async t => {
    const f = fixture(t);
    const guilds = Array.from({ length: 10 }, (_, index) => (BigInt(guildId) + BigInt(index)).toString());
    guilds.forEach(id => f.write(id, { id, name: "Même serveur" }));
    f.toolbar.onPress();
    await setImmediate();
    const first = f.page;
    assert.equal(buttons(first).length, 10);
    assert.match(buttons(first)[0].label, new RegExp(guilds[0]));
    buttons(first).at(-1).onPress();
    assert.deepEqual(buttons(f.page).map(button => button.label), [`Même serveur · ${guilds[9]}`, "Précédente"]);
    const second = f.page;
    search(first, guilds[0]);
    assert.equal(f.page, second);
    search(second, "deux\nlignes");
    assert.equal(f.page, second);
    assert.match(f.calls.toasts.at(-1), /une seule ligne/);
    search(second, guilds[0]);
    assert.deepEqual(buttons(f.page).map(button => button.label), ["Même serveur"]);
});

test("requires cache ownership, and an empty verified cache has an empty state", async t => {
    const f = fixture(t);
    f.setOwner(otherAccount);
    f.write(guildId);
    f.toolbar.onPress();
    await setImmediate();
    assert.equal(f.page, undefined);
    assert.match(f.calls.toasts.at(-1), /cache du compte actif/);
    f.setOwner(account);
    f.delete(guildId);
    f.toolbar.onPress();
    await setImmediate();
    assert.equal(buttons(f.page).length, 0);
    assert.match(f.page.spec.sections[1].text, /Aucun serveur disponible/);
});

test("ignores another account's late cache list and permits a fresh open afterwards", async t => {
    const f = fixture(t);
    f.write(guildId);
    const release = f.delayRead();
    f.toolbar.onPress();
    f.switch(otherAccount);
    f.switch(account);
    release();
    await setImmediate();
    assert.equal(f.calls.pages.length, 0);
    f.toolbar.onPress();
    await setImmediate();
    assert.equal(f.calls.pages.length, 1);
});

test("refuses a stale foreground account after switching or signing out", async t => {
    const f = fixture(t);
    f.write(guildId);
    f.signalSwitch(otherAccount);
    f.toolbar.onPress();
    assert.equal(f.calls.reads.length, 0);
    f.setOwner(otherAccount);
    f.setForeground(otherAccount);
    f.toolbar.onPress();
    await setImmediate();
    assert.equal(f.calls.pages.length, 1);
    f.signalSwitch(null);
    f.toolbar.onPress();
    assert.equal(f.calls.reads.length, 1);
    assert.equal(f.page.revoked, true);
    f.signalSwitch(otherAccount);
    f.toolbar.onPress();
    await setImmediate();
    assert.equal(f.calls.pages.length, 2);
});

test("selecting a stale row or changed account never opens the link", async t => {
    const f = fixture(t);
    f.write(guildId);
    f.toolbar.onPress();
    await setImmediate();
    f.delete(guildId);
    buttons(f.page)[0].onPress();
    await setImmediate();
    assert.match(f.calls.toasts.at(-1), /plus disponible/);
    assert.deepEqual(f.calls.opened, []);
    f.write(guildId);
    const release = f.delayRead();
    buttons(f.page)[0].onPress();
    f.setForeground(otherAccount);
    release();
    await setImmediate();
    assert.deepEqual(f.calls.opened, []);
});

test("dismissing a page during row verification, or unloading, revokes its callbacks", async t => {
    const f = fixture(t);
    f.write(guildId);
    f.toolbar.onPress();
    await setImmediate();
    const release = f.delayRead();
    const old = f.page;
    const stale = buttons(old)[0];
    stale.onPress();
    stale.onPress();
    old.spec.onClose();
    release();
    await setImmediate();
    assert.deepEqual(f.calls.opened, []);
    assert.equal(f.calls.reads.length, 2);
    f.toolbar.onPress();
    await setImmediate();
    f.unload();
    assert.equal(f.page.revoked, true);
    assert.equal(f.toolbar, undefined);
    stale.onPress();
    assert.equal(f.calls.reads.length, 3);
});

test("skips hosts without native page dismissal callbacks", t => {
    const f = fixture(t, { closable: false });
    assert.equal(f.plugin, undefined);
    assert.equal(f.toolbar, undefined);
});
