/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { SunbirdGifTeamsError } from "../gif-teams-client.mts";
import { createSunbirdNativeGifImport, createSunbirdNativeGifImportLedger } from "../gif-teams-native-import.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const viewerId = "A".repeat(24);
const peerId = "B".repeat(24);
const outsiderId = "C".repeat(24);
const teamId = "D".repeat(22);

function gif(name, memberId = peerId) {
    return {
        id: "A".repeat(43), memberId, displayName: "Prénom", title: "Titre", url: `https://tenor.com/view/${name}`,
        src: `https://media.tenor.com/${name}.gif`, width: 100, height: 100, format: 1
    };
}

function page(items, offset = 0, total = offset + items.length) {
    return { items, offset, total, nextOffset: offset + items.length < total ? offset + items.length : null };
}

async function drain() {
    for (let index = 0; index < 36; index++) await Promise.resolve();
}

function fixture({ items = [gif("first")], writer, addMany, cancellable, data = new Map(), missingViewer = false, getPage, afterStore, readFavorites } = {}) {
    const calls = [];
    const counts = [];
    const messages = [];
    const sleeps = [];
    let activeAccount = account;
    let permitted = true;
    let view = 1;
    let time = 0;
    const storage = {
        get: key => data.get(key),
        set(key, value) {
            data.set(key, structuredClone(value));
            afterStore?.(value);
        }
    };
    const ledger = createSunbirdNativeGifImportLedger(storage);
    const hostWriter = {
        ...(addMany && { async addManyForForeground(owner, batch) {
            assert.equal(this, hostWriter);
            assert.equal(owner, activeAccount);
            calls.push(["batch", owner, batch]);
            return addMany(batch, time);
        } }),
        ...(cancellable && { cancelPendingForForeground(owner) {
            assert.equal(this, hostWriter);
            calls.push(["cancel", owner]);
        } }),
        async addForForeground(owner, next) {
            assert.equal(this, hostWriter);
            assert.equal(owner, activeAccount);
            calls.push(["add", owner, next]);
            return writer ? writer(next, activeAccount) : "added";
        }
    };
    const controller = createSunbirdNativeGifImport({
        writer: hostWriter, ledger, currentAccount: () => activeAccount, currentView: () => view,
        ...(readFavorites && { reader: {
            async me() { calls.push(["owner", activeAccount]); return { id: activeAccount }; },
            async favoriteGifs() { calls.push(["favorites", activeAccount]); return readFavorites(); }
        } }),
        now: () => time,
        sleep: milliseconds => {
            const until = time + milliseconds;
            return new Promise(resolve => sleeps.push({ milliseconds, resolve() { time = Math.max(time, until); resolve(); } }));
        },
        report: message => messages.push(message), onAdded: count => counts.push(count)
    });
    const session = {
        accountId: account, teamId, viewerId, valid: () => permitted,
        async getTeam() {
            calls.push(["team", activeAccount]);
            const member = id => ({ id, mode: "manual", gifCount: 1, updatedAt: "2026-12-11T12:00:00.000Z" });
            return { id: teamId, members: (missingViewer ? [peerId] : [viewerId, peerId]).map(member) };
        },
        async getPage(offset, limit) { calls.push(["page", offset, limit]); return getPage ? getPage(offset) : page(items, offset); }
    };
    return {
        data, ledger, controller, session, calls, counts, messages, sleeps,
        writes: () => calls.filter(([kind]) => kind === "add"),
        batches: () => calls.filter(([kind]) => kind === "batch"),
        navigate() { view++; },
        switchTo: next => { activeAccount = next; }, revoke() { permitted = false; },
        stop() { controller.stop(); },
        start(accountId = account) { return controller.start({ ...session, accountId }); }
    };
}

test("lacks any import automation with the read-only capability or incomplete dependencies", () => {
    const unavailable = () => assert.fail("stock SDK must stay read-only");
    const ledger = createSunbirdNativeGifImportLedger({ get: unavailable, set: unavailable });
    assert.equal(createSunbirdNativeGifImport({ writer: {}, ledger, currentAccount: unavailable, sleep: unavailable }), undefined);
    assert.equal(createSunbirdNativeGifImport({ writer: { add: unavailable }, ledger, currentAccount: unavailable, sleep: unavailable }), undefined);
    assert.equal(createSunbirdNativeGifImport({ writer: { addManyForForeground: unavailable }, ledger, currentAccount: unavailable, sleep: unavailable }), undefined);
    assert.equal(createSunbirdNativeGifImport({ writer: { addForForeground: unavailable }, currentAccount: unavailable, sleep: unavailable }), undefined);
});

