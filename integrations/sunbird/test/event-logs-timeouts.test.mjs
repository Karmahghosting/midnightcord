/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { registerEventLogsTimeouts } from "../event-logs-timeouts.mts";
import { messageLogCacheRetryMs } from "../message-log-cache-scope.mts";

const account = "123456789012345678";
const guild = "223456789012345678";
const channel = "323456789012345678";
const other = "423456789012345678";
const startAt = Date.parse("2026-12-12T10:00:00Z");
const first = "2026-12-12T10:05:00.123400+00:00";
const second = "2026-12-12T10:15:00Z";
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(
        "CREATE TABLE meta(k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;"
        + "CREATE TABLE channels(k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;"
        + "CREATE TABLE members(k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;"
    );
    const put = {};
    for (const table of ["meta", "channels", "members"]) {
        const insert = db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)");
        put[table] = (id, value) => insert.run(id, Buffer.from(JSON.stringify(value)));
    }
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const queries = [], pages = [], toasts = [], questions = [], waits = [];
    const settings = {};
    const gateway = { guildMemberUpdate: {} };
    let schema, observe, switchAccount, unload, pauseSql, resumeRetry, pauseConsent;
    let clock = startAt;
    const host = {
        gateway,
        hook(signal, handler) {
            assert.equal(signal, gateway.guildMemberUpdate);
            assert.deepEqual(Object.keys(handler), ["after"]);
            observe = handler.after;
        },
        settings: { define(spec) {
            schema = spec;
            settings.eventLogsTimeoutsEnabled = spec.eventLogsTimeoutsEnabled.default;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            const rows = db.prepare(query).all(...args).map(row => ({ ...row }));
            queries.push({ args, rows });
            const gate = pauseSql;
            pauseSql = undefined;
            if (gate) await gate;
            return rows;
        } },
        sleep(ms) {
            if (ms === messageLogCacheRetryMs && resumeRetry) return resumeRetry();
            const timer = Promise.withResolvers();
            waits.push({ ms, ...timer });
            return timer.promise;
        },
        ui: {
            currentPlace: () => ({ ...place }),
            showSheet(sheet) { questions.push(sheet); return pauseConsent ?? Promise.resolve(0); },
            openRevocablePage(spec) {
                const shown = { ...spec, revoked: false };
                pages.push(shown);
                return { revoke() { shown.revoked = true; } };
            },
            toast(message) { toasts.push(message); }
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    const module = registerEventLogsTimeouts(host, () => clock);
    function owner(id = account) {
        put.meta("me", { id });
    }
    function member(until = null, fields = {}, id = account) {
        put.members(key(guild, id), {
            user_id: id, guild_id: guild, communication_disabled_until: until, nick: "never projected", ...fields
        });
    }
    function setChannel(fields = {}) {
        put.channels(key(guild, channel), { id: channel, guild_id: guild, type: 0, ...fields });
    }
    owner();
    setChannel();
    member();
    t.after(() => unload());
    return {
        module, schema, settings, pages, queries, questions, toasts, waits, owner, member, setChannel, place,
        tick: () => new Promise(resolve => setImmediate(resolve)),
        enable(value = true) { settings.eventLogsTimeoutsEnabled = value; schema.eventLogsTimeoutsEnabled.onChange(); },
        open() { schema.eventLogsTimeoutsOpen.onPress(); },
        event(until, fields = {}, ok = true) {
            observe({ guild_id: guild, user: { id: account }, communication_disabled_until: until, ...fields }, ok);
        },
        afterRetry(fn) { resumeRetry = fn; },
        setTime(time) { clock = time; },
        switchTo(id) { place.currentUserId = id; switchAccount(id); },
        pauseNextSql() { const gate = Promise.withResolvers(); pauseSql = gate.promise; return gate; },
        pauseApproval() { const gate = Promise.withResolvers(); pauseConsent = gate.promise; return gate; },
        last() { return pages.at(-1); },
        click(label) {
            const button = pages.at(-1).sections.flatMap(row => row.buttons ?? []).find(row => row.label === label);
            assert.ok(button, "Missing " + label);
            button.onPress();
        }
    };
}

test("requires explicit settings, consent and verified active account scope before opening a journal", async t => {
    const f = fixture(t);
    assert.equal(f.settings.eventLogsTimeoutsEnabled, false);
    f.open();
    f.event(first);
    await f.tick();
    assert.equal(f.queries.length, 0);
    assert.equal(f.pages.length, 0);
    f.enable();
    f.owner(other);
    f.open();
    await f.tick();
    assert.equal(f.questions.length, 0);
    f.owner();
    f.setChannel({ nsfw: true });
    f.open();
    await f.tick();
    assert.equal(f.questions.length, 0);
    f.setChannel();
    const gate = f.pauseApproval();
    f.open();
    await f.tick();
    assert.equal(f.questions.length, 1);
    gate.resolve(1);
    await f.tick();
    assert.equal(f.pages.length, 0);
});

test("records only verified changes of the active account and keeps member details out of the results", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await f.tick();
    assert.match(f.last().sections[0].text, /Aucun changement confirmé/);
    const openReads = f.queries.length;
    f.member(first);
    f.event(first, { user: { id: other } });
    f.event(first, { user_id: other });
    f.event(first, { guild_id: other });
    f.event(first, {}, false);
    f.event(undefined);
    await f.tick();
    assert.equal(f.queries.length, openReads);
    f.event(first);
    await f.tick();
    f.event(first);
    await f.tick();
    assert.equal(f.queries.length, openReads + 1);
    f.member(second);
    f.event(second, { user: undefined, user_id: account });
    await f.tick();
    f.member(null);
    f.event(null);
    await f.tick();
    f.click("Actualiser");
    assert.deepEqual(f.last().sections.slice(0, 3).map(row => row.title), [
        "Exclusion temporaire levée", "Échéance de l’exclusion modifiée", "Exclusion temporaire appliquée"
    ]);
    assert.doesNotMatch(JSON.stringify(f.last().sections), /never projected|123456789012345678/);
    assert.deepEqual(f.queries.at(-1).rows, [{ kind: "null", deadline: null }]);
});

