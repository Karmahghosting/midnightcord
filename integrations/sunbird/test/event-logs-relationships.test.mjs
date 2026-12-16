/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerEventLogsRelationships } from "../event-logs-relationships.mts";

const owner = "123456789012345678";
const secondOwner = "223456789012345678";
const firstContact = "323456789012345678";
const secondContact = "423456789012345678";
const blocked = "523456789012345678";
const delayCache = 125;
const tick = () => new Promise(resolve => setImmediate(resolve));
const readSettings = /eventLogsRelationships/;
const clearFilterTitle = "Effacer les événements du filtre affiché";
const copyTitle = "Copier l’identifiant d’un contact";
const archiveKey = "midnightcord.event-logs-relationships.v1:" + owner;

function fixture(t, options = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v BLOB); CREATE TABLE relationships (k TEXT PRIMARY KEY, v BLOB);");
    const meta = db.prepare("INSERT OR REPLACE INTO meta VALUES ('me', ?);");
    const add = db.prepare("INSERT OR REPLACE INTO relationships VALUES (?, ?);");
    const del = db.prepare("DELETE FROM relationships WHERE k = ?;");
    const key = id => id.padStart(20, "0");
    const setCacheOwner = id => meta.run(Buffer.from(JSON.stringify({ id })));
    setCacheOwner(owner);
    const change = (id, type, field, rowKey = key(id)) => add.run(rowKey, Buffer.from(JSON.stringify({
        id, type, user: { id, global_name: field }
    })));
    const erase = (id, rowKey = key(id)) => del.run(rowKey);
    const states = {}, hooks = new Map(), pages = [], confirmations = [], sleeps = [], issues = [], queries = [], copies = [];
    let account = owner;
    let clock = Date.parse("2026-12-12T12:00:00Z");
    let installed, onSwitch, onUnload;
    let choose = async () => 0;
    let beforeQuery;
    const gateway = options.gateway ?? { relationshipAdd: "add", relationshipUpdate: "update", relationshipRemove: "remove" };
    const host = {
        gateway,
        ...(options.saved && { storage: {
            get: key => options.saved.get(key),
            set: (key, value) => options.saved.set(key, value),
            delete: key => options.saved.delete(key)
        } }),
        hook(signal, handler) { hooks.set(signal, handler); },
        settings: { define(schema) {
            installed = schema;
            for (const [field, value] of Object.entries(schema)) states[field] = value.default;
            return states;
        } },
        ui: {
            ...(options.revocable !== false && { supportsRevocablePageOnClose: true }),
            ...(options.copy !== false && { copy(text) { copies.push(text); } }),
            currentPlace() { return { currentUserId: account }; },
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false };
                pages.push(page);
                return { revoke() {
                    if (page.revoked) return;
                    page.revoked = true;
                    page.onClose();
                } };
            },
            async showSheet(spec) { confirmations.push(spec); return choose(spec); },
            toast(text) { issues.push(text); }
        },
        stores: { async sql(query, ...args) {
            queries.push({ query, args });
            await beforeQuery?.(query, args);
            return db.prepare(query).all(Object.fromEntries(args.map((val, i) => [String(i + 1), val])));
        } },
        sleep(ms) {
            const deferred = Promise.withResolvers();
            sleeps.push({ ms, ...deferred });
            return deferred.promise;
        },
        onAccountSwitch(handler) { onSwitch = handler; },
        onUnload(handler) { onUnload = handler; }
    };
    const plugin = registerEventLogsRelationships(host, () => clock);
    return {
        plugin, confirmations, pages, hooks, sleeps, issues, queries, copies, change, erase, setCacheOwner,
        get schema() { return installed; },
        current() { return pages.at(-1); },
        show() { installed?.eventLogsRelationshipsOpen.onPress(); },
        enable(enabled = true) {
            states.eventLogsRelationshipsEnabled = enabled;
            installed.eventLogsRelationshipsEnabled.onChange();
        },
        keep(enabled = true) {
            states.eventLogsRelationshipsKeep = enabled;
            installed.eventLogsRelationshipsKeep.onChange();
        },
        decide(next) { choose = next; },
        delayQuery(next) { beforeQuery = next; },
        fire(name, payload, ok = true) { hooks.get(name)?.after(payload, ok); },
        switch(id, signal = true) { account = id; if (signal) onSwitch?.(account); },
        advance(ms) { clock += ms; },
        unload() { onUnload?.(); }
    };
}