test("the foreground batch writer receives one normalized page, then waits 30 seconds before another automatic write", async t => {
    const items = Array.from({ length: 13 }, (_, index) => gif("page-" + index));
    const times = [];
    const saved = [];
    const f = fixture({
        getPage: offset => page(items.slice(offset, offset + 12), offset, items.length),
        afterStore: value => saved.push(value.entries.map(([, state]) => state)),
        addMany: (batch, time) => { times.push(time); return batch.map(() => "added"); }
    });
    t.after(f.stop);
    assert.ok(f.start());
    await drain();
    assert.deepEqual(f.batches(), [["batch", account, items.slice(0, 12).map(({ url, src, width, height, format }) =>
        ({ url, src, width, height, format }))]]);
    assert.deepEqual(saved, [Array(12).fill("reserved"), Array(12).fill("added")]);
    assert.deepEqual(f.counts, [12]);
    assert.equal(f.sleeps.at(-1).milliseconds, 30_000);
    f.sleeps.at(-1).resolve();
    await drain();
    assert.deepEqual(times, [0, 30_000]);
    assert.deepEqual(f.batches().map(call => call[2].length), [12, 1]);
    assert.deepEqual(f.counts, [12, 1]);
    assert.deepEqual(f.writes(), []);
    assert.doesNotMatch(JSON.stringify([...f.data.values()]), /tenor|Titre|Prénom|http/u);
    assert.equal(await f.controller.addOne(f.session, gif("manual")), "added");
    assert.equal(f.writes().length, 1);
    assert.equal(f.batches().length, 2);
});

test("batches skip unsafe, incomplete, duplicate, self, outsider and reserved GIFs, preserving individual acknowledgements", async t => {
    const [existing, accepted, refused, busy] = ["existing", "accepted", "refused", "busy"].map(name => gif(name));
    const pending = Promise.withResolvers();
    const f = fixture({
        items: [existing, accepted, refused, busy, existing, gif("self", viewerId), gif("outsider", outsiderId),
            { ...gif("no-preview"), src: "" }, { ...gif("missing-width"), width: 0 }, { ...gif("too-tall"), height: 16_385 },
            { ...gif("private"), url: "https://cdn.discordapp.com/attachments/1/2/no.gif?hm=fixture" }],
        writer: () => pending.promise,
        addMany: () => ["already-present", "added", "unsupported"]
    });
    t.after(f.stop);
    const manual = f.controller.addOne(f.session, busy);
    assert.ok(f.start());
    await drain();
    assert.deepEqual(f.batches().map(call => call[2].map(item => item.url)), [[existing.url, accepted.url, refused.url]]);
    assert.deepEqual(f.counts, [1]);
    assert.deepEqual(f.ledger.filterAutomatic(account, [existing, accepted, refused, busy]), [existing, refused]);
    assert.equal(f.controller.isEnabled(teamId), true);
    pending.resolve("added");
    assert.equal(await manual, "added");
});

test("a missing or malformed batch reply permits only one exact native readback and never a single-item fallback", async t => {
    const items = [gif("one"), gif("two"), gif("three")];
    for (const reply of [null, ["added"], ["added", "already-present", "added", "unsupported"], "timeout"]) {
        const f = fixture({
            items,
            addMany() {
                if (reply === "timeout") throw new Error("uncertain");
                return reply;
            },
            readFavorites: () => [items[0], gif("two-suffix")]
        });
        t.after(f.stop);
        assert.ok(f.start());
        await drain();
        assert.deepEqual(f.calls.filter(([kind]) => kind === "favorites"), [["favorites", account]]);
        assert.deepEqual([...f.data.values()][0].entries.map(([, state]) => state), ["added", "reserved", "reserved"]);
        assert.deepEqual(f.counts, []);
        assert.deepEqual(f.ledger.filterAutomatic(account, items), []);
        f.sleeps.at(-1).resolve();
        await drain();
        assert.equal(f.batches().length, 1);
        assert.deepEqual(f.writes(), []);
    }
});

test("a mixed acknowledgement counts only definite additions and keeps unreadable slots reserved", async t => {
    const items = ["ok", "known", "readback", "unknown", "rejected"].map(name => gif(name));
    const f = fixture({
        items,
        addMany: () => ["added", "already-present", null, "wrong-status", "unsupported"],
        readFavorites: () => [items[2]]
    });
    t.after(f.stop);
    assert.ok(f.start());
    await drain();
    assert.deepEqual(f.counts, [1]);
    assert.deepEqual(f.ledger.filterAutomatic(account, items), [items[1], items[4]]);
    assert.deepEqual([...f.data.values()][0].entries.map(([, state]) => state), ["added", "seen", "added", "reserved"]);
    assert.match(f.messages[0], /reprendront après vérification/);
});

