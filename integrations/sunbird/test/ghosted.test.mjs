/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerGhosted } from "../ghosted.mts";

const userId = "123456789012345678";
const otherAccount = "223456789012345678";
const dmId = "323456789012345678";
const groupId = "423456789012345678";
const botId = "523456789012345678";
const artist = { id: "623456789012345678", username: "Alice" };
const bot = { id: "723456789012345678", username: "Un bot", bot: true };
const epoch = 1420070400000;
const now = Date.now();
const snowflake = (ms, sequence = 0) => String((BigInt(ms - epoch) << 22n) + BigInt(sequence));
const initialMessage = snowflake(now - 3600000, 1);
const nextMessage = snowflake(now - 60_000, 2);
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t, options = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB);"
        + "CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB)");
    function insert(table, recordId, value) {
        db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(recordId, Buffer.from(JSON.stringify(value)));
    }
    const listeners = new Map();
    const gateway = {
        ready: Symbol("ready"), messageCreate: Symbol("create"), messageUpdate: Symbol("update"),
        messageDelete: Symbol("delete"), messageDeleteBulk: Symbol("bulk")
    };
    const calls = { reads: [], pages: [], toasts: [], copies: [], opened: [], sleeps: [] };
    let activeUser = userId;
    let settings, badge, releaseAccount, unload, delay;
    const values = {};
    const host = {
        settings: { define(schema) {
            settings = schema;
            for (const [name, spec] of Object.entries(schema)) {
                if (spec.type === "select") {
                    assert.equal(typeof spec.default, "string");
                    assert.ok(spec.options.every(option => typeof option.value === "string"));
                    assert.ok(spec.options.some(option => option.value === spec.default));
                }
                values[name] = spec.default;
            }
            return values;
        } },
        gateway,
        on(event, handler) { listeners.set(event, handler); },
        onAccountSwitch(handler) { releaseAccount = handler; },
        onUnload(handler) { unload = handler; },
        stores: { async sql(query, ...values) {
            calls.reads.push(values);
            await delay?.();
            return db.prepare(query).all(Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value])));
        } },
        async sleep(ms) {
            calls.sleeps.push(ms);
            if (ms !== 125) await new Promise(() => {});
        },
        ui: {
            supportsRevocablePageOnClose: options.supported !== false,
            currentPlace: () => ({ currentUserId: activeUser }),
            addServerListButton(spec) {
                const mounted = Object.assign(() => { if (badge === mounted) badge = undefined; }, spec, {
                    update(patch) { Object.assign(mounted, patch); }
                });
                badge = mounted;
                return mounted;
            },
            openRevocablePage(spec) {
                const panel = { spec, revoked: false, revoke() { this.revoked = true; spec.onClose(); } };
                calls.pages.push(panel);
                return panel;
            },
            copy(url) { calls.copies.push(url); },
            openUrl(url) { calls.opened.push(url); },
            toast(message) { calls.toasts.push(message); }
        }
    };
    const plugin = registerGhosted(host, { enabled: true, ...options });
    insert("meta", "me", { id: userId });
    return {
        plugin, calls,
        get badge() { return badge; },
        get page() { return calls.pages.at(-1); },
        refresh() { plugin.refresh(); },
        browse() { settings.ghostedOpen.onPress(); },
        get(name) { return values[name]; },
        set(name, value) {
            const spec = settings[name];
            if (spec.type === "select") assert.ok(spec.options.some(option => option.value === value));
            values[name] = value;
            spec.onChange();
        },
        hydrate(name, value) { values[name] = value; settings[name].onChange(); },
        owner(id) { insert("meta", "me", { id }); },
        switch(id, updateForeground = true) {
            if (updateForeground) activeUser = id;
            releaseAccount(id);
        },
        emit(event, payload) { listeners.get(gateway[event])(payload); },
        putChannel(channel = dmId, overrides = {}) {
            insert("channels", key("", channel), { id: channel, type: 1, recipients: [artist], last_message_id: initialMessage, ...overrides });
        },
        putMessage(channel = dmId, id = initialMessage, overrides = {}) {
            insert("messages", key(channel, id), { id, channel_id: channel, type: 0, author: artist, content: "Contenu à ne pas afficher", ...overrides });
        },
        holdRead() {
            let release;
            const wait = new Promise(resolve => { release = resolve; });
            delay = () => wait;
            return () => { delay = undefined; release(); };
        },
        unload() { unload(); }
    };
}