function act(page, label) {
    const button = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
    assert.ok(button, "Missing action " + label);
    button.onPress();
}

function hasAction(page, label) {
    return page.sections.some(section => section.buttons?.some(button => button.label === label));
}

function statuses(page) {
    return page.sections.flatMap(section => section.type === "text" && section.title
        ? [{ status: section.title, text: section.text }] : []);
}

test("the opt-in Classic relationship history survives restart for only the verified account", async t => {
    const saved = new Map();
    const first = fixture(t, { saved });
    first.enable();
    assert.equal(first.schema.eventLogsRelationshipsKeep.default, false);
    first.keep();
    first.show();
    await tick();
    assert.match(first.confirmations[0].text, /stockage local Sunbird/);
    first.change(firstContact, 1, "Mina");
    first.fire("add", { id: firstContact, type: 1 });
    await tick();
    const key = "midnightcord.event-logs-relationships.v1:" + owner;
    assert.deepEqual(JSON.parse(saved.get(key)), {
        version: 1, account: owner,
        entries: [{ id: firstContact, at: Date.parse("2026-12-12T12:00:00Z"), type: 1, removed: false, name: "Mina" }]
    });
    first.unload();

    const reopened = fixture(t, { saved });
    reopened.enable();
    reopened.keep();
    reopened.show();
    await tick();
    assert.deepEqual(statuses(reopened.current()).map(row => row.status), ["Ami ajouté"]);
    const timeline = await reopened.plugin.timeline(owner);
    assert.deepEqual(timeline.rows.map(row => row.unread?.()), [false]);
    reopened.switch(secondOwner);
    reopened.setCacheOwner(secondOwner);
    reopened.show();
    await tick();
    assert.deepEqual(statuses(reopened.current()), []);
    assert.equal(saved.size, 1);
});

test("refreshing the saved archive rejects an unconfirmed clear and a cross-account confirmation", async t => {
    const saved = new Map();
    const f = fixture(t, { saved });
    f.enable();
    f.keep();
    f.show();
    await tick();
    f.change(firstContact, 3, "Mina");
    f.fire("add", { id: firstContact, type: 3 });
    await tick();
    f.decide(async () => 1);
    act(f.current(), "Effacer l’historique enregistré");
    await tick();
    assert.equal(saved.size, 1);
    const delayed = Promise.withResolvers();
    f.decide(() => delayed.promise);
    act(f.current(), "Effacer l’historique enregistré");
    await tick();
    f.switch(secondOwner);
    f.setCacheOwner(secondOwner);
    delayed.resolve(0);
    await tick();
    assert.equal(saved.size, 1);
    f.switch(owner);
    f.setCacheOwner(owner);
    f.decide(async () => 0);
    f.show();
    await tick();
    act(f.current(), "Effacer l’historique enregistré");
    await tick();
    assert.equal(saved.size, 0);
    assert.deepEqual(statuses(f.current()), []);
});

test("switches to in-memory capture if another session replaces the saved relationship log", async t => {
    const saved = new Map();
    const f = fixture(t, { saved });
    f.enable();
    f.keep();
    f.show();
    await tick();
    const key = "midnightcord.event-logs-relationships.v1:" + owner;
    const replacement = JSON.stringify({ version: 1, account: owner, entries: [] });
    saved.set(key, replacement);
    f.change(firstContact, 1, "Mina");
    f.fire("add", { id: firstContact, type: 1 });
    await tick();
    assert.equal(saved.get(key), replacement);
    assert.match(f.issues.at(-1), /Le suivi reste en mémoire/);
    act(f.current(), "Actualiser");
    await tick();
    assert.deepEqual(statuses(f.current()).map(row => row.status), ["Ami ajouté"]);
});