test("no batch may leave after a view or session change, including during the storage reservation", async () => {
    for (const change of ["navigate", "revoke", "switch", "stop"]) {
        const items = [gif("one"), gif("two")];
        const f = fixture({
            items,
            addMany: () => ["added", "added"],
            afterStore(value) {
                if (!value.entries.length) return;
                if (change === "switch") f.switchTo(null);
                else f[change]();
            }
        });
        assert.ok(f.start());
        await drain();
        assert.deepEqual(f.batches(), []);
        assert.deepEqual(f.ledger.filterAutomatic(account, items), items);
        assert.deepEqual(f.counts, []);
        f.stop();
    }
});

test("pause, per-team stop and account changes cancel SDK work for the original account and retain uncertain receipts", async () => {
    for (const change of ["pause", "stop", "switch"]) {
        const pending = Promise.withResolvers();
        const f = fixture({ items: [gif("one"), gif("two")], addMany: () => pending.promise, cancellable: true });
        assert.ok(f.controller.start({ ...f.session, maySettleReceipt: () => true }));
        await drain();
        assert.equal(f.batches().length, 1);
        if (change === "pause") f.controller.pause();
        else if (change === "stop") f.controller.stop(teamId);
        else { f.switchTo(otherAccount); f.stop(); }
        f.stop();
        pending.reject(new Error("cancelled or dispatched"));
        await drain();
        assert.deepEqual(f.calls.filter(([kind]) => kind === "cancel"), [["cancel", account]]);
        assert.deepEqual([...f.data.values()][0].entries.map(([, state]) => state), ["reserved", "reserved"]);
        assert.deepEqual(f.counts, []);
        assert.deepEqual(f.writes(), []);
    }
});

test("a one-GIF import reserves against simultaneous manual clicks and automatic sharing", async t => {
    const pending = Promise.withResolvers();
    const shared = gif("one");
    const f = fixture({ items: [shared], writer: () => pending.promise, readFavorites: () => [shared] });
    t.after(f.stop);
    const first = f.controller.addOne(f.session, shared);
    assert.equal(await f.controller.addOne(f.session, shared), "reserved");
    assert.deepEqual(f.ledger.filterAutomatic(account, [shared]), []);
    assert.equal(f.start(), true);
    await drain();
    assert.equal(f.writes().length, 1);
    assert.deepEqual(f.calls.filter(([kind]) => kind === "favorites"), []);
    // A competing snapshot must not override this definitive acknowledgement.
    pending.resolve("already-present");
    assert.equal(await first, "already-present");
    assert.deepEqual(f.ledger.filterAutomatic(account, [shared]), [shared]);
    assert.deepEqual(f.counts, []);
});

test("only imports normalized GIFs from other verified members and confirms actual additions", async () => {
    const first = gif("ok");
    const signed = { ...gif("signed"), url: "https://cdn.discordapp.com/attachments/1/2/no.gif?hm=fixture" };
    const withoutPreview = { ...gif("page-only"), src: "" };
    const f = fixture({ items: [first, first, gif("self", viewerId), gif("other", outsiderId), signed, withoutPreview] });
    assert.deepEqual(f.calls, []);
    assert.equal(f.start(otherAccount), false);
    assert.equal(f.start(), true);
    await drain();
    assert.deepEqual(f.writes(), [["add", account, { url: first.url, src: first.src, width: 100, height: 100, format: 1 }]]);
    assert.deepEqual(f.counts, [1]);
    assert.deepEqual(f.ledger.filterAutomatic(account, [first, gif("own")]), [gif("own")]);
    assert.deepEqual(f.ledger.filterAutomatic(otherAccount, [first]), [first]);
    assert.doesNotMatch(JSON.stringify([...f.data.values()]), /tenor|Titre|Prénom|http/u);
    assert.equal(f.sleeps[0].milliseconds, 60_000);
    f.stop();

    const wrongTeam = fixture({ items: [first], missingViewer: true });
    assert.equal(wrongTeam.start(), true);
    await drain();
    assert.deepEqual(wrongTeam.calls, [["team", account]]);
    assert.equal(wrongTeam.controller.isEnabled(teamId), false);
});

test("confirmed additions and already-present favorites stay removed when the user deletes them", async () => {
    const incoming = [gif("added"), gif("existing")];
    const f = fixture({ items: incoming, writer: next => next.url.endsWith("existing") ? "already-present" : "added" });
    f.start();
    await drain();
    assert.equal(f.writes().length, 1);
    assert.equal(f.sleeps.at(-1).milliseconds, 30_000);
    f.sleeps.at(-1).resolve();
    await drain();
    assert.equal(f.writes().length, 2);
    assert.deepEqual(f.counts, [1]);
    assert.deepEqual(f.ledger.filterAutomatic(account, incoming), [incoming[1]]);
    f.stop();
    // Both GIFs have been removed from the client. A fresh worker still remembers their outcomes.
    const reopened = fixture({ data: f.data, items: incoming });
    reopened.start();
    await drain();
    assert.deepEqual(reopened.writes(), []);
    assert.deepEqual(reopened.counts, []);
    reopened.stop();
});

