/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { registerEventLogsMembers } from "../event-logs-members.mts";
import { logCacheKey, messageLogCacheRetryMs } from "../message-log-cache-scope.mts";

const account = "123456789012345678";
const guild = "223456789012345678";
const channel = "323456789012345678";
const member = "423456789012345678";
const different = "523456789012345678";
const initial = Date.parse("2026-12-12T10:00:00Z");
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const inserts = {};
    for (const table of ["meta", "channels", "members"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID");
        const put = db.prepare("INSERT OR REPLACE INTO " + table + " (k, v) VALUES (?, ?)");
        inserts[table] = (key, value) => put.run(key, Buffer.from(JSON.stringify(value)));
    }
    inserts.meta("me", { id: account });
    inserts.channels(logCacheKey(guild, channel), { id: channel, guild_id: guild, type: 0 });
    const currentPlace = { currentUserId: account, channelId: channel, guildId: guild };
    const gateway = { guildMemberAdd: {}, guildMemberRemove: {} };
    const observers = new Map(), pages = [], waits = [], prompts = [], reads = [];
    const settings = { eventLogsMembersEnabled: false };
    let schema, changeAccount, unload, pauseChoice, nextChoice = 0, pauseRead, clock = initial;
    const host = {
        gateway,
        hook(signal, handler) {
            assert.deepEqual(Object.keys(handler), ["after"]);
            observers.set(signal, handler.after);
        },
        settings: { define(spec) { schema = spec; return settings; } },
        stores: { async sql(query, ...args) {
            const rows = db.prepare(query).all(...args).map(row => ({ ...row }));
            reads.push({ rows, args });
            const gate = pauseRead;
            pauseRead = undefined;
            if (gate) await gate;
            return rows;
        } },
        sleep(ms) {
            const timer = Promise.withResolvers();
            waits.push({ ms, ...timer });
            return timer.promise;
        },
        onAccountSwitch(fn) { changeAccount = fn; },
        onUnload(fn) { unload = fn; },
        ui: {
            currentPlace: () => ({ ...currentPlace }),
            supportsRevocablePageOnClose: true,
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; page.onClose(); } };
            },
            showSheet(spec) {
                prompts.push(spec);
                const gate = pauseChoice;
                pauseChoice = undefined;
                return gate ?? Promise.resolve(nextChoice);
            }
        }
    };
    const module = registerEventLogsMembers(host, () => clock);
    t.after(() => unload());
    const when = () => new Date(clock).toISOString();
    return {
        module, currentPlace, pages, prompts, reads, waits, tick, when,
        open() { schema.eventLogsMembersOpen.onPress(); },
        enable(value = true) {
            settings.eventLogsMembersEnabled = value;
            schema.eventLogsMembersEnabled.onChange();
        },
        choose(value) { nextChoice = value; },
        deferChoice(promise) { pauseChoice = promise; },
        deferRead(promise) { pauseRead = promise; },
        advance(ms) { clock += ms; },
        replaceOwner(id) { inserts.meta("me", { id }); },
        changeAccount,
        add(id = member, joinedAt = when(), patch = {}) {
            inserts.members(logCacheKey(guild, id), { user: { id }, joined_at: joinedAt, ...patch });
        },
        remove(id = member) { db.prepare("DELETE FROM members WHERE k = ?").run(logCacheKey(guild, id)); },
        notify(kind, patch = {}, ok = true) {
            const signal = kind === "joined" ? gateway.guildMemberAdd : gateway.guildMemberRemove;
            observers.get(signal)({ guild_id: guild, user: { id: member, global_name: "Membre de test" }, joined_at: when(), ...patch }, ok);
        },
        click(label) {
            const button = pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        entries() { return pages.at(-1).sections.filter(section => section.type === "text" && section.title); }
    };
}

test("EventLogs collects current-server joins and departures only after native settings consent", async t => {
    const f = fixture(t);
    f.notify("left");
    f.open();
    await tick();
    assert.deepEqual(f.reads, []);
    f.enable();
    f.choose(1);
    f.open();
    await tick();
    assert.equal(f.prompts.length, 1);
    assert.equal(f.pages.length, 0);

    f.choose(0);
    f.module.buttons[0].onPress();
    await tick();
    assert.equal(f.pages.at(-1).title, "Journal des arrivées et départs");
    assert.deepEqual(f.entries(), []);
    f.advance(1000);
    f.add();
    f.notify("joined");
    await tick();
    f.click("Actualiser");
    assert.deepEqual(f.entries().map(row => row.title), ["Arrivée confirmée"]);
    assert.match(f.entries()[0].text, /^Membre de test/);
    assert.deepEqual(f.reads.at(-1).args, [account, logCacheKey(guild, channel), channel, guild, logCacheKey(guild, member), member]);
    f.notify("joined");
    await tick();

    f.advance(1000);
    f.remove();
    f.notify("left");
    await tick();
    f.click("Actualiser");
    assert.deepEqual(f.entries().map(row => row.title), ["Départ ou retrait", "Arrivée confirmée"]);

    f.choose(2);
    f.click("Filtrer · Tous");
    await tick();
    assert.deepEqual(f.entries().map(row => row.title), ["Départ ou retrait"]);
    const open = f.pages.at(-1);
    f.click("Arrêter et effacer");
    assert.equal(open.revoked, true);
    const count = f.reads.length;
    f.notify("left");
    assert.equal(f.reads.length, count);
});