test("clears the reviewed relationship category across all pages while keeping later activity", async t => {
    const f = fixture(t);
    f.enable();
    f.show();
    await tick();
    f.change(blocked, 2, "Sacha");
    f.fire("add", { id: blocked, type: 2 });
    await tick();
    for (let index = 0; index < 8; index++) {
        f.advance(1000);
        const id = String(900000000000000000n + BigInt(index));
        f.change(id, 3, "Contact-" + index);
        f.fire("add", { id, type: 3 });
        await tick();
    }
    act(f.current(), "Actualiser");
    await tick();
    assert.equal(hasAction(f.current(), clearFilterTitle), false);
    act(f.current(), "Demandes d’ami");
    await tick();
    assert.equal(statuses(f.current()).length, 6);
    assert.equal(hasAction(f.current(), "Plus anciens"), true);
    const previous = await f.plugin.timeline(owner);
    const reply = Promise.withResolvers();
    f.decide(() => reply.promise);
    act(f.current(), clearFilterTitle);
    act(f.current(), clearFilterTitle);
    await tick();
    assert.equal(f.confirmations.filter(sheet => sheet.title === clearFilterTitle).length, 1);
    assert.match(f.confirmations.at(-1).text, /8 événements affichés/u);
    f.advance(1000);
    f.change(secondContact, 4, "Demande plus récente");
    f.fire("add", { id: secondContact, type: 4 });
    await tick();
    reply.resolve(0);
    await tick();
    assert.deepEqual(statuses(f.current()).map(row => row.status), ["Demande d’ami envoyée"]);
    assert.equal(await previous.verify(), false);
    assert.equal(previous.rows[0].unread(), false);
    assert.deepEqual((await f.plugin.timeline(owner)).rows.map(row => row.title), ["Demande d’ami envoyée", "Compte bloqué"]);
    act(f.current(), "Blocages");
    await tick();
    assert.deepEqual(statuses(f.current()).map(row => row.status), ["Compte bloqué"]);
});

test("a live relationship dismissal leaves the opted-in archive intact before and after the next confirmed event", async t => {
    const saved = new Map(), f = fixture(t, { saved });
    f.enable();
    f.keep();
    f.show();
    await tick();
    f.change(firstContact, 3, "Mina");
    f.fire("add", { id: firstContact, type: 3 });
    await tick();
    const original = saved.get(archiveKey);
    act(f.current(), "Demandes d’ami");
    await tick();
    act(f.current(), clearFilterTitle);
    await tick();
    assert.match(f.confirmations.at(-1).text, /l’événement affiché.*Effacer l’historique enregistré/u);
    assert.deepEqual(statuses(f.current()), []);
    assert.equal(await f.plugin.timeline(owner), undefined);
    assert.equal(saved.get(archiveKey), original);
    assert.equal(hasAction(f.current(), "Effacer l’historique enregistré"), true);
    f.advance(1000);
    f.change(blocked, 2, "Sacha");
    f.fire("add", { id: blocked, type: 2 });
    await tick();
    assert.deepEqual(JSON.parse(saved.get(archiveKey)).entries.map(row => row.id), [blocked, firstContact]);
    assert.deepEqual((await f.plugin.timeline(owner)).rows.map(row => row.title), ["Compte bloqué"]);
    f.unload();

    const restored = fixture(t, { saved });
    restored.enable();
    restored.keep();
    restored.advance(1000);
    restored.show();
    await tick();
    assert.deepEqual(statuses(restored.current()).map(row => row.status), ["Compte bloqué", "Demande d’ami reçue"]);
});

test("an unanswered relationship dismissal cannot outlive its approval, page, or exact cache account", async t => {
    for (const reason of ["cancel", "closed", "filter changed", "account switched", "cache owner changed"]) {
        await t.test(reason, async subtest => {
            const f = fixture(subtest);
            f.enable();
            f.show();
            await tick();
            f.change(firstContact, 3, "Mina");
            f.fire("add", { id: firstContact, type: 3 });
            await tick();
            act(f.current(), "Demandes d’ami");
            await tick();
            const choice = Promise.withResolvers();
            f.decide(() => choice.promise);
            act(f.current(), clearFilterTitle);
            await tick();
            const reviewing = f.current();
            if (reason === "closed") reviewing.onClose();
            else if (reason === "filter changed") {
                act(reviewing, "Toutes");
                await tick();
            } else if (reason === "account switched") { f.switch(secondOwner); f.switch(owner); }
            else if (reason === "cache owner changed") f.setCacheOwner(secondOwner);
            choice.resolve(reason === "cancel" ? 1 : 0);
            await tick();
            f.setCacheOwner(owner);
            if (reason === "account switched") assert.equal(await f.plugin.timeline(owner), undefined);
            else assert.deepEqual((await f.plugin.timeline(owner)).rows.map(row => row.title), ["Demande d’ami reçue"]);
        });
    }
});