test("an unsupported writer stops once, leaves no reservation and never counts a write", async () => {
    const first = gif("available-later");
    const f = fixture({ items: [first, gif("other")], writer: () => "unsupported" });
    f.start();
    await drain();
    assert.equal(f.writes().length, 1);
    assert.deepEqual(f.counts, []);
    assert.deepEqual(f.messages, ["Cette version de Sunbird ne peut pas ajouter les GIF aux favoris Discord."]);
    assert.deepEqual(f.ledger.filterAutomatic(account, [first]), [first]);
    assert.equal(f.controller.isEnabled(teamId), false);
    assert.deepEqual(f.sleeps, []);
});

test("expiry during reservation leaves an unattempted GIF eligible for the next authorized worker", async () => {
    const first = gif("unattempted");
    const f = fixture({ items: [first], afterStore(value) {
        if (value.entries.some(([, status]) => status === "reserved")) f.revoke();
    } });
    f.start();
    await drain();
    assert.deepEqual(f.writes(), []);
    assert.deepEqual(f.ledger.filterAutomatic(account, [first]), [first]);
    const reopened = fixture({ data: f.data, items: [first] });
    reopened.start();
    await drain();
    assert.deepEqual(reopened.writes().map(call => call[2].url), [first.url]);
    reopened.stop();
});

test("an ambiguous failure reserves the GIF against both retry and outbound forwarding", async () => {
    const first = gif("maybe-written");
    const f = fixture({ items: [first], writer() { throw new Error("fixture-sensitive-error"); } });
    f.start();
    await drain();
    assert.equal(f.writes().length, 1);
    assert.deepEqual(f.counts, []);
    assert.deepEqual(f.messages, ["Impossible de confirmer l’ajout des GIF aux favoris Discord."]);
    assert.deepEqual(f.ledger.filterAutomatic(account, [first]), []);
    const retry = fixture({ data: f.data, items: [first] });
    retry.start();
    await drain();
    assert.deepEqual(retry.writes(), []);
    retry.stop();
});

test("a same-account native readback confirms an ambiguous GIF and lets the remaining import continue", async t => {
    const first = gif("confirmed-after-write");
    const next = gif("next");
    const f = fixture({
        items: [first, next],
        writer(item) {
            if (item.url === first.url) throw new Error("Unconfirmed fixture write");
            return "added";
        },
        readFavorites: () => [first]
    });
    t.after(f.stop);
    assert.equal(f.start(), true);
    await drain();
    assert.deepEqual(f.calls.filter(([kind]) => kind === "favorites"), [["favorites", account]]);
    assert.deepEqual(f.writes().map(call => call[2].url), [first.url]);
    assert.equal(f.sleeps.at(-1).milliseconds, 30_000);
    f.sleeps.at(-1).resolve();
    await drain();
    assert.deepEqual(f.writes().map(call => call[2].url), [first.url, next.url]);
    assert.deepEqual(f.counts, [1]);
    assert.deepEqual(f.messages, []);
    assert.deepEqual([...f.data.values()][0].entries.map(([, status]) => status), ["added", "added"]);
    assert.deepEqual(f.ledger.filterAutomatic(account, [first, next]), []);
    assert.equal(f.controller.isEnabled(teamId), true);
});

test("manual readback requires the exact URL and rejects an account switch while reading favorites", async () => {
    const first = gif("maybe-added");
    const later = Promise.withResolvers();
    const writer = () => Promise.reject(new Error("Unconfirmed fixture write"));
    const mismatch = fixture({ writer, readFavorites: () => [gif("maybe-added-suffix")] });
    await assert.rejects(mismatch.controller.addOne(mismatch.session, first));
    assert.equal(await mismatch.controller.addOne(mismatch.session, first), "reserved");
    assert.equal(mismatch.writes().length, 1);
    assert.deepEqual([...mismatch.data.values()][0].entries.map(([, status]) => status), ["reserved"]);

    const switched = fixture({ writer, readFavorites: () => later.promise });
    const pending = switched.controller.addOne(switched.session, first);
    await drain();
    assert.match(switched.calls.at(-1)[0], /^favorites$/u);
    switched.switchTo(otherAccount);
    later.resolve([first]);
    assert.equal(await pending, "stale");
    assert.deepEqual([...switched.data.values()][0].entries.map(([, status]) => status), ["reserved"]);

    const confirmed = fixture({ writer, readFavorites: () => [first] });
    assert.equal(await confirmed.controller.addOne(confirmed.session, first), "already-present");
    assert.deepEqual(confirmed.ledger.filterAutomatic(account, [first]), []);
});

