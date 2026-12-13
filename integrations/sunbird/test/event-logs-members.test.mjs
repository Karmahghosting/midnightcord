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
const exportTitle = "Exporter les arrivées et départs";

function fixture(t, { input = true, save = true } = {}) {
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
    const observers = new Map(), pages = [], waits = [], prompts = [], reads = [], saves = [], toasts = [];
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
            ...(input && { supportsRevocablePageInput: true }),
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
            },
            ...(save && {
                async offerFileDownload(file) {
                    saves.push({ filename: file.filename, text: new TextDecoder().decode(file.data) });
                    return "saved";
                }
            }),
            toast(message) { toasts.push(message); }
        }
    };
    const module = registerEventLogsMembers(host, () => clock);
    t.after(() => unload());
    const when = () => new Date(clock).toISOString();
    return {
        module, currentPlace, pages, prompts, reads, waits, saves, toasts, tick, when,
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
        searchInput() { return pages.at(-1).sections.find(section => section.type === "input"); },
        hasButton(label) {
            return pages.at(-1).sections.some(section => section.buttons?.some(button => button.label === label));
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

test("searches visible members and event names within the selected membership filter", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await tick();
    f.advance(1000);
    f.add();
    f.notify("joined", { user: { id: member, global_name: "Anaïs" } });
    await tick();
    f.advance(1000);
    f.notify("left", { user: { id: different, global_name: "Camille" } });
    await tick();
    f.click("Actualiser");
    const input = f.searchInput();
    input.onSubmit("ａｎａïＳ");
    assert.equal(f.entries().length, 1);
    assert.match(f.entries()[0].text, /^Anaïs/u);
    input.onSubmit("Camille");
    assert.match(f.entries()[0].text, /^Anaïs/u);

    f.choose(2);
    f.click("Filtrer · Tous");
    await tick();
    assert.deepEqual(f.entries(), []);
    assert.equal(f.searchInput().initial, "ａｎａïＳ");
    f.searchInput().onSubmit("Ｄépart");
    assert.equal(f.entries().length, 1);
    assert.match(f.entries()[0].text, /^Camille/u);
    f.searchInput().onSubmit("a\nb");
    f.searchInput().onSubmit("a".repeat(129));
    assert.deepEqual(f.toasts, ["Saisis une recherche sur une seule ligne.", "Saisis une recherche sur une seule ligne."]);
    assert.ok(f.hasButton("Effacer la recherche"));
    f.click("Effacer la recherche");
    assert.equal(f.searchInput().initial, "");
    assert.equal(f.entries().length, 1);
});

test("exports all filtered membership results with only the displayed names, times and event types", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await tick();
    const expected = [];
    for (let index = 0; index < 8; index++) {
        f.advance(1000);
        const label = `Camille ${index}`;
        expected.unshift(f.when() + "\tDépart ou retrait\t" + label);
        f.notify("left", { user: { id: String(623456789012345678n + BigInt(index)), global_name: label } });
        await tick();
    }
    f.advance(1000);
    f.add();
    f.notify("joined", { user: { id: member, global_name: "Camille arrivée" } });
    await tick();
    f.notify("left", { user: { id: different, global_name: "Alex" } });
    await tick();
    f.click("Actualiser");
    f.searchInput().onSubmit("camille");
    f.choose(2);
    f.click("Filtrer · Tous");
    await tick();
    assert.equal(f.entries().length, 6);
    f.click("Plus anciens");
    assert.equal(f.searchInput().initial, "camille");
    assert.equal(f.entries().length, 2);
    f.choose(0);
    f.click(exportTitle);
    await tick();
    assert.deepEqual(f.saves, [{ filename: "midnightcord_arrivees_departs_2026-12-12.txt", text: expected.join("\r\n") + "\r\n" }]);
    assert.deepEqual(f.reads.slice(-2).map(read => read.args), [
        [account, logCacheKey(guild, channel), channel, guild],
        [account, logCacheKey(guild, channel), channel, guild]
    ]);
});

test("does not export stale membership results or offer controls the host lacks", async t => {
    for (const [label, change, accepted] of [
        ["cancelled", () => {}, false],
        ["account switched", f => f.changeAccount(different), true],
        ["channel changed", f => { f.currentPlace.channelId = different; }, true],
        ["cache owner changed", f => f.replaceOwner(different), true],
        ["page closed", f => f.pages.at(-1).onClose(), true],
        ["search changed", f => f.searchInput().onSubmit("absent"), true],
        ["displayed entry evicted", async f => {
            for (let index = 0; index < 48; index++) {
                f.advance(1000);
                f.notify("left", { user: { id: String(623456789012345678n + BigInt(index)), global_name: "Membre" } });
                await tick();
            }
        }, true]
    ]) await t.test(label, async t => {
        const f = fixture(t);
        f.enable();
        f.open();
        await tick();
        f.notify("left");
        await tick();
        f.click("Actualiser");
        const gate = Promise.withResolvers();
        f.deferChoice(gate.promise);
        f.click(exportTitle);
        await tick();
        assert.equal(f.prompts.at(-1).title, exportTitle);
        await change(f);
        gate.resolve(accepted ? 0 : 1);
        await tick();
        assert.deepEqual(f.saves, []);
    });

    const f = fixture(t, { input: false, save: false });
    f.enable();
    f.open();
    await tick();
    f.notify("left");
    await tick();
    f.click("Actualiser");
    assert.equal(f.searchInput(), undefined);
    assert.equal(f.hasButton(exportTitle), false);
    assert.equal(f.entries().length, 1);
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

test("provides the timeline only with confirmed membership rows from the exact selected cache", async t => {
    const f = fixture(t);
    f.enable();
    assert.equal(await f.module.timeline(account), undefined);
    f.open();
    await tick();
    f.advance(1000);
    f.add();
    f.notify("joined");
    await tick();

    assert.equal(await f.module.timeline(different), undefined);
    const snapshot = await f.module.timeline(account);
    assert.deepEqual(snapshot.rows, [{ at: initial + 1000, title: "Arrivée confirmée", detail: "Membre de test" }]);
    assert.deepEqual(f.reads.at(-1).args, [account, logCacheKey(guild, channel), channel, guild]);
    assert.equal(await snapshot.verify(), true);
    f.replaceOwner(different);
    assert.equal(await snapshot.verify(), false);
    assert.equal(await f.module.timeline(account), undefined);
    f.currentPlace.channelId = different;
    assert.equal(snapshot.current(), false);
});