test("the relationship copy selector offers at most the six rows on the current filtered page", async t => {
    const f = fixture(t);
    f.enable();
    f.show();
    await tick();
    f.change(blocked, 2, "Sacha");
    f.fire("add", { id: blocked, type: 2 });
    await tick();
    for (let index = 0; index < 8; index++) {
        f.advance(1000);
        const id = String(900000000000000000n + BigInt(index));
        f.change(id, 3, "Contact-" + index);
        f.fire("add", { id, type: 3 });
        await tick();
    }
    act(f.current(), "Demandes d’ami");
    await tick();
    assert.deepEqual(f.copies, []);
    f.decide(async () => 1);
    act(f.current(), copyTitle);
    await tick();
    const sheet = f.confirmations.at(-1);
    assert.equal(sheet.title, copyTitle);
    assert.deepEqual(sheet.options.slice(0, -1).map(label => label.split(" · ")[0]),
        ["Contact-7", "Contact-6", "Contact-5", "Contact-4", "Contact-3", "Contact-2"]);
    assert.equal(sheet.options.at(-1), "Annuler");
    assert.deepEqual(f.copies, ["900000000000000006"]);

    act(f.current(), "Plus anciens");
    await tick();
    act(f.current(), copyTitle);
    await tick();
    assert.deepEqual(f.confirmations.at(-1).options.slice(0, -1).map(label => label.split(" · ")[0]), ["Contact-1", "Contact-0"]);
    assert.deepEqual(f.copies, ["900000000000000006", "900000000000000000"]);

    const oldHost = fixture(t, { copy: false });
    oldHost.enable();
    oldHost.show();
    await tick();
    oldHost.change(firstContact, 1, "Mina");
    oldHost.fire("add", { id: firstContact, type: 1 });
    await tick();
    act(oldHost.current(), "Actualiser");
    await tick();
    assert.equal(statuses(oldHost.current()).length, 1);
    assert.equal(hasAction(oldHost.current(), copyTitle), false);
});

test("the relationship clipboard choice expires with its page, account, cache, journal or row", async t => {
    for (const reason of ["cancel", "closed", "filter changed", "account switched", "cache owner changed", "expired", "entry evicted"]) {
        await t.test(reason, async subtest => {
            const f = fixture(subtest);
            f.enable();
            f.show();
            await tick();
            f.change(firstContact, 3, "Mina");
            f.fire("add", { id: firstContact, type: 3 });
            await tick();
            act(f.current(), "Demandes d’ami");
            await tick();
            const choice = Promise.withResolvers();
            f.decide(() => choice.promise);
            const opening = f.current();
            act(opening, copyTitle);
            act(opening, copyTitle);
            await tick();
            assert.equal(f.confirmations.filter(sheet => sheet.title === copyTitle).length, 1);
            if (reason === "closed") opening.onClose();
            else if (reason === "filter changed") {
                act(opening, "Toutes");
                await tick();
            } else if (reason === "account switched") { f.switch(secondOwner); f.switch(owner); }
            else if (reason === "cache owner changed") f.setCacheOwner(secondOwner);
            else if (reason === "expired") f.advance(30 * 60_000);
            else if (reason === "entry evicted") {
                for (let index = 0; index < 48; index++) {
                    f.advance(1);
                    const id = String(900000000000000000n + BigInt(index));
                    f.change(id, 3, "Contact-" + index);
                    f.fire("add", { id, type: 3 });
                    await tick();
                }
            }
            choice.resolve(reason === "cancel" ? 1 : 0);
            await tick();
            assert.deepEqual(f.copies, []);
        });
    }
});