test("a fresh worker settles persisted receipts from one native snapshot without replaying or counting them", async t => {
    const first = gif("known-after-switch");
    const second = gif("known-after-restart");
    const missing = gif("possibly-removed");
    const fresh = gif("fresh");
    const old = fixture({ writer: () => Promise.reject(new Error("Lost acknowledgement")) });
    for (const item of [first, second, missing]) await assert.rejects(old.controller.addOne(old.session, item));
    const retry = fixture({
        data: old.data,
        items: [first, second, missing, fresh],
        readFavorites: () => [first, second, { ...missing, url: gif("different-url").url }]
    });
    t.after(retry.stop);
    assert.equal(retry.start(otherAccount), false);
    assert.equal(retry.start(), true);
    await drain();
    assert.deepEqual(retry.calls.filter(([kind]) => kind === "favorites"), [["favorites", account]]);
    assert.deepEqual(retry.writes().map(call => call[2].url), [fresh.url]);
    assert.deepEqual(retry.counts, [1]);
    assert.deepEqual([...old.data.values()][0].entries.map(([, status]) => status), ["added", "added", "reserved", "added"]);
    assert.deepEqual(retry.ledger.filterAutomatic(account, [first, second, missing, fresh]), []);
    assert.deepEqual(retry.ledger.filterAutomatic(otherAccount, [first, second, missing, fresh]), [first, second, missing, fresh]);
    assert.equal(retry.controller.isEnabled(teamId), true);
});

test("a manual retry can confirm an earlier interrupted write without attempting it again", async () => {
    const shared = gif("interrupted");
    const acknowledgement = Promise.withResolvers();
    const previous = fixture({ writer: () => acknowledgement.promise });
    const interrupted = previous.controller.addOne(previous.session, shared);
    previous.switchTo(otherAccount);
    acknowledgement.resolve("added");
    assert.equal(await interrupted, "stale");
    assert.deepEqual([...previous.data.values()][0].entries.map(([, status]) => status), ["reserved"]);

    const retry = fixture({ data: previous.data, readFavorites: () => [shared] });
    assert.equal(await retry.controller.addOne(retry.session, shared), "already-present");
    assert.deepEqual(retry.writes(), []);
    assert.deepEqual(retry.counts, []);
    assert.deepEqual([...retry.data.values()][0].entries.map(([, status]) => status), ["added"]);
    assert.deepEqual(retry.ledger.filterAutomatic(account, [shared]), []);
});

test("lost authorization while confirming an earlier receipt prevents both settlement and fresh writes", async () => {
    const shared = gif("possibly-added");
    const old = fixture({ writer: () => Promise.reject(new Error("Lost acknowledgement")) });
    await assert.rejects(old.controller.addOne(old.session, shared));
    for (const stop of ["switch", "revoke", "stop"]) {
        const deferred = Promise.withResolvers();
        const retry = fixture({ data: old.data, items: [shared, gif("fresh")], readFavorites: () => deferred.promise });
        assert.equal(retry.start(), true);
        await drain();
        assert.deepEqual(retry.calls.at(-1), ["favorites", account]);
        if (stop === "switch") retry.switchTo(otherAccount);
        else if (stop === "revoke") retry.revoke();
        else retry.stop();
        deferred.resolve([shared]);
        await drain();
        assert.deepEqual(retry.writes(), []);
        assert.deepEqual(retry.counts, []);
        assert.deepEqual([...retry.data.values()][0].entries.map(([, status]) => status), ["reserved"]);
        assert.equal(retry.controller.isEnabled(teamId), false);
    }
});

test("a failed native readback retains the earlier receipt and lets new GIFs import", async t => {
    const shared = gif("possibly-added");
    const fresh = gif("fresh");
    const old = fixture({ writer: () => Promise.reject(new Error("Lost acknowledgement")) });
    await assert.rejects(old.controller.addOne(old.session, shared));
    const retry = fixture({
        data: old.data,
        items: [shared, fresh],
        readFavorites() { throw new Error("Unreadable native favorites"); }
    });
    t.after(retry.stop);
    assert.equal(retry.start(), true);
    await drain();
    assert.deepEqual(retry.writes().map(call => call[2].url), [fresh.url]);
    assert.deepEqual(retry.counts, [1]);
    assert.deepEqual([...retry.data.values()][0].entries.map(([, status]) => status), ["reserved", "added"]);
    assert.deepEqual(retry.messages, []);
});