test("uses a narrowly retried cache witness and abandons a read after an account switch", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await f.tick();
    let retries = 0;
    f.afterRetry(async () => { retries++; f.member(first); });
    f.event(first);
    await f.tick();
    assert.equal(retries, 1);
    f.click("Actualiser");
    assert.equal(f.last().sections[0].title, "Exclusion temporaire appliquée");
    const page = f.last();
    const pending = f.pauseNextSql();
    f.member(second);
    f.event(second);
    f.switchTo(other);
    pending.resolve();
    await f.tick();
    assert.equal(page.revoked, true);
    assert.equal(f.last(), page);
});

test("does not turn a natural expiry or a pre-existing exclusion into a new entry", async t => {
    const f = fixture(t);
    f.member(first);
    f.enable();
    f.open();
    await f.tick();
    assert.match(f.last().sections[0].text, /Aucun changement confirmé/);
    f.setTime(Date.parse(first) + 1);
    f.member(null);
    f.event(null);
    await f.tick();
    f.click("Actualiser");
    assert.match(f.last().sections[0].text, /Aucun changement confirmé/);
    const before = f.queries.length;
    for (const bad of ["2026-02-29T10:30:00Z", "2026-12-12T25:30:00Z", "2026-12-12T10:30:00Z\n", true]) f.event(bad);
    assert.equal(f.queries.length, before);
});

test("stale or conflicting member records never prove a timeout transition", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await f.tick();
    f.member(first, { user: { id: other } });
    f.afterRetry(async () => {});
    f.event(first);
    await f.tick();
    f.click("Actualiser");
    assert.match(f.last().sections[0].text, /Aucun changement confirmé/);
    f.member(first);
    f.event(first);
    await f.tick();
    f.click("Actualiser");
    assert.match(f.last().sections[0].text, /Aucun changement confirmé/);
});

test("paginates observed changes and expires the open native page on navigation", async t => {
    const f = fixture(t);
    f.enable();
    f.open();
    await f.tick();
    for (let index = 0; index < 7; index++) {
        const deadline = new Date(Date.parse(first) + index * 60_000).toISOString();
        f.member(deadline);
        f.event(deadline);
        await f.tick();
    }
    f.click("Actualiser");
    assert.equal(f.last().sections.filter(row => row.type === "text").length, 6);
    f.click("Plus anciens");
    assert.equal(f.last().sections[0].title, "Exclusion temporaire appliquée");
    f.click("Plus récents");
    const page = f.last();
    f.place.channelId = other;
    f.waits[0].resolve();
    await f.tick();
    assert.equal(page.revoked, true);
});