function button(panel, label) {
    return panel.spec.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
}

test("counts exact unanswered conversations and copies the selected message link without opening Discord", async t => {
    const f = fixture(t);
    f.putChannel();
    f.putMessage();
    f.putChannel(groupId, { type: 3, name: "Les amis", recipients: [artist] });
    f.putMessage(groupId);
    f.refresh();
    await setImmediate();
    assert.equal(f.badge.label, "MP sans réponse · 2");
    assert.equal(f.calls.opened.length, 0);
    f.badge.onPress();
    await setImmediate();
    const names = f.page.spec.sections.flatMap(section => section.title ?? []);
    assert.deepEqual(names, ["Alice", "Les amis"]);
    assert.ok(!JSON.stringify(f.page.spec.sections).includes("Contenu à ne pas afficher"));
    button(f.page, "Copier le lien du MP").onPress();
    await setImmediate();
    assert.deepEqual(f.calls.copies, [`https://discord.com/channels/@me/${dmId}`]);
    assert.deepEqual(f.calls.opened, []);
    assert.equal(f.page.revoked, false);
});

test("requires ownership, the exact latest cache row, matching author and visible messages", async t => {
    const f = fixture(t);
    f.putMessage();
    f.putChannel(dmId, { last_message_id: nextMessage });
    f.refresh();
    await setImmediate();
    assert.equal(f.badge, undefined);
    f.putMessage(dmId, nextMessage, { author: bot });
    f.emit("messageCreate", { channel_type: 1 });
    await setImmediate();
    assert.equal(f.badge, undefined);
    f.putMessage(dmId, nextMessage, { flags: 1 << 6 });
    f.emit("messageUpdate", { channel_type: 1 });
    await setImmediate();
    assert.equal(f.badge, undefined);
    f.putMessage(dmId, nextMessage);
    f.owner(otherAccount);
    f.browse();
    await setImmediate();
    assert.equal(f.page, undefined);
    assert.match(f.calls.toasts.at(-1), /cache du compte actif/);
});

test("does not count replies from the account, muted-by-rule groups or bots and honors time and ID filters", async t => {
    const f = fixture(t);
    f.putChannel();
    f.putMessage();
    f.putChannel(groupId, { type: 3, name: "Les amis", recipients: [artist] });
    f.putMessage(groupId, initialMessage, { author: { id: userId, username: "Moi" } });
    f.putChannel(botId, { recipients: [bot] });
    f.putMessage(botId, initialMessage, { author: bot });
    f.refresh();
    await setImmediate();
    assert.equal(f.badge.label, "MP sans réponse · 1");
    f.set("ghostedIgnoreBots", false);
    await setImmediate();
    assert.equal(f.badge.label, "MP sans réponse · 2");
    f.putMessage(groupId);
    f.emit("messageCreate", { channel_type: 3 });
    await setImmediate();
    assert.equal(f.badge.label, "MP sans réponse · 3");
    f.set("ghostedIgnoreGroupDms", true);
    await setImmediate();
    assert.equal(f.badge.label, "MP sans réponse · 2");
    f.set("ghostedExemptedChannels", dmId);
    await setImmediate();
    assert.equal(f.badge.label, "MP sans réponse · 1");
    f.set("ghostedMaxInactiveTimeMs", "3600000");
    await setImmediate();
    assert.equal(f.badge, undefined);
    f.set("ghostedExemptedChannels", "invalid");
    f.browse();
    assert.match(f.calls.toasts.at(-1), /identifiants/);
});