test("transient page reads preserve the authorized cursor with a bounded delay and no duplicate native add", async () => {
    let remainingFailures = 4;
    const f = fixture({ getPage(offset) {
        if (offset === 1 && remainingFailures-- > 0) throw new SunbirdGifTeamsError("unavailable");
        return page([gif(`page-${offset}`)], offset, 2);
    } });
    assert.equal(f.start(), true);
    await drain();
    assert.deepEqual(f.writes().map(call => call[2].url), [gif("page-0").url]);
    for (const delay of [30_000, 60_000, 120_000, 240_000, 300_000]) {
        assert.equal(f.controller.isEnabled(teamId), true);
        assert.equal(f.sleeps.at(-1).milliseconds, delay);
        f.sleeps.at(-1).resolve();
        await drain();
    }
    assert.deepEqual(f.calls.filter(([kind]) => kind === "page").map(([, offset]) => offset), [0, 1, 1, 1, 1, 1]);
    assert.deepEqual(f.writes().map(call => call[2].url), [gif("page-0").url, gif("page-1").url]);
    assert.deepEqual(f.counts, [1, 1]);
    assert.deepEqual(f.messages, ["La lecture des GIF reçus reprendra automatiquement."]);
    assert.equal(f.sleeps.at(-1).milliseconds, 60_000);
    f.stop();
});

test("the same account, team and viewer resume the next page without restarting the collection", async () => {
    const f = fixture({ getPage: offset => page([gif(`page-${offset}`)], offset, 2) });
    assert.equal(f.start(), true);
    await drain();
    assert.deepEqual(f.writes().map(call => call[2].url), [gif("page-0").url]);

    const [paused] = f.controller.pause();
    assert.equal(paused.offset, 1);
    assert.equal(paused.total, 2);
    assert.equal(f.controller.start(f.session, paused), true);
    await drain();
    assert.equal(f.sleeps.at(-1).milliseconds, 30_000);
    f.sleeps.at(-1).resolve();
    await drain();
    assert.deepEqual(f.calls.filter(([kind]) => kind === "page").map(([, offset]) => offset), [0, 1]);
    assert.deepEqual(f.writes().map(call => call[2].url), [gif("page-0").url, gif("page-1").url]);
    f.stop();
});

test("definitive late outcomes settle only while the same parent association remains active", async () => {
    const first = gif("late-ack");
    for (const [result, preserved] of [["already-present", true], ["unsupported", true], ["added", false], ["already-present", false]]) {
        const acknowledgement = Promise.withResolvers();
        const f = fixture({ items: [first], writer: () => acknowledgement.promise });
        const sameAssociation = result !== "already-present" || preserved;
        f.controller.start({ ...f.session, maySettleReceipt: () => sameAssociation });
        await drain();
        assert.equal(f.writes().length, 1);
        assert.equal(f.controller.pause().length, 1);
        acknowledgement.resolve(result);
        await drain();
        assert.deepEqual(f.ledger.filterAutomatic(account, [first]), preserved ? [first] : []);
        assert.deepEqual(f.counts, []);
        assert.deepEqual(f.messages, []);
    }
});

test("ordinary read failures leave the other authorized teams available and 429 cools down the whole worker", async () => {
    const secondTeamId = "E".repeat(22);
    for (const code of ["unavailable", "rate_limited"]) {
        const f = fixture();
        const first = {
            ...f.session,
            async getTeam() { throw new SunbirdGifTeamsError(code); }
        };
        const second = {
            ...f.session,
            teamId: secondTeamId,
            async getTeam() { return { ...await f.session.getTeam(), id: secondTeamId }; },
            async getPage() { return page([gif("other-team")]); }
        };
        f.controller.start(first);
        await drain();
        f.controller.start(second);
        await drain();
        assert.deepEqual(f.writes(), []);
        assert.equal(f.sleeps.at(-1).milliseconds, code === "rate_limited" ? 60_000 : 5_000);
        f.sleeps.at(-1).resolve();
        await drain();
        if (code === "rate_limited" && !f.writes().length) {
            // A new 429 blocks all reads for another minute. Once the first team is
            // stopped, the existing consent of the other team still suffices.
            f.controller.stop(teamId);
            await drain();
            assert.equal(f.sleeps.at(-1).milliseconds, 60_000);
            f.sleeps.at(-1).resolve();
            await drain();
        }
        assert.deepEqual(f.writes().map(call => call[2].url), [gif("other-team").url]);
        assert.equal(f.controller.isEnabled(secondTeamId), true);
        f.stop();
    }
});

test("revocation during a retried GET prevents writes, while an ambiguous writer failure keeps its receipt", async () => {
    const deferred = Promise.withResolvers();
    let read = 0;
    const retried = fixture({ getPage() {
        if (++read === 1) throw new SunbirdGifTeamsError("rate_limited");
        return deferred.promise;
    } });
    retried.start();
    await drain();
    retried.sleeps.at(-1).resolve();
    await drain();
    retried.revoke();
    deferred.resolve(page([gif("stale")]));
    await drain();
    assert.equal(read, 2);
    assert.deepEqual(retried.writes(), []);
    assert.equal(retried.data.size, 0);
    assert.equal(retried.controller.isEnabled(teamId), false);

    const maybeWritten = gif("maybe-added");
    const f = fixture({ items: [maybeWritten], writer() { throw new SunbirdGifTeamsError("unavailable"); } });
    f.start();
    await drain();
    assert.equal(f.writes().length, 1);
    assert.deepEqual(f.ledger.filterAutomatic(account, [maybeWritten]), []);
    assert.equal(f.controller.isEnabled(teamId), false);
    assert.deepEqual(f.sleeps, []);
    assert.ok(f.start());
    await drain();
    assert.equal(f.writes().length, 1, "an ambiguous native write is never replayed");
    f.stop();
});

