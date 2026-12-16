/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { registerEventLogsMembers } from "../event-logs-members.mts";
import { memberHistoryKey, memberHistoryLifetimeMs } from "../event-logs-members-archive.mts";
import { logCacheKey, messageLogCacheRetryMs } from "../message-log-cache-scope.mts";

const account = "123456789012345678";
const guild = "223456789012345678";
const channel = "323456789012345678";
const member = "423456789012345678";
const different = "523456789012345678";
const owner = "623456789012345678";
const role = "723456789012345678";
const initial = Date.parse("2026-12-12T10:00:00Z");
const tick = () => new Promise(resolve => setImmediate(resolve));
const copyTitle = "Copier l’identifiant d’un membre";
const exportTitle = "Exporter les arrivées et départs";
const savedTitle = "Historique enregistré des arrivées et départs";
const deleteTitle = "Effacer l’historique des arrivées et départs de ce serveur";
const clearFilterTitle = "Effacer les événements du filtre";

function fixture(t, { input = true, save = true, copy = false, history, accountId = account, guildId = guild, channelId = channel } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const inserts = {};
    for (const table of ["meta", "channels", "members", "guilds"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID");
        const put = db.prepare("INSERT OR REPLACE INTO " + table + " (k, v) VALUES (?, ?)");
        inserts[table] = (key, value) => put.run(key, Buffer.from(JSON.stringify(value)));
    }
    inserts.meta("me", { id: accountId });
    const setChannel = (patch = {}) => inserts.channels(logCacheKey(guildId, channelId), {
        id: channelId, guild_id: guildId, type: 0, permission_overwrites: [], ...patch
    });
    const setGuildRole = (permissions = "1024") => inserts.guilds(guildId.padStart(20, "0"), {
        id: guildId, owner_id: owner, roles: [{ id: guildId, permissions: "0" }, { id: role, permissions }]
    });
    setChannel();
    if (history || copy) {
        setGuildRole();
        inserts.members(logCacheKey(guildId, accountId), { user_id: accountId, guild_id: guildId, roles: [role] });
    }
    const currentPlace = { currentUserId: accountId, channelId, guildId };
    const gateway = { guildMemberAdd: {}, guildMemberRemove: {} };
    const observers = new Map(), pages = [], waits = [], prompts = [], reads = [], saves = [], toasts = [], writes = [], copied = [];
    const settings = { eventLogsMembersEnabled: false, eventLogsMembersRemember: false };
    let schema, changeAccount, unload, pauseChoice, nextChoice = 0, pauseRead, clock = initial;
    const host = {
        gateway,
        hook(signal, handler) {
            assert.deepEqual(Object.keys(handler), ["after"]);
            observers.set(signal, handler.after);
        },
        settings: { define(spec) { schema = spec; return settings; } },
        ...(history && { storage: {
            get(key) { return history.get(key); },
            set(key, value) { writes.push({ key, value }); history.set(key, value); },
            delete(key) { writes.push({ key }); history.delete(key); }
        } }),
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
            ...(copy && { copy(text) { copied.push(text); } }),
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
        module, currentPlace, pages, prompts, reads, waits, saves, toasts, writes, copied, tick, when, setChannel, setGuildRole,
        open() { schema.eventLogsMembersOpen.onPress(); },
        openSaved() { schema.eventLogsMembersOpenSaved.onPress(); },
        deleteSaved() { schema.eventLogsMembersDeleteSaved.onPress(); },
        remember(value = true) {
            settings.eventLogsMembersRemember = value;
            schema.eventLogsMembersRemember.onChange();
        },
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
            inserts.members(logCacheKey(guildId, id), { user: { id }, joined_at: joinedAt, ...patch });
        },
        remove(id = member) { db.prepare("DELETE FROM members WHERE k = ?").run(logCacheKey(guildId, id)); },
        notify(kind, patch = {}, ok = true) {
            const signal = kind === "joined" ? gateway.guildMemberAdd : gateway.guildMemberRemove;
            observers.get(signal)({ guild_id: guildId, user: { id: member, global_name: "Membre de test" }, joined_at: when(), ...patch }, ok);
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
    assert.equal(f.hasButton(copyTitle), false);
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

test("history needs a fresh opt-in and archives only the verified membership stamp", async t => {
    const history = new Map(), f = fixture(t, { history });
    const key = memberHistoryKey(account);
    f.enable();
    f.open();
    await tick();
    f.remember();
    f.notify("left");
    await tick();
    assert.deepEqual(f.writes, []);
    f.click("Arrêter et effacer");

    f.choose(1);
    f.open();
    await tick();
    f.notify("left");
    assert.equal(history.has(key), false);
    assert.match(f.prompts.at(-1).text, /24 h/);
    f.choose(0);
    f.open();
    await tick();
    f.advance(1000);
    f.add();
    const user = { id: member, global_name: "Membre de test" };
    f.notify("joined", { user, guild_id: different });
    f.notify("joined", { user, joined_at: new Date(initial).toISOString() });
    await tick();
    assert.deepEqual(f.writes, []);
    f.waits.at(-1).resolve();
    await tick();
    f.notify("joined", { user, content: "Contenu absent de l’archive" });
    await tick();
    const expected = { version: 1, accountId: account, guilds: [
        { guildId: guild, entries: [{ kind: "joined", id: member, at: initial + 1000, joinedAt: initial + 1000 }] }
    ] };
    assert.deepEqual(JSON.parse(history.get(key)), expected);
    f.click("Arrêter le suivi");
    assert.deepEqual(JSON.parse(history.get(key)), expected);

    const restarted = fixture(t, { history, channelId: different });
    restarted.advance(2000);
    restarted.openSaved();
    await tick();
    assert.equal(restarted.pages.at(-1).title, savedTitle);
    assert.deepEqual(restarted.entries().map(row => row.text), ["Membre " + member + "\n2026-12-12T10:00:01.000Z"]);
    const snapshot = await restarted.module.timeline(account);
    assert.deepEqual(snapshot.rows, [{ at: initial + 1000, title: "Arrivée confirmée", detail: "Membre " + member }]);
    restarted.click(exportTitle);
    await tick();
    assert.match(restarted.saves[0].text, new RegExp("Arrivée confirmée\\tMembre " + member));
    assert.doesNotMatch(restarted.saves[0].text, /Membre de test|Contenu absent/);
});

function historyDocument(guilds, accountId = account) {
    return JSON.stringify({ version: 1, accountId, guilds });
}

function savedGuild(guildId = guild, at = initial) {
    return { guildId, entries: [{ kind: "left", id: member, at }] };
}

test("the saved membership journal clears only its confirmed filter across all pages", async t => {
    const key = memberHistoryKey(account);
    const joins = Array.from({ length: 8 }, (_, index) => {
        const id = String(900000000000000000n + BigInt(index)), at = initial - 1000 - index;
        return { kind: "joined", id, at, joinedAt: at };
    });
    const otherJoin = { kind: "joined", id: different, at: initial - 2_000, joinedAt: initial - 2_000 };
    const departure = { kind: "left", id: joins[0].id, at: initial };
    const sibling = savedGuild(different);
    const original = historyDocument([{ guildId: guild, entries: [departure, ...joins, otherJoin] }, sibling]);
    const history = new Map([[key, original]]);
    const f = fixture(t, { history });
    f.enable();
    f.remember();
    f.open();
    await tick();
    assert.equal(f.hasButton(clearFilterTitle), false);
    f.openSaved();
    await tick();
    assert.equal(f.hasButton(clearFilterTitle), false);
    f.choose(1);
    f.click("Filtrer · Tous");
    await tick();
    f.searchInput().onSubmit("900000");
    await tick();
    assert.equal(f.entries().length, 6);
    assert.equal(f.hasButton("Plus anciens"), true);
    f.choose(0);
    f.click(clearFilterTitle);
    await tick();
    assert.match(f.prompts.at(-1).text, /8 événements de ce filtre/u);
    assert.deepEqual(JSON.parse(history.get(key)).guilds, [{ guildId: guild, entries: [departure, otherJoin] }, sibling]);
    assert.deepEqual(f.entries(), []);
    assert.equal(f.hasButton(deleteTitle), true);
    assert.equal(f.hasButton(clearFilterTitle), false);
    f.click("Effacer la recherche");
    await tick();
    assert.deepEqual(f.entries().map(row => row.title), ["Arrivée confirmée"]);

    f.advance(1000);
    f.notify("left");
    await tick();
    assert.equal(f.writes.length, 2, "recording still accepts subsequent verified events");
    assert.deepEqual(JSON.parse(history.get(key)).guilds, [{ guildId: guild, entries: [
        { kind: "left", id: member, at: initial + 1000 }, departure, otherJoin
    ] }, sibling]);
});

test("saved filter erasure is revoked by cancellation, stale pages, archive changes or lost access", async t => {
    const key = memberHistoryKey(account);
    const { entries } = savedGuild();
    const join = { kind: "joined", id: different, at: initial - 1000, joinedAt: initial - 1000 };
    const original = historyDocument([{ guildId: guild, entries: [...entries, join] }, savedGuild(different)]);
    for (const reason of ["cancel", "closed", "searched", "navigation", "account", "role", "concurrent archive"]) {
        await t.test(reason, async subtest => {
            const history = new Map([[key, original]]);
            const f = fixture(subtest, { history });
            f.openSaved();
            await tick();
            f.searchInput().onSubmit(member);
            await tick();
            assert.equal(f.entries().length, 1);
            const decision = Promise.withResolvers();
            f.deferChoice(decision.promise);
            f.click(clearFilterTitle);
            await tick();
            assert.match(f.prompts.at(-1).text, /l’événement de ce filtre/u);
            const replacement = historyDocument([{ guildId: guild, entries: [join] }, savedGuild(different)]);
            if (reason === "closed") f.pages.at(-1).onClose();
            else if (reason === "searched") {
                f.searchInput().onSubmit(different);
                await tick();
            } else if (reason === "navigation") f.currentPlace.channelId = different;
            else if (reason === "account") f.changeAccount(different);
            else if (reason === "role") f.setGuildRole("0");
            else if (reason === "concurrent archive") history.set(key, replacement);
            decision.resolve(reason === "cancel" ? 1 : 0);
            await tick();
            assert.deepEqual(f.writes, []);
            assert.equal(history.get(key), reason === "concurrent archive" ? replacement : original);
        });
    }
});

test("the member ID selector copies only one choice from the visible page and current search", async t => {
    const f = fixture(t, { copy: true });
    const id = index => String(900000000000000000n + BigInt(index));
    f.enable();
    f.open();
    await tick();
    assert.equal(f.hasButton(copyTitle), false);
    for (let index = 1; index <= 8; index++) {
        f.advance(1000);
        f.notify("left", { user: { id: id(index), username: "personne-" + index } });
        await tick();
    }
    f.click("Actualiser");
    f.choose(2);
    f.click(copyTitle);
    await tick();
    assert.equal(f.prompts.at(-1).title, copyTitle);
    assert.equal(f.prompts.at(-1).options.length, 7);
    assert.deepEqual(f.prompts.at(-1).options.slice(0, -1).map(label => label.split(" · ")[0]),
        ["personne-8", "personne-7", "personne-6", "personne-5", "personne-4", "personne-3"]);
    assert.deepEqual(f.copied, [id(6)]);

    f.click("Plus anciens");
    f.choose(1);
    f.click(copyTitle);
    await tick();
    assert.deepEqual(f.copied, [id(6), id(1)]);
    f.searchInput().onSubmit("personne-2");
    f.click(copyTitle);
    await tick();
    assert.equal(f.prompts.at(-1).options.length, 2);
    assert.deepEqual(f.copied, [id(6), id(1)]);
    f.choose(0);
    f.click(copyTitle);
    await tick();
    assert.deepEqual(f.copied, [id(6), id(1), id(2)]);
});

test("a saved member ID can only be copied from the exact archive while channel access is valid", async t => {
    const key = memberHistoryKey(account), original = historyDocument([savedGuild()]);
    const history = new Map([[key, original]]);
    const f = fixture(t, { history, copy: true });
    f.openSaved();
    await tick();
    f.click(copyTitle);
    await tick();
    assert.deepEqual(f.copied, [member]);
    assert.equal(history.get(key), original);

    const gate = Promise.withResolvers();
    f.deferChoice(gate.promise);
    f.click(copyTitle);
    await tick();
    f.setChannel({ permission_overwrites: [{ id: role, type: 0, allow: "0", deny: "1024" }] });
    gate.resolve(0);
    await tick();
    assert.deepEqual(f.copied, [member]);
    assert.equal(f.pages.at(-1).revoked, true);
    assert.equal(history.get(key), original);

    f.setChannel();
    f.openSaved();
    await tick();
    const replacement = Promise.withResolvers();
    f.deferChoice(replacement.promise);
    f.click(copyTitle);
    await tick();
    history.set(key, historyDocument([savedGuild(guild, initial + 1_000)]));
    replacement.resolve(0);
    await tick();
    assert.deepEqual(f.copied, [member]);
    assert.deepEqual(f.writes, []);
});

test("pending member ID choices expire with the live page, scope or rights", async t => {
    for (const reason of ["closed", "searched", "account", "channel", "role", "read pending", "stale row"]) {
        await t.test(reason, async subtest => {
            const f = fixture(subtest, { copy: true });
            f.enable();
            f.open();
            await tick();
            f.notify("left");
            await tick();
            f.click("Actualiser");
            const choice = Promise.withResolvers();
            f.deferChoice(choice.promise);
            f.click(copyTitle);
            f.click(copyTitle);
            await tick();
            assert.equal(f.prompts.filter(prompt => prompt.title === copyTitle).length, 1);
            if (reason === "closed") f.pages.at(-1).onClose();
            else if (reason === "searched") f.searchInput().onSubmit("autre");
            else if (reason === "account") f.changeAccount(different);
            else if (reason === "channel") f.currentPlace.channelId = different;
            else if (reason === "role") f.setGuildRole("0");
            else if (reason === "read pending") {
                const read = Promise.withResolvers();
                f.deferRead(read.promise);
                choice.resolve(0);
                await tick();
                f.changeAccount(different);
                read.resolve();
            } else {
                for (let index = 1; index <= 48; index++) {
                    f.advance(1000);
                    f.notify("left", { user: { id: String(900000000000000000n + BigInt(index)) } });
                    await tick();
                }
            }
            choice.resolve(0);
            await tick();
            assert.deepEqual(f.copied, []);
        });
    }
});

test("saved history is scoped to the selected cache owner, server and page", async t => {
    const key = memberHistoryKey(account);
    const original = historyDocument([savedGuild()]);
    const history = new Map([[key, original]]);
    const otherAccount = fixture(t, { history, accountId: different });
    const otherGuild = fixture(t, { history, guildId: different });
    otherAccount.openSaved();
    otherGuild.openSaved();
    await tick();
    assert.deepEqual(otherAccount.pages, []);
    assert.deepEqual(otherGuild.pages, []);

    const f = fixture(t, { history });
    f.openSaved();
    await tick();
    const page = f.pages.at(-1);
    const snapshot = await f.module.timeline(account);
    const exportGate = Promise.withResolvers();
    f.deferChoice(exportGate.promise);
    f.click(exportTitle);
    await tick();
    f.changeAccount(different);
    exportGate.resolve(0);
    await tick();
    assert.equal(page.revoked, true);
    assert.deepEqual(f.saves, []);
    assert.equal(snapshot.current(), false);
    assert.equal(history.get(key), original);

    f.changeAccount(account);
    f.openSaved();
    await tick();
    const deletionGate = Promise.withResolvers();
    f.deferChoice(deletionGate.promise);
    f.click(deleteTitle);
    await tick();
    f.pages.at(-1).onClose();
    deletionGate.resolve(0);
    await tick();
    assert.equal(history.get(key), original);
    f.replaceOwner(different);
    f.openSaved();
    await tick();
    assert.equal(f.pages.length, 2);
});

test("archive scope requires an effective visible role and revokes an open page if access is lost", async t => {
    const key = memberHistoryKey(account), original = historyDocument([savedGuild()]);
    const history = new Map([[key, original]]);
    const f = fixture(t, { history });
    f.setGuildRole("0");
    f.openSaved();
    await tick();
    assert.deepEqual(f.pages, []);
    f.setGuildRole();
    f.setChannel({ hidden: true });
    f.openSaved();
    await tick();
    assert.deepEqual(f.pages, []);
    f.setChannel();
    f.openSaved();
    await tick();
    const saved = f.pages.at(-1);
    const snapshot = await f.module.timeline(account);
    assert.equal(await snapshot.verify(), true);
    f.setChannel({ permission_overwrites: [{ id: role, type: 0, allow: "0", deny: "1024" }] });
    f.advance(5000);
    f.waits.at(-1).resolve();
    await tick();
    assert.equal(saved.revoked, true);
    assert.equal(await snapshot.verify(), false);
    assert.equal(history.get(key), original);

    f.setChannel();
    f.enable();
    f.remember();
    f.open();
    await tick();
    f.setGuildRole("0");
    f.advance(1000);
    f.notify("left", { user: { id: different } });
    await tick();
    f.click("Actualiser");
    assert.equal(f.entries()[0].title, "Départ ou retrait");
    assert.equal(history.get(key), original);
    assert.deepEqual(f.writes, []);
});

test("deletion rechecks the confirmation and the exact archive while keeping other servers", async t => {
    const key = memberHistoryKey(account);
    const sibling = savedGuild(different);
    const original = historyDocument([savedGuild(), sibling]);
    const history = new Map([[key, original]]);
    const f = fixture(t, { history });
    f.enable();
    f.remember();
    f.open();
    await tick();

    f.choose(1);
    f.deleteSaved();
    await tick();
    assert.equal(history.get(key), original);
    const gate = Promise.withResolvers();
    f.deferChoice(gate.promise);
    f.deleteSaved();
    await tick();
    const newer = historyDocument([savedGuild(guild, initial + 1000), sibling]);
    history.set(key, newer);
    gate.resolve(0);
    await tick();
    assert.equal(history.get(key), newer);
    assert.deepEqual(f.writes, []);

    f.choose(0);
    f.deleteSaved();
    await tick();
    const remaining = history.get(key);
    assert.deepEqual(JSON.parse(remaining).guilds, [sibling]);
    assert.equal(f.hasButton("Arrêter et effacer"), true);
    f.advance(2000);
    f.add();
    f.notify("joined");
    await tick();
    f.click("Actualiser");
    assert.equal(f.entries()[0].title, "Arrivée confirmée");
    assert.equal(history.get(key), remaining);
    assert.equal(f.writes.length, 1);
});

test("reopening removes expired stamps and each account keeps eight servers and 48 stamps per server", async t => {
    const key = memberHistoryKey(account);
    const recentlyExpired = { kind: "left", id: member, at: initial - memberHistoryLifetimeMs };
    const oldGuilds = Array.from({ length: 8 }, (_, index) =>
        savedGuild(String(700000000000000000n + BigInt(index)), initial - 1000 - index));
    oldGuilds[0].entries.push(recentlyExpired);
    const history = new Map([[key, historyDocument(oldGuilds)]]);
    const f = fixture(t, { history });
    f.enable();
    f.remember();
    f.open();
    await tick();
    assert.deepEqual(JSON.parse(history.get(key)).guilds[0].entries, oldGuilds[0].entries.slice(0, 1));
    for (let index = 1; index <= 50; index++) {
        f.advance(1000);
        f.notify("left", { user: { id: String(800000000000000000n + BigInt(index)) } });
        await tick();
    }
    const { guilds } = JSON.parse(history.get(key));
    assert.deepEqual(guilds.map(server => server.guildId), [guild, ...oldGuilds.slice(0, 7).map(server => server.guildId)]);
    assert.deepEqual(guilds[0].entries.map(({ id }) => id),
        Array.from({ length: 48 }, (_, index) => String(800000000000000050n - BigInt(index))));
    f.advance(memberHistoryLifetimeMs);
    f.openSaved();
    await tick();
    assert.equal(history.has(key), false);
    assert.equal(f.pages.length, 1);
});

test("malformed or foreign archive data fails closed without overwriting the record", async t => {
    const key = memberHistoryKey(account);
    const guildWithExtraField = savedGuild();
    guildWithExtraField.entries[0].content = "invalid";
    for (const original of [historyDocument([guildWithExtraField]), historyDocument([savedGuild()], different)]) {
        const history = new Map([[key, original]]);
        const f = fixture(t, { history });
        f.openSaved();
        await tick();
        assert.deepEqual(f.pages, []);
        f.enable();
        f.remember();
        f.open();
        await tick();
        f.notify("left");
        await tick();
        f.click("Actualiser");
        assert.equal(f.entries()[0].title, "Départ ou retrait");
        assert.equal(history.get(key), original);
        assert.deepEqual(f.writes, []);
    }
});
