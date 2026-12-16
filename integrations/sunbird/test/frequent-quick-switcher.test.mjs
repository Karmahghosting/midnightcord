/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerFrequentQuickSwitcher } from "../frequent-quick-switcher.mts";

const account = "123456789012345679";
const other = "223456789012345679";
const guild = "323456789012345679";
const general = "423456789012345679";
const news = "523456789012345679";
const hidden = "623456789012345679";
const dm = "723456789012345679";
const prefix = "midnightcord.frequent-quick-switcher.v1:";
const flush = () => setImmediate();

function fixture(t, { enabled = true, initial = new Map(), unsupported = false, rejectShortcut = false,
    initialChannel = null, clipboard = true, navigation = false } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB);"
        + " CREATE TABLE guilds(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE members(k TEXT PRIMARY KEY, v BLOB);");
    const put = (table, key, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, Buffer.from(JSON.stringify(value)));
    const pad = id => id.padStart(20, "0");
    const cacheKey = (guildId, channelId) => pad(guildId ?? "0") + ":" + pad(channelId);
    const storeOwner = id => put("meta", "me", { id });
    const text = (id, name, extra = {}) => put("channels", cacheKey(guild, id), {
        id, guild_id: guild, type: 0, name, permission_overwrites: [], ...extra
    });
    text(general, "Général");
    text(news, "Annonces", { type: 5 });
    text(hidden, "Masqué", { flags: 1 << 17 });
    put("channels", cacheKey(null, dm), { id: dm, type: 1, recipients: [{ id: other, username: "Sam" }] });
    put("guilds", pad(guild), { id: guild, name: "Atelier", owner_id: other, roles: [{ id: guild, permissions: "1024" }] });
    put("members", cacheKey(guild, account), { guild_id: guild, user_id: account, roles: [] });
    storeOwner(account);

    const opened = [], copied = [], pages = [], reads = [], writes = [], keys = [], timers = [], notices = [];
    let foreground = account;
    let place = { currentUserId: account, channelId: initialChannel, guildId: initialChannel === null ? null : guild };
    const settings = {};
    let schema, onSwitch, onUnload, hold, beforeRevoke;
    t.after(() => { onUnload?.(); db.close(); });

    const tool = registerFrequentQuickSwitcher({
        ...(unsupported ? {} : { discord: { foregroundUser: () => foreground } }),
        settings: { define(spec) {
            schema = spec;
            for (const [key, option] of Object.entries(spec)) settings[key] = option.default;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            assert.doesNotMatch(query, /(?:from|join)\s+messages\b/i);
            const binding = Object.fromEntries(args.map((arg, index) => ["?" + (index + 1), arg]));
            reads.push({ query, args });
            const rows = db.prepare(query).all(binding);
            if (hold) await hold(args);
            return rows;
        } },
        storage: {
            get(key) { return initial.get(key); },
            set(key, value) { writes.push({ key, value }); initial.set(key, value); }
        },
        ui: {
            currentPlace: () => ({ ...place }),
            supportsRevocablePageInput: true,
            supportsRevocablePageOnClose: true,
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false, revoke() {
                    page.revoked = true;
                    beforeRevoke?.();
                    spec.onClose();
                } };
                pages.push(page);
                return page;
            },
            addShortcut(spec) {
                if (rejectShortcut) throw new Error("Shortcut unavailable");
                const shortcut = { ...spec, removed: false };
                keys.push(shortcut);
                return () => { shortcut.removed = true; };
            },
            ...(navigation && { openUrl(url) { opened.push(url); } }),
            ...(clipboard && { copy(url) { copied.push(url); } }),
            toast(message) { notices.push(message); }
        },
        sleep(delay) { return new Promise(resolve => timers.push({ delay, resolve })); },
        onAccountSwitch(handler) { onSwitch = handler; },
        onUnload(handler) { onUnload = handler; }
    }, { enabled });

    return {
        tool, pages, reads, writes, opened, copied, keys, notices, text,
        move(channelId, guildId = guild) { place = { ...place, channelId, guildId }; },
        moveForeground(id) { foreground = id; },
        switchTo(id) { foreground = id; place = { currentUserId: id, channelId: null, guildId: null }; storeOwner(id); onSwitch?.(id); },
        set(key, value) { settings[key] = value; schema[key].onChange(); },
        browse() { schema.frequentQuickSwitcherOpen.onPress(); },
        onSqlHold(wait) { hold = wait; },
        beforeRevoke(hook) { beforeRevoke = hook; },
        async tick() {
            await flush();
            const timer = timers.shift();
            assert.ok(timer, "expected one sampler timer");
            assert.equal(timer.delay, 2_000);
            timer.resolve();
            await flush();
        }
    };
}