test("only the exact opted-in archive can supply a restored contact ID", async t => {
    const saved = new Map(), live = fixture(t, { saved });
    live.enable();
    live.keep();
    live.show();
    await tick();
    live.change(firstContact, 1, "Mina");
    live.fire("add", { id: firstContact, type: 1 });
    await tick();
    const original = saved.get(archiveKey);
    assert.equal(JSON.parse(original).entries[0].restored, undefined);
    live.unload();

    const restored = fixture(t, { saved });
    restored.enable();
    restored.keep();
    restored.show();
    await tick();
    act(restored.current(), copyTitle);
    await tick();
    assert.deepEqual(restored.copies, [firstContact]);
    assert.equal(saved.get(archiveKey), original);

    const choice = Promise.withResolvers();
    restored.decide(() => choice.promise);
    act(restored.current(), copyTitle);
    await tick();
    const replacement = JSON.stringify({ version: 1, account: owner, entries: [] });
    saved.set(archiveKey, replacement);
    choice.resolve(0);
    await tick();
    assert.deepEqual(restored.copies, [firstContact]);
    assert.equal(saved.get(archiveKey), replacement);

    restored.change(secondContact, 3, "Léon");
    restored.fire("add", { id: secondContact, type: 3 });
    await tick();
    act(restored.current(), "Actualiser");
    await tick();
    restored.decide(async () => 0);
    act(restored.current(), copyTitle);
    await tick();
    assert.deepEqual(restored.confirmations.at(-1).options.map(label => label.split(" · ")[0]), ["Léon", "Annuler"]);
    assert.deepEqual(restored.copies, [firstContact, secondContact]);
    assert.equal(saved.get(archiveKey), replacement);
});

test("EventLogs offers the native relationship journal only with required SDK capabilities", t => {
    const unavailable = fixture(t, { gateway: {} });
    const unrevocable = fixture(t, { revocable: false });
    assert.equal(unavailable.plugin, undefined);
    assert.equal(unrevocable.plugin, undefined);
    const f = fixture(t, { gateway: { relationshipAdd: "add" } });
    assert.deepEqual(Object.keys(f.schema).filter(name => readSettings.test(name)), [
        "eventLogsRelationshipsEnabled", "eventLogsRelationshipsOpen"
    ]);
    assert.equal(f.schema.eventLogsRelationshipsEnabled.default, false);
    assert.equal(f.plugin.buttons[0].label, f.schema.eventLogsRelationshipsOpen.title);
    f.fire("add", { id: firstContact, type: 1 });
    f.show();
    assert.equal(f.confirmations.length, 0);
    assert.equal(f.queries.length, 0);
});

test("the relationship journal uses both native entry points and requires affirmative consent", async t => {
    const f = fixture(t);
    f.enable();
    f.decide(async () => 1);
    f.plugin.buttons[0].onPress();
    await tick();
    assert.equal(f.confirmations[0].options[0], "Démarrer le journal");
    assert.equal(f.pages.length, 0);
    f.fire("add", { id: firstContact, type: 1 });
    assert.equal(f.queries.length, 1, "no relationship reads without consent");
    f.decide(async () => 0);
    f.show();
    await tick();
    assert.equal(f.current().title, "Journal de mes relations Discord");
    assert.deepEqual(statuses(f.current()), []);
    assert.equal(f.queries.length, 3);
});

test("the journal records verified Classic relationship types, including friend removal and unblock", async t => {
    const f = fixture(t);
    f.enable();
    f.change(firstContact, 1, "Mina");
    f.show();
    await tick();
    f.change(secondContact, 3, "Lucas");
    f.fire("add", { id: secondContact, type: 3 });
    await tick();
    f.advance(1_000);
    f.change(firstContact, 4, "Mina");
    f.fire("update", { id: firstContact, type: 4 });
    await tick();
    f.advance(1_000);
    f.change(firstContact, 1, "Mina");
    f.fire("update", { id: firstContact, type: 1 });
    await tick();
    f.advance(1_000);
    f.change(blocked, 2, "Sacha");
    f.fire("add", { id: blocked, type: 2 });
    await tick();
    f.advance(1_000);
    f.erase(blocked);
    f.fire("remove", { id: blocked, type: 2 });
    await tick();
    f.advance(1_000);
    f.erase(firstContact);
    f.fire("remove", { id: firstContact });
    await tick();
    act(f.current(), "Actualiser");
    await tick();
    assert.deepEqual(statuses(f.current()).map(x => x.status), [
        "Ami retiré", "Compte débloqué", "Compte bloqué", "Ami ajouté", "Demande d’ami envoyée", "Demande d’ami reçue"
    ]);
    assert.match(statuses(f.current())[0].text, /^Mina · 2026-12-12 12:00:05 UTC$/);
    act(f.current(), "Blocages");
    await tick();
    assert.deepEqual(statuses(f.current()).map(x => x.status), ["Compte débloqué", "Compte bloqué"]);
    assert.equal(f.confirmations.length, 1);
    assert.ok(f.queries.filter(q => q.args.length > 1).every(q => q.args[0] === owner));
});