test("encodes Classic durations as canonical native strings and falls back for invalid stored values", async t => {
    const f = fixture(t, { maxInactiveTimeMs: 3600000 });
    f.putChannel();
    f.putMessage();
    assert.equal(f.get("ghostedMaxInactiveTimeMs"), "3600000");
    f.refresh();
    await setImmediate();
    assert.equal(f.badge, undefined);
    for (const invalid of [3600000, "03600000", "3600000.0", " 3600000", "3600010", "Infinity"]) {
        f.hydrate("ghostedMaxInactiveTimeMs", invalid);
        await setImmediate();
        assert.equal(f.badge.label, "MP sans réponse · 1");
    }
    f.set("ghostedMaxInactiveTimeMs", "86400000");
    await setImmediate();
    assert.equal(f.badge.label, "MP sans réponse · 1");
    f.set("ghostedMaxInactiveTimeMs", "3600000");
    await setImmediate();
    assert.equal(f.badge, undefined);
    assert.equal(fixture(t, { maxInactiveTimeMs: "3600000" }).get("ghostedMaxInactiveTimeMs"), "0");
    assert.equal(fixture(t, { maxInactiveTimeMs: 3600010 }).get("ghostedMaxInactiveTimeMs"), "0");
});

test("ignores the exact last message until a new message arrives, even after losing that cache row", async t => {
    const f = fixture(t);
    f.putChannel();
    f.putMessage();
    f.browse();
    await setImmediate();
    button(f.page, "Ignorer jusqu’au prochain message").onPress();
    await setImmediate();
    assert.equal(f.calls.opened.length, 0);
    assert.equal(f.calls.copies.length, 0);
    assert.equal(f.badge, undefined);
    f.putChannel(dmId, { last_message_id: nextMessage });
    f.emit("messageCreate", { channel_type: 1 });
    await setImmediate();
    assert.equal(f.badge, undefined);
    f.putChannel();
    f.emit("messageUpdate", { channel_type: 1 });
    await setImmediate();
    assert.equal(f.badge, undefined);
    f.putChannel(dmId, { last_message_id: nextMessage });
    f.putMessage(dmId, nextMessage);
    f.emit("messageCreate", { channel_type: 1 });
    await setImmediate();
    assert.equal(f.badge.label, "MP sans réponse · 1");
});

test("rechecks the selected row before copying and cancels pending actions upon account change", async t => {
    const f = fixture(t);
    f.putChannel();
    f.putMessage();
    f.browse();
    await setImmediate();
    f.putChannel(dmId, { last_message_id: nextMessage });
    f.putMessage(dmId, nextMessage);
    button(f.page, "Copier le lien du MP").onPress();
    await setImmediate();
    assert.equal(f.calls.opened.length, 0);
    assert.equal(f.calls.copies.length, 0);
    assert.match(f.calls.toasts.at(-1), /a changé/);
    const before = f.page;
    const release = f.holdRead();
    button(before, "Copier le lien du MP").onPress();
    f.switch(otherAccount, false);
    release();
    await setImmediate();
    assert.equal(before.revoked, true);
    assert.equal(f.badge, undefined);
    assert.equal(f.calls.opened.length, 0);
    assert.equal(f.calls.copies.length, 0);
    f.switch(otherAccount);
    f.owner(otherAccount);
    f.browse();
    await setImmediate();
    assert.notEqual(f.page, before);
    assert.equal(f.calls.opened.length, 0);
});

test("performs no background reads with the indicator off, and removes native controls on unload", async t => {
    const f = fixture(t, { enabled: false, showIndicator: false });
    f.putChannel();
    f.putMessage();
    f.refresh();
    f.browse();
    assert.equal(f.calls.reads.length, 0);
    f.set("ghostedEnabled", true);
    f.emit("messageCreate", { channel_type: 1 });
    await setImmediate();
    assert.equal(f.calls.reads.length, 0);
    f.plugin.buttons[0].onPress();
    await setImmediate();
    assert.equal(f.calls.reads.length, 1);
    assert.equal(f.badge, undefined);
    assert.ok(f.page);
    f.unload();
    assert.equal(f.page.revoked, true);
    button(f.page, "Copier le lien du MP").onPress();
    assert.equal(f.calls.reads.length, 1);
    assert.equal(fixture(t, { supported: false }).plugin, undefined);
});