test("a definitive or malformed Teams read remains stopped rather than retrying", async () => {
    for (const code of ["unauthorized", "not_found", "invalid_response"]) {
        const f = fixture({ getPage() { throw new SunbirdGifTeamsError(code); } });
        f.start();
        await drain();
        assert.equal(f.controller.isEnabled(teamId), false);
        assert.deepEqual(f.sleeps, []);
        assert.deepEqual(f.writes(), []);
    }
});

test("expiry or foreground loss while loading a page prevents reservations and writes", async () => {
    for (const reason of ["expire", "switch"]) {
        const deferred = Promise.withResolvers();
        const f = fixture({ getPage: () => deferred.promise });
        f.start();
        await drain();
        if (reason === "expire") f.revoke();
        else f.switchTo(otherAccount);
        deferred.resolve(page([gif("stale")]));
        await drain();
        assert.deepEqual(f.writes(), []);
        assert.equal(f.data.size, 0);
        assert.deepEqual(f.messages, []);
    }
});

test("a late write result from the prior account cannot confirm or queue more writes", async () => {
    const deferred = Promise.withResolvers();
    const first = gif("pending");
    const f = fixture({ items: [first, gif("second")], writer: () => deferred.promise });
    f.start();
    await drain();
    assert.deepEqual(f.ledger.filterAutomatic(account, [first]), []);
    f.switchTo(otherAccount);
    f.stop();
    deferred.resolve("added");
    await drain();
    assert.equal(f.writes().length, 1);
    assert.deepEqual(f.counts, []);
    assert.deepEqual(f.messages, []);
    assert.deepEqual(f.ledger.filterAutomatic(otherAccount, [first]), [first]);
});

test("bounded paging advances and a corrupt receipt store never reaches the native writer", async () => {
    const f = fixture({ getPage: offset => page([gif(`page-${offset}`)], offset, 2) });
    f.start();
    await drain();
    assert.equal(f.sleeps[0].milliseconds, 30_000);
    f.sleeps[0].resolve();
    await drain();
    assert.deepEqual(f.writes().map(call => call[2].url), [gif("page-0").url, gif("page-1").url]);
    f.stop();
    const bad = fixture({ data: new Map([[`midnightcord.gifTeams.nativeImports.v1.${account}`, { version: 2 }]]) });
    bad.start();
    await drain();
    assert.deepEqual(bad.writes(), []);
    assert.match(bad.messages[0], /historique local des GIF reçus est invalide/u);
});

test("two approved teams rotate with independent cursors, native acknowledgements, and per-team stop", async () => {
    const shared = gif("in-both-teams");
    const secondTeamId = "E".repeat(22);
    const pending = new Map([
        [shared.url, Promise.withResolvers()],
        [gif("second-team-only").url, Promise.withResolvers()]
    ]);
    let inFlight = 0;
    const f = fixture({
        getPage: offset => page([offset ? gif("first-team-next-page") : shared], offset, 2),
        async writer(next) {
            inFlight++;
            assert.equal(inFlight, 1);
            try { return await (pending.get(next.url)?.promise ?? "added"); }
            finally { inFlight--; }
        }
    });
    const second = {
        ...f.session,
        teamId: secondTeamId,
        async getTeam() { return { ...await f.session.getTeam(), id: secondTeamId }; },
        async getPage(offset, limit) {
            f.calls.push(["second-page", offset, limit]);
            return page([shared, gif("second-team-only")], offset, 2);
        }
    };

    assert.equal(f.start(), true);
    await drain();
    assert.equal(f.controller.start(second), true);
    assert.equal(f.controller.start(second), false);
    assert.equal(f.controller.isEnabled(teamId), true);
    assert.equal(f.controller.isEnabled(secondTeamId), true);
    assert.deepEqual(f.writes().map(call => call[2].url), [shared.url]);
    assert.deepEqual(f.calls.filter(([kind]) => kind === "second-page"), []);
    pending.get(shared.url).resolve("added");
    await drain();
    assert.deepEqual(f.counts, [1]);
    assert.equal(f.sleeps.at(-1).milliseconds, 30_000);

    f.sleeps.at(-1).resolve();
    await drain();
    assert.deepEqual(f.calls.filter(([kind]) => kind === "page" || kind === "second-page"), [
        ["page", 0, 12], ["second-page", 0, 12]
    ]);
    assert.deepEqual(f.writes().map(call => call[2].url), [shared.url, gif("second-team-only").url]);
    pending.get(gif("second-team-only").url).resolve("added");
    await drain();
    assert.equal(f.sleeps.at(-1).milliseconds, 30_000);
    f.controller.stop(secondTeamId);
    assert.equal(f.controller.isEnabled(teamId), true);
    assert.equal(f.controller.isEnabled(secondTeamId), false);
    await drain();
    f.sleeps.at(-1).resolve();
    await drain();
    assert.deepEqual(f.calls.filter(([kind]) => kind === "page" || kind === "second-page"), [
        ["page", 0, 12], ["second-page", 0, 12], ["page", 1, 12]
    ]);
    assert.deepEqual(f.writes().map(call => call[2].url), [shared.url, gif("second-team-only").url, gif("first-team-next-page").url]);
    assert.deepEqual(f.counts, [1, 1, 1]);

    assert.equal(f.controller.start(second), true);
    f.revoke();
    assert.equal(f.controller.isEnabled(), false);
    await drain();
    f.sleeps.at(-1).resolve();
    await drain();
    assert.equal(f.writes().length, 3);
    f.stop();
});