test("existing memberships, failed dispatches and foreign guilds are ignored", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await tick();
    const count = f.reads.length;
    f.notify("joined", { joined_at: "2025-12-12T10:00:00Z" });
    f.notify("joined", { joined_at: "unparseable" });
    f.notify("joined", { joined_at: "2027-12-12T10:00:00Z" });
    f.notify("left", { guild_id: different });
    f.notify("left", { user: { id: "invalid" } });
    f.notify("left", {}, false);
    await tick();
    assert.equal(f.reads.length, count);
    f.click("Actualiser");
    assert.deepEqual(f.entries(), []);
    f.notify("left", { user: { id: account } });
    assert.equal(f.pages.at(-1).revoked, true);
});

test("a cache match must identify the exact member and join time, and delayed eviction is retried once", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await tick();
    f.advance(1000);
    f.add(member, f.when(), { user_id: different });
    f.notify("joined");
    await tick();
    assert.equal(f.waits.filter(timer => timer.ms === messageLogCacheRetryMs).length, 1);
    f.waits.at(-1).resolve();
    await tick();
    f.click("Actualiser");
    assert.deepEqual(f.entries(), []);
    f.notify("left", { user: { id: member, global_name: "hidden@example.invalid" } });
    await tick();
    f.remove();
    assert.equal(f.waits.at(-1).ms, messageLogCacheRetryMs);
    f.waits.at(-1).resolve();
    await tick();
    f.click("Actualiser");
    assert.deepEqual(f.entries().map(row => row.title), ["Départ ou retrait"]);
    assert.match(f.entries()[0].text, new RegExp("^Membre " + member));
    assert.doesNotMatch(f.entries()[0].text, /@/);
});

test("a departure supersedes an older pending join of the same member", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await tick();
    f.advance(1000);
    f.add();
    const gate = Promise.withResolvers();
    f.deferRead(gate.promise);
    f.notify("joined");
    f.advance(1000);
    f.remove();
    f.notify("left");
    await tick();
    gate.resolve();
    await tick();
    f.click("Actualiser");
    assert.deepEqual(f.entries().map(row => row.title), ["Départ ou retrait"]);
});

test("pending consent and cached confirmations cannot survive a scope change", async t => {
    const f = fixture(t);
    f.enable();
    const choice = Promise.withResolvers();
    f.deferChoice(choice.promise);
    f.open();
    await tick();
    f.currentPlace.channelId = different;
    choice.resolve(0);
    await tick();
    assert.deepEqual(f.pages, []);
    f.currentPlace.channelId = channel;
    f.open();
    await tick();
    f.advance(1000);
    f.add();
    const read = Promise.withResolvers();
    f.deferRead(read.promise);
    f.notify("joined");
    f.changeAccount(different);
    read.resolve();
    await tick();
    assert.equal(f.pages.at(-1).revoked, true);
    f.open();
    await tick();
    assert.equal(f.pages.length, 1);
});

test("the journal revokes its page when the cache owner changes or the session expires", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await tick();
    const original = f.pages.at(-1);
    f.replaceOwner(different);
    f.notify("left");
    await tick();
    assert.equal(original.revoked, true);

    f.replaceOwner(account);
    f.open();
    await tick();
    const page = f.pages.at(-1);
    assert.notEqual(page, original);
    f.advance(30 * 60_000);
    for (const timer of f.waits) timer.resolve();
    await tick();
    assert.equal(page.revoked, true);
});

test("the native page shows the most recent 48 entries in bounded pages", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await tick();
    for (let index = 1; index <= 50; index++) {
        f.advance(1000);
        const id = String(600000000000000000n + BigInt(index));
        f.notify("left", { user: { id, username: "personne-" + index } });
        await tick();
    }

    f.click("Actualiser");
    const first = f.pages.at(-1);
    const shown = f.entries().map(row => row.text.split("\n")[0]);
    assert.deepEqual(shown, Array.from({ length: 6 }, (_, index) => "personne-" + (50 - index)));
    for (let page = 1; page < 8; page++) {
        f.click("Plus anciens");
        shown.push(...f.entries().map(row => row.text.split("\n")[0]));
    }
    assert.deepEqual(shown, Array.from({ length: 48 }, (_, index) => "personne-" + (50 - index)));
    assert.equal(first.revoked, true);
    assert.ok(!f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).some(action => action.label === "Plus anciens"));
});

test("no settings are registered without both event types and revocable pages", () => {
    assert.equal(registerEventLogsMembers({ gateway: { guildMemberAdd: {} }, ui: {} }), undefined);
    assert.equal(registerEventLogsMembers({ gateway: { guildMemberAdd: {}, guildMemberRemove: {} }, ui: {} }), undefined);
});
