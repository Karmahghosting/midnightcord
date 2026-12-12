/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerRecentDmSwitcher } from "../recent-dm-switcher.mts";

const account = "123456789012345679";
const foreign = "223456789012345679";
const first = "323456789012345679";
const second = "423456789012345680";
const unrelated = "523456789012345681";
const guild = "623456789012345682";
const prefix = "midnightcord.recent-dms.v1:";

function fixture(t, { enabled = true, amountOfUsers, observe = { channelId: first }, hold, initial = new Map(), shortcuts = false, rejectShortcut } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB);");
    const put = (table, key, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, Buffer.from(JSON.stringify(value)));
    const cacheKey = id => "0".repeat(20) + ":" + id.padStart(20, "0");
    const storeOwner = id => put("meta", "me", { id });
    const direct = (id, name, extra = {}) => put("channels", cacheKey(id),
        { id, type: 1, recipients: [{ id: foreign, username: name }], ...extra });
    const group = (id, name, extra = {}) => put("channels", cacheKey(id), { id, type: 3, name, ...extra });
    storeOwner(account);
    direct(first, "Lou");
    group(second, "Les ami·es");
    direct(unrelated, "Hors des consultations");

    const reads = [];
    const writes = [];
    const pages = [];
    const opened = [];
    const notices = [];
    const timers = [];
    const keys = [];
    const settings = {};
    let schema, switchAccount, unload;
    let time = 10_000;
    let place = { currentUserId: account, ...observe };
    const module = registerRecentDmSwitcher({
        settings: { define(spec) {
            schema = spec;
            for (const [key, entry] of Object.entries(spec)) settings[key] = entry.default;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            const bindings = { "?1": args[0], "?2": args[1] };
            reads.push({ account: args[0], candidates: JSON.parse(args[1]),
                plan: db.prepare("EXPLAIN QUERY PLAN " + query).all(bindings).map(row => row.detail) });
            const rows = db.prepare(query).all(bindings);
            if (hold) await hold();
            return rows;
        } },
        storage: {
            get(key) { return initial.get(key); },
            set(key, value) { writes.push({ key, value: [...value] }); initial.set(key, [...value]); }
        },
        ui: {
            currentPlace: () => ({ ...place }),
            supportsRevocablePageOnClose: true,
            ...(shortcuts && {
                addShortcut(spec) {
                    if (rejectShortcut?.(spec)) throw new Error("Shortcut unavailable");
                    const key = { ...spec, released: false };
                    keys.push(key);
                    return () => { key.released = true; };
                }
            }),
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false, revoke() { page.revoked = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            openUrl(url) { opened.push(url); },
            toast(text) { notices.push(text); }
        },
        sleep(delay) { return new Promise(resolve => timers.push({ delay, resolve })); },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled, amountOfUsers }, () => time);
    async function wake() {
        assert.equal(timers.length, 1);
        const timer = timers.shift();
        assert.equal(timer.delay, 3_000);
        timer.resolve();
        await setImmediate();
    }
    function button(label) {
        const match = pages.at(-1)?.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
        assert.ok(match, label);
        return match;
    }

    return {
        module, schema, switchAccount, unload, reads, writes, opened, pages, timers, notices, initial, keys,
        storeOwner, direct, group, wake, button,
        remove(id) { db.prepare("DELETE FROM channels WHERE k=?").run(cacheKey(id)); },
        setPlace(next) { place = next; },
        advance(ms) { time += ms; },
        setShortcuts(value) {
            settings.recentDmSwitcherShortcuts = value;
            schema.recentDmSwitcherShortcuts.onChange();
        },
        async key(shift = false) {
            const key = keys.find(input => !input.released && input.shift === shift);
            assert.ok(key);
            key.run();
            await setImmediate();
        },
        setEnabled(value) {
            settings.recentDmSwitcherEnabled = value;
            schema.recentDmSwitcherEnabled.onChange();
        },
        async browse(source = schema.recentDmSwitcherOpen) {
            source.onPress();
            await setImmediate();
            return pages.at(-1);
        },
        async press(label) {
            button(label).onPress();
            await setImmediate();
        },
        candidates() { return reads.map(row => row.candidates); },
        labels() { return pages.at(-1).sections.flatMap(section => section.buttons?.map(button => button.label) ?? []); }
    };
}