test("an ambiguous native write keeps its receipt and resumes the same page after verified read access returns", async t => {
    const first = gif("unconfirmed");
    const next = gif("still-to-import");
    let available = false;
    const f = fixture({
        items: [first, next],
        writer(candidate) {
            if (candidate.url === first.url) throw new Error("Missing acknowledgement");
            return "added";
        },
        readFavorites() {
            if (!available) throw new Error("Native reader temporarily unavailable");
            // The first GIF may have been removed before this read.
            return [];
        }
    });
    t.after(f.stop);
    assert.ok(f.start());
    await drain();
    assert.equal(f.controller.isEnabled(teamId), true);
    assert.deepEqual(f.writes().map(call => call[2].url), [first.url]);
    assert.deepEqual(f.ledger.filterAutomatic(account, [first, next]), [next]);
    assert.match(f.messages[0], /reprendront après vérification/);
    const [paused] = f.controller.pause();
    assert.ok(f.controller.start(f.session, paused), "a renewed Teams session keeps the authorized recovery");
    await drain();
    assert.equal(f.sleeps.at(-1).milliseconds, 60_000);
    f.sleeps.at(-1).resolve();
    await drain();
    assert.equal(f.sleeps.at(-1).milliseconds, 120_000);
    assert.deepEqual(f.writes().map(call => call[2].url), [first.url]);
    available = true;
    f.sleeps.at(-1).resolve();
    await drain();
    assert.deepEqual(f.writes().map(call => call[2].url), [first.url, next.url]);
    assert.deepEqual(f.counts, [1]);
    assert.deepEqual(f.calls.filter(([kind]) => kind === "page").map(([, offset]) => offset), [0, 0, 0]);
    assert.deepEqual([...f.data.values()][0].entries.map(([, status]) => status), ["reserved", "added"]);
    assert.equal(f.controller.isEnabled(teamId), true);
});

test("repeat ambiguous writes stop before reserving every favorite when the writer is unhealthy", async t => {
    const items = ["first", "second", "third", "fourth"].map(name => gif(name));
    const f = fixture({ items, writer() { throw new Error("Missing acknowledgement"); }, readFavorites: () => [] });
    t.after(f.stop);
    assert.ok(f.start());
    await drain();
    for (const delay of [60_000, 120_000]) {
        assert.equal(f.controller.isEnabled(teamId), true);
        assert.equal(f.sleeps.at(-1).milliseconds, delay);
        f.sleeps.at(-1).resolve();
        await drain();
    }
    assert.equal(f.controller.isEnabled(teamId), false);
    assert.deepEqual(f.writes().map(call => call[2].url), items.slice(0, 3).map(item => item.url));
    assert.deepEqual(f.ledger.filterAutomatic(account, items), [items[3]]);
    assert.equal(f.messages.length, 2);
    assert.match(f.messages.at(-1), /Impossible de confirmer/);
});

test("revoking a team during the recovery read leaves its uncertain receipt unresolved", async t => {
    const shared = gif("scope-expired");
    const next = gif("later");
    const recoveryRead = Promise.withResolvers();
    let reads = 0;
    const f = fixture({
        items: [shared, next],
        writer() { throw new Error("Missing acknowledgement"); },
        readFavorites() { return ++reads === 1 ? [] : recoveryRead.promise; }
    });
    t.after(f.stop);
    assert.ok(f.start());
    await drain();
    f.sleeps.at(-1).resolve();
    await drain();
    assert.equal(reads, 2);
    f.revoke();
    recoveryRead.resolve([shared]);
    await drain();
    assert.equal(f.controller.isEnabled(teamId), false);
    assert.deepEqual(f.writes().map(call => call[2].url), [shared.url]);
    assert.deepEqual([...f.data.values()][0].entries.map(([, status]) => status), ["reserved"]);
});