test("only changes witnessed in the active account’s cache can enter the journal", async t => {
    const f = fixture(t);
    f.enable();
    f.change(firstContact, 1, "Mina");
    f.show();
    await tick();
    f.setCacheOwner(secondOwner);
    f.change(secondContact, 3, "Lucas");
    f.fire("add", { id: secondContact, type: 3 });
    await tick();
    const wrongOwner = f.sleeps.find(timer => timer.ms === delayCache);
    assert.ok(wrongOwner);
    wrongOwner.resolve();
    await tick();
    f.setCacheOwner(owner);
    f.fire("add", { id: owner, type: 1 });
    f.fire("add", { id: secondContact, type: 3, user: { id: firstContact } });
    f.fire("add", { id: secondContact, type: 3 }, false);
    f.change(secondContact, 3, "Lucas", secondContact);
    f.fire("add", { id: secondContact, type: 3 });
    await tick();
    f.sleeps.filter(timer => timer.ms === delayCache).at(-1).resolve();
    await tick();
    f.fire("remove", { id: firstContact, type: 1 });
    await tick();
    f.sleeps.filter(timer => timer.ms === delayCache).at(-1).resolve();
    await tick();
    act(f.current(), "Actualiser");
    await tick();
    assert.deepEqual(statuses(f.current()), []);
});

test("a delayed cache write is retried once and unchanged relationship types are not logged again", async t => {
    const f = fixture(t);
    f.enable();
    f.show();
    await tick();
    f.fire("add", { id: secondContact, type: 4 });
    await tick();
    f.change(secondContact, 4, "contact@example.com");
    f.sleeps.find(timer => timer.ms === delayCache).resolve();
    await tick();
    f.fire("update", { id: secondContact, type: 4 });
    await tick();
    act(f.current(), "Actualiser");
    await tick();
    assert.deepEqual(statuses(f.current()), [{
        status: "Demande d’ami envoyée", text: secondContact + " · 2026-12-12 12:00:00 UTC"
    }]);
});

test("closing an account clears private history, revokes the page and prevents late writes", async t => {
    const f = fixture(t);
    f.enable();
    f.show();
    await tick();
    const firstPage = f.current();
    const gate = Promise.withResolvers();
    f.delayQuery((_query, args) => args.length > 1 ? gate.promise : undefined);
    f.change(secondContact, 4, "Lucas");
    f.fire("add", { id: secondContact, type: 4 });
    await tick();
    f.switch(secondOwner);
    assert.equal(firstPage.revoked, true);
    f.setCacheOwner(secondOwner);
    gate.resolve();
    await tick();
    act(firstPage, "Actualiser");
    await tick();
    assert.equal(f.pages.length, 1);
    f.show();
    await tick();
    assert.deepEqual(statuses(f.current()), []);
    f.unload();
    assert.equal(f.current().revoked, true);
});

test("expiry and the settings switch stop and erase the journal", async t => {
    const f = fixture(t);
    f.enable();
    f.show();
    await tick();
    const firstPage = f.current();
    f.advance(30 * 60_000);
    f.sleeps.find(timer => timer.ms === 1_000).resolve();
    await tick();
    assert.equal(firstPage.revoked, true);
    f.show();
    await tick();
    const secondPage = f.current();
    assert.ok(secondPage !== firstPage);
    f.enable(false);
    assert.equal(secondPage.revoked, true);
    f.enable();
    f.show();
    await tick();
    act(f.current(), "Arrêter et effacer");
    assert.equal(f.current().revoked, true);
});

test("the unified timeline publishes confirmed relationship summaries only for the current cache owner", async t => {
    const f = fixture(t);
    f.enable();
    f.show();
    await tick();
    f.change(firstContact, 1, "Mina");
    f.fire("add", { id: firstContact, type: 1 });
    await tick();

    assert.equal(await f.plugin.timeline(secondOwner), undefined);
    const snapshot = await f.plugin.timeline(owner);
    assert.deepEqual(snapshot.rows.map(({ at, title, detail }) => ({ at, title, detail })), [{
        at: Date.parse("2026-12-12T12:00:00Z"), title: "Ami ajouté", detail: "Mina"
    }]);
    assert.equal(snapshot.rows[0].unread(), true);
    assert.equal(await snapshot.verify(), true);
    f.setCacheOwner(secondOwner);
    assert.equal(await snapshot.verify(), false);
    f.unload();
    assert.equal(snapshot.current(), false);
});