function buttons(page) { return page.sections.flatMap(section => section.buttons ?? []); }
function input(page) { return page.sections.find(section => section.type === "input"); }
function deny(id, f) {
    f.text(id, "Accès révoqué", { permission_overwrites: [{ id: account, type: 1, allow: "0", deny: "1024" }] });
}

test("the clipboard and a strict foreground API are required, and Ctrl+K needs a separate opt-in", async t => {
    const unsupported = fixture(t, { unsupported: true, initialChannel: general });
    assert.equal(unsupported.tool, undefined);
    assert.deepEqual(unsupported.keys, []);
    assert.deepEqual(unsupported.writes, []);
    const noClipboard = fixture(t, { clipboard: false });
    assert.equal(noClipboard.tool, undefined);
    assert.deepEqual(noClipboard.opened, []);

    const f = fixture(t, { enabled: false, initialChannel: general });
    assert.equal(f.tool.buttons.length, 0);
    f.set("frequentQuickSwitcherShortcut", true);
    assert.deepEqual(f.keys, []);
    f.set("frequentQuickSwitcherEnabled", true);
    await flush();
    assert.equal(f.tool.buttons.length, 1);
    assert.deepEqual(f.keys.map(({ key, ctrl }) => [key, ctrl]), [["k", true]]);
    f.keys[0].run();
    await flush();
    assert.equal(f.pages.length, 1);
    f.set("frequentQuickSwitcherShortcut", false);
    assert.equal(f.keys[0].removed, true);
    f.keys[0].run();
    await flush();
    assert.equal(f.pages.length, 1);
    f.set("frequentQuickSwitcherEnabled", false);
    assert.equal(f.pages[0].revoked, true);
});

test("only distinct verified visits count, and search can copy the chosen verified result", async t => {
    const f = fixture(t, { initialChannel: general });
    await flush();
    await f.tick();
    f.move(news);
    await f.tick();
    f.move(general);
    await f.tick();
    f.move(hidden);
    await f.tick();
    f.move(dm, null);
    await f.tick();

    assert.deepEqual(f.writes.map(write => write.key), Array(4).fill(prefix + account));
    assert.deepEqual(f.writes.at(-1).value, [[dm, null, 1], [general, guild, 2], [news, guild, 1]]);
    f.tool.buttons[0].onPress();
    await flush();
    assert.deepEqual(buttons(f.pages[0]).map(button => button.label),
        ["Copier le lien · #Général · Atelier", "Copier le lien · Sam", "Copier le lien · #Annonces · Atelier"]);
    const detached = buttons(f.pages[0])[2];
    input(f.pages[0]).onSubmit(" aNnOnCeS ");
    await flush();
    assert.equal(f.pages[0].revoked, true);
    assert.equal(input(f.pages[1]).initial, "aNnOnCeS");
    assert.deepEqual(buttons(f.pages[1]).map(button => button.label), ["Copier le lien · #Annonces · Atelier"]);
    detached.onPress();
    assert.deepEqual(f.copied, []);
    buttons(f.pages[1])[0].onPress();
    await flush();
    assert.equal(f.pages[1].revoked, true);
    assert.deepEqual(f.copied, [`https://discord.com/channels/${guild}/${news}`]);
    assert.deepEqual(f.opened, []);
    assert.equal(f.notices.at(-1), "Lien du salon copié.");
});

test("copies the current private channel with its canonical link through the clipboard", async t => {
    const f = fixture(t, { initial: new Map([[prefix + account, [[dm, null, 2]]]]) });
    f.move(dm, null);
    f.browse();
    await flush();
    assert.equal(buttons(f.pages[0])[0].label, "Copier le lien · Sam");
    buttons(f.pages[0])[0].onPress();
    await flush();
    assert.deepEqual(f.copied, [`https://discord.com/channels/@me/${dm}`]);
    assert.deepEqual(f.opened, []);
});

test("filters revoked, hidden and non-observed channels before returning at most twenty results", async t => {
    const saved = Array.from({ length: 28 }, (_, i) => [String(400_000_000_000_000_000n + BigInt(i)), guild, 50 - i]);
    const f = fixture(t, { initial: new Map([[prefix + account, saved]]) });
    for (const [index, [channelId]] of saved.entries()) f.text(channelId, "Projet " + index);
    deny(saved[0][0], f);
    f.text(saved[1][0], "Projet masqué", { flags: 1 << 17 });
    f.browse();
    await flush();
    const results = buttons(f.pages[0]);
    assert.equal(results.length, 20);
    assert.equal(results[0].label, "Copier le lien · #Projet 2 · Atelier");
    assert.equal(results.at(-1).label, "Copier le lien · #Projet 21 · Atelier");
    assert.equal(f.reads.some(query => query.args.includes(general)), false);
    assert.equal(f.reads.length <= 24, true);

    deny(saved[2][0], f);
    results[0].onPress();
    await flush();
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.opened, []);
    assert.match(f.notices.at(-1), /plus accessible/);
});