test("records only verified viewed DMs and groups in order and uses the Discord link after a fresh check", async t => {
    const f = fixture(t);
    f.module.refresh();
    await setImmediate();
    assert.deepEqual(f.writes, [{ key: prefix + account, value: [first] }]);
    await f.wake();
    assert.deepEqual(f.candidates(), [[first]], "an unchanged open DM does not need another query");
    f.setPlace({ currentUserId: account, channelId: second, guildId: null });
    await f.wake();
    f.setPlace({ currentUserId: account, channelId: unrelated, guildId: guild });
    await f.wake();
    assert.deepEqual(f.candidates(), [[first], [second]]);
    assert.deepEqual(f.initial.get(prefix + account), [second, first]);

    const page = await f.browse(f.module.buttons[0]);
    assert.deepEqual(f.labels(), ["Les ami·es", "Lou", "Effacer l’historique…"]);
    await f.press("Lou");
    assert.equal(page.revoked, true);
    assert.deepEqual(f.candidates(), [[first], [second], [second, first], [first]]);
    assert.deepEqual(f.opened, ["discord://-/channels/@me/" + first]);
    assert.ok(f.reads.every(({ plan }) => plan.some(node => /SEARCH channels USING INDEX/.test(node))));
    assert.ok(f.reads.every(({ candidates }) => !candidates.includes(unrelated)));
});

test("rejects foreign, hidden, mismatched and unavailable channel rows", async t => {
    for (const invalid of [{ guild_id: guild }, { type: 0 }, { deleted: true }, { flags: 1 << 17 }, { unavailable: true }, { id: unrelated }]) {
        const f = fixture(t);
        f.direct(first, "Non vérifié", invalid);
        f.module.refresh();
        await setImmediate();
        assert.deepEqual(f.writes, []);
        const page = await f.browse();
        assert.match(page.sections[0].text, /Aucune conversation récente vérifiée/);
        assert.deepEqual(f.opened, []);
    }

    const f = fixture(t);
    f.storeOwner(foreign);
    f.module.refresh();
    await setImmediate();
    await f.browse();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.pages, []);
    assert.match(f.notices.at(-1), /Impossible de vérifier/);
});

test("revalidates a closed conversation before opening it and drops stale callbacks across scope changes", async t => {
    const f = fixture(t, { observe: {}, initial: new Map([[prefix + account, [first, second]]]) });
    f.module.refresh();
    await setImmediate();
    const page = await f.browse();
    const old = f.button("Les ami·es");
    f.remove(first);
    await f.press("Lou");
    assert.match(f.notices.at(-1), /n’est plus disponible/);
    assert.deepEqual(f.opened, []);

    f.setPlace({ currentUserId: account, channelId: unrelated, guildId: guild });
    await f.wake();
    assert.ok(page.revoked);
    const requests = f.reads.length;
    old.onPress();
    assert.equal(f.reads.length, requests);
    f.setPlace({ currentUserId: foreign });
    f.storeOwner(foreign);
    f.switchAccount(foreign);
    await f.browse();
    assert.match(f.pages.at(-1).sections[0].text, /Aucune conversation/);
    assert.equal(f.initial.has(prefix + foreign), false);
});

test("the list limit and confirmed clear are local to the active account and disabling stops background work", async t => {
    const foreignHistory = [unrelated];
    const f = fixture(t, { enabled: false, amountOfUsers: 10, observe: {}, initial: new Map([
        [prefix + account, [first]], [prefix + foreign, foreignHistory]
    ]) });
    assert.equal(f.schema.recentDmSwitcherHistoryLimit.default, "10");
    assert.deepEqual(f.module.buttons, []);
    await f.browse();
    assert.deepEqual(f.reads, []);
    f.setEnabled(true);
    await setImmediate();
    await f.browse();
    await f.press("Effacer l’historique…");
    assert.deepEqual(f.writes, []);
    await f.press("Effacer l’historique");
    assert.deepEqual(f.writes, [{ key: prefix + account, value: [] }]);
    assert.deepEqual(f.initial.get(prefix + foreign), foreignHistory);
    f.setEnabled(false);
    f.setPlace({ currentUserId: account, channelId: second });
    const before = f.reads.length;
    await f.wake();
    assert.deepEqual(f.timers, []);
    assert.equal(f.reads.length, before);
});

test("retries a newly opened conversation once when its cache row arrives late", async t => {
    const f = fixture(t);
    f.remove(first);
    f.module.refresh();
    await setImmediate();
    assert.deepEqual(f.candidates(), [[first]]);
    assert.deepEqual(f.writes, []);
    f.direct(first, "Lou");
    await f.wake();
    assert.deepEqual(f.candidates(), [[first], [first]]);
    assert.deepEqual(f.initial.get(prefix + account), [first]);
    await f.wake();
    assert.deepEqual(f.candidates(), [[first], [first]]);
});