test("opens only explicitly selected and still verified Discord channels", async t => {
    const f = fixture(t, { navigation: true, initial: new Map([[prefix + account, [[news, guild, 2], [dm, null, 1]]]]) });
    f.browse();
    await flush();
    assert.deepEqual(buttons(f.pages[0]).map(button => button.label), [
        "Ouvrir · #Annonces · Atelier", "Copier le lien", "Ouvrir · Sam", "Copier le lien"
    ]);
    assert.deepEqual(f.opened, []);
    buttons(f.pages[0])[0].onPress();
    await flush();
    assert.equal(f.pages[0].revoked, true);
    assert.deepEqual(f.opened, [`discord://-/channels/${guild}/${news}`]);
    assert.deepEqual(f.copied, []);

    f.browse();
    await flush();
    buttons(f.pages[1])[2].onPress();
    await flush();
    assert.deepEqual(f.opened, [`discord://-/channels/${guild}/${news}`, `discord://-/channels/@me/${dm}`]);

    f.browse();
    await flush();
    deny(news, f);
    buttons(f.pages[2])[0].onPress();
    await flush();
    assert.equal(f.opened.length, 2);
    assert.match(f.notices.at(-1), /plus accessible/);
});

test("a shortcut result cannot navigate after the page is revoked or the active account changes", async t => {
    const f = fixture(t, { navigation: true, initial: new Map([[prefix + account, [[news, guild, 2]]]]) });
    f.browse();
    await flush();
    let unblock;
    f.onSqlHold(() => new Promise(resolve => { unblock = resolve; }));
    buttons(f.pages[0])[0].onPress();
    await flush();
    f.pages[0].onClose();
    unblock();
    await flush();
    assert.deepEqual(f.opened, []);

    f.onSqlHold();
    f.browse();
    await flush();
    f.beforeRevoke(() => {
        f.switchTo(other);
        f.switchTo(account);
    });
    buttons(f.pages[1])[0].onPress();
    await flush();
    assert.deepEqual(f.opened, []);
});

test("account cache mismatch and guild permissions cannot create history entries", async t => {
    const f = fixture(t);
    f.move(general);
    deny(general, f);
    await f.tick();
    f.moveForeground(other);
    f.move(dm, null);
    await f.tick();
    assert.deepEqual(f.writes, []);

    f.moveForeground(account);
    f.move(news);
    await f.tick();
    assert.deepEqual(f.writes.at(-1).value, [[news, guild, 1]]);
});

test("late lookups, account changes and removed views cannot copy a link from a previous account", async t => {
    const f = fixture(t, { initial: new Map([[prefix + account, [[news, guild, 2]]]]) });
    let unblock;
    f.onSqlHold(() => new Promise(resolve => { unblock = resolve; }));
    f.browse();
    await flush();
    assert.equal(f.pages.length, 0);
    f.switchTo(other);
    unblock();
    await flush();
    assert.equal(f.pages.length, 0);

    f.onSqlHold(undefined);
    f.switchTo(account);
    f.browse();
    await flush();
    const old = buttons(f.pages[0])[0];
    f.onSqlHold(() => new Promise(resolve => { unblock = resolve; }));
    old.onPress();
    await flush();
    f.pages[0].onClose();
    unblock();
    await flush();
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.opened, []);

    f.onSqlHold(undefined);
    f.browse();
    await flush();
    f.beforeRevoke(() => {
        f.beforeRevoke(undefined);
        f.switchTo(other);
        f.switchTo(account);
    });
    buttons(f.pages[1])[0].onPress();
    await flush();
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.opened, []);
});

test("a malformed history is preserved and a refused shortcut leaves Ctrl+K alone", async t => {
    const malformed = new Map([[prefix + account, [[news, guild, 3], [news, guild, 2]]]]);
    const f = fixture(t, { initial: malformed, initialChannel: general, rejectShortcut: true });
    f.set("frequentQuickSwitcherShortcut", true);
    f.browse();
    await flush();
    assert.deepEqual(f.keys, []);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.pages, []);
    assert.ok(f.notices.some(notice => notice.includes("Ctrl+K est indisponible")));
});