test("the native shortcuts are opt-in and cycle only verified saved DMs in both directions", async t => {
    const f = fixture(t, {
        shortcuts: true, observe: { channelId: guild, guildId: guild },
        initial: new Map([[prefix + account, [first, second, unrelated]]])
    });
    f.module.refresh();
    assert.equal(f.schema.recentDmSwitcherShortcuts.default, false);
    assert.deepEqual(f.keys, []);
    f.setShortcuts(true);
    assert.deepEqual(f.keys.map(({ key, ctrl, shift }) => ({ key, ctrl, shift })), [
        { key: "tab", ctrl: true, shift: false }, { key: "tab", ctrl: true, shift: true }
    ]);
    await f.key();
    f.setPlace({ currentUserId: account, channelId: first, guildId: null });
    await f.key();
    f.setPlace({ currentUserId: account, channelId: second, guildId: null });
    await f.key(true);
    assert.deepEqual(f.opened, [first, second, first].map(id => "discord://-/channels/@me/" + id));
    f.remove(first);
    await f.key(true);
    assert.equal(f.opened.at(-1), "discord://-/channels/@me/" + unrelated);
    assert.deepEqual(f.pages, []);
});

test("a fresh shortcut cycle uses the active DM and the latest MRU order after its window", async t => {
    const initial = new Map([[prefix + account, [first, second, unrelated]]]);
    const f = fixture(t, { shortcuts: true, initial, observe: { channelId: first } });
    f.setShortcuts(true);
    await f.key();
    assert.deepEqual(f.opened, ["discord://-/channels/@me/" + second]);
    f.advance(1_500);
    f.setPlace({ currentUserId: account, channelId: second, guildId: null });
    initial.set(prefix + account, [unrelated, first, second]);
    await f.key();
    assert.deepEqual(f.opened, [second, unrelated].map(id => "discord://-/channels/@me/" + id));
});

test("releasing an opt-in shortcut or switching accounts invalidates an in-flight lookup and stale callbacks", async t => {
    const gate = Promise.withResolvers();
    let holdLookup = true;
    const f = fixture(t, {
        shortcuts: true, observe: {},
        initial: new Map([[prefix + account, [first]], [prefix + foreign, [second]]]),
        hold: () => holdLookup ? gate.promise : undefined
    });
    f.setShortcuts(true);
    const old = f.keys[0];
    old.run();
    assert.equal(f.reads.length, 1);
    f.setShortcuts(false);
    assert.ok(f.keys.every(key => key.released));
    gate.resolve();
    holdLookup = false;
    await setImmediate();
    old.run();
    assert.deepEqual(f.opened, []);
    assert.equal(f.reads.length, 1);
    f.setPlace({ currentUserId: foreign });
    f.storeOwner(foreign);
    f.switchAccount(foreign);
    f.setShortcuts(true);
    await f.key();
    assert.deepEqual(f.opened, ["discord://-/channels/@me/" + second]);
    f.unload();
    assert.ok(f.keys.every(key => key.released));
});

test("a host without GPUI Tab support keeps its normal shortcuts and the native DM browser", async t => {
    const f = fixture(t, {
        shortcuts: true, observe: {}, rejectShortcut: spec => spec.shift,
        initial: new Map([[prefix + account, [first, second]]])
    });
    f.setShortcuts(true);
    assert.ok(f.keys[0].released);
    assert.match(f.notices.at(-1), /indisponible/);
    f.module.refresh();
    assert.equal(f.keys.length, 1);
    await f.browse();
    await f.press("Les ami·es");
    assert.deepEqual(f.opened, ["discord://-/channels/@me/" + second]);
    const absent = fixture(t);
    assert.equal(absent.schema.recentDmSwitcherShortcuts, undefined);
});

test("clears local IDs even when the last saved DM is no longer available", async t => {
    const f = fixture(t, { observe: {}, initial: new Map([[prefix + account, [first]]]) });
    f.remove(first);
    const page = await f.browse();
    assert.match(page.sections[0].text, /Aucune conversation récente vérifiée/);
    await f.press("Effacer l’historique…");
    await f.press("Effacer l’historique");
    assert.deepEqual(f.initial.get(prefix + account), []);
});

test("pending verification from a prior account cannot write history, show a page or dispatch a link", async t => {
    let finish;
    const f = fixture(t, { hold() {
        return new Promise(resolve => { finish = resolve; });
    } });
    f.module.refresh();
    await setImmediate();
    assert.equal(typeof finish, "function");
    f.setPlace({ currentUserId: foreign, channelId: first });
    f.storeOwner(foreign);
    f.switchAccount(foreign);
    finish();
    await setImmediate();
    assert.deepEqual(f.writes, []);

    const pending = f.browse();
    await setImmediate();
    f.unload();
    finish();
    await pending;
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.opened, []);

    let delay = false;
    const navigation = fixture(t, {
        observe: {}, initial: new Map([[prefix + account, [first]]]),
        hold() {
            if (delay) return new Promise(resolve => { finish = resolve; });
        }
    });
    const page = await navigation.browse();
    delay = true;
    navigation.button("Lou").onPress();
    navigation.setPlace({ currentUserId: account, channelId: unrelated, guildId: guild });
    finish();
    await setImmediate();
    assert.deepEqual(navigation.opened, []);
    page.revoke();
});
