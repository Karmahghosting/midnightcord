/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createMessageLogArchive, messageLogArchiveLifetimeMs, messageLogArchiveMaxBytes } from "../message-logger-archive.mts";
import { parseMessageLoggerImport, parseMessageLoggerRestore } from "../message-logger-import.mts";

const scope = { accountId: "123456789012345678", guildId: "223456789012345678", channelId: "323456789012345678" };
const now = Date.parse("2026-12-12T10:00:00Z");
const event = { kind: "edit", messageId: "523456789012345678", timestamp: now - 1, before: "a", after: "b" };

function fixture() {
    const records = new Map(), reads = [], writes = [], deletes = [];
    let blockedDelete;
    const storage = {
        get(key) { reads.push(key); return records.get(key); },
        set(key, value) { writes.push(key); records.set(key, JSON.parse(JSON.stringify(value))); },
        keys() { return [...records.keys()]; },
        delete(key) {
            if (key === blockedDelete) throw new Error("storage write failed");
            deletes.push(key);
            records.delete(key);
        }
    };
    const openArchive = () => createMessageLogArchive(storage, text => text.replace(/SECRET/g, "[masqué]"));
    return { archive: openArchive(), openArchive, records, reads, writes, deletes, blockDelete(key) { blockedDelete = key; } };
}

test("keeps the approved safe event projection across an archive reload", () => {
    const { archive, openArchive, records } = fixture();
    const events = [
        { ...event, after: "SECRET", unexpected: "unrelated" },
        { ...event, kind: "delete", before: "corbeille", after: "unrelated" },
        { ...event, before: "x".repeat(4_001) },
        { ...event, messageId: event.messageId + "\n" },
        { ...event, timestamp: now + 1 }
    ];
    const snapshot = archive.prepare({ ...scope, token: "unrelated" }, events, now);
    assert.deepEqual(snapshot.scope, scope);
    assert.deepEqual(snapshot.entries, [
        { ...event, after: "[masqué]" },
        { kind: "delete", messageId: event.messageId, timestamp: event.timestamp, before: "corbeille" }
    ]);
    assert.equal(archive.save(snapshot, now), "saved");
    const data = [...records.values()][0];
    assert.doesNotMatch(JSON.stringify(data), /SECRET|unrelated/);
    assert.deepEqual(openArchive().open(scope, now), snapshot);
    assert.equal(events[0].after, "SECRET");
    assert.equal(archive.save({ ...snapshot, expiresAt: snapshot.expiresAt + 1 }, now), "invalid");
});

test("preserves proven author IDs alongside legacy entries and includes them in the erase comparison", () => {
    const { archive, records } = fixture();
    const authorId = "923456789012345678";
    const current = { ...event, authorId };
    const legacy = { ...event, messageId: "623456789012345678" };
    const snapshot = archive.prepare(scope, [current, { ...legacy, authorId: "invalid" }], now);
    assert.deepEqual(snapshot.entries, [current, legacy]);
    assert.equal(archive.save(snapshot, now), "saved");
    assert.deepEqual(archive.open(scope, now), snapshot);
    const [[key, stored]] = records;
    records.set(key, { ...stored, entries: [{ ...current, authorId: scope.accountId }, legacy] });
    assert.deepEqual(archive.eraseMessage(snapshot, current.messageId, now), { status: "changed" });
});

test("separates scopes and purges the expired payload only for the verified account", () => {
    const { archive, records, reads, deletes } = fixture();
    const otherAccount = { ...scope, accountId: "923456789012345678" };
    const otherChannel = { ...scope, channelId: "823456789012345678" };
    for (const selected of [scope, otherAccount, otherChannel]) {
        assert.equal(archive.save(archive.prepare(selected, [event], now), now), "saved");
    }
    reads.length = 0;
    assert.equal(archive.open({ ...scope, guildId: "723456789012345678" }, now), undefined);
    assert.equal(archive.open(scope, now - 1), undefined);
    assert.ok(reads.length && reads.every(key => !key.includes(otherAccount.accountId)));
    assert.equal(archive.erase(otherChannel), true);
    assert.equal(archive.erase(otherChannel), false);
    assert.ok(archive.open(scope, now + messageLogArchiveLifetimeMs - 1));
    assert.equal(archive.open(scope, now + messageLogArchiveLifetimeMs), undefined);
    assert.equal(records.size, 1);
    assert.equal(deletes.length, 2);
    assert.ok(deletes.every(key => !key.includes(otherAccount.accountId)));
    archive.pruneExpired(otherAccount.accountId, now + messageLogArchiveLifetimeMs);
    assert.equal(records.size, 0);
});

test("preflights every exact library copy and counts only confirmed local changes on a storage failure", () => {
    const { archive, records, writes, deletes, blockDelete } = fixture();
    const secondScope = { ...scope, channelId: "423456789012345678" };
    const nextVersion = { ...event, timestamp: now - 2, before: "previous" };
    const sibling = { ...event, messageId: "623456789012345678" };
    const first = archive.prepare(scope, [event, nextVersion, sibling], now);
    const second = archive.prepare(secondScope, [event], now);
    const invalid = archive.prepare(secondScope, [{ ...event, after: "changed" }], now);
    for (const snapshot of [first, second]) assert.equal(archive.save(snapshot, now), "saved");
    const initialWrites = writes.length;
    for (const selection of [
        [first, invalid], [first, first], [first, { ...second, scope: { ...secondScope, accountId: secondScope.channelId } }]
    ]) {
        const targets = selection.map(snapshot => ({ snapshot, messageIds: [event.messageId] }));
        assert.deepEqual(archive.eraseSelection(scope.accountId, targets, now), { status: "changed" });
        assert.equal(writes.length, initialWrites);
        assert.deepEqual(deletes, []);
    }
    blockDelete([...records.keys()][1]);
    const targets = [first, second].map(snapshot => ({ snapshot, messageIds: [event.messageId, event.messageId] }));
    assert.deepEqual(archive.eraseSelection(scope.accountId, targets, now), { status: "partial", count: 1 });
    assert.deepEqual(archive.open(scope, now).entries, [sibling]);
    assert.deepEqual(archive.open(secondScope, now), second);
    assert.deepEqual(archive.eraseSelection(scope.accountId, targets, now), { status: "changed" });
});

test("separates private copies from guild and other-account copies and round-trips the native export", () => {
    const { archive, records } = fixture();
    const privateScope = { ...scope, guildId: null };
    const otherScope = { ...privateScope, accountId: "923456789012345678" };
    for (const candidate of [scope, privateScope, otherScope]) {
        assert.equal(archive.save(archive.prepare(candidate, [event], now), now), "saved");
    }
    assert.equal(records.size, 3);
    const snapshot = archive.open(privateScope, now);
    assert.deepEqual(snapshot.scope, privateScope);
    const bytes = archive.exportSnapshot(snapshot, now);
    assert.deepEqual(parseMessageLoggerImport(bytes, privateScope, now, text => text), [{
        kind: "edit", timestamp: event.timestamp, before: "a", after: "b"
    }]);
    assert.equal(parseMessageLoggerImport(bytes, scope, now, text => text), undefined);
    assert.equal(parseMessageLoggerImport(bytes, otherScope, now, text => text), undefined);
    assert.deepEqual(archive.prepareEraseAccount(scope.accountId).erase(), { status: "erased", count: 2 });
    assert.deepEqual(archive.open(otherScope, now)?.scope, otherScope);
});

test("clears every physical local snapshot of one account without reading other accounts or settings", () => {
    const { archive, records, reads, deletes } = fixture();
    const otherChannel = { ...scope, channelId: "823456789012345678", guildId: "723456789012345678" };
    const otherAccount = { ...scope, accountId: "923456789012345678" };
    for (const selected of [scope, otherChannel, otherAccount]) {
        assert.equal(archive.save(archive.prepare(selected, [event], now), now), "saved");
    }
    const setting = `midnightcord.message-journal-exclusions.v1:${scope.accountId}:ignoreUsers`;
    const mismatched = `midnightcord.message-journal.v1:${scope.accountId}:${scope.guildId}:623456789012345678`;
    records.set(setting, "list");
    records.set(mismatched, archive.prepare(otherAccount, [event], now));
    const [, , otherKey] = records.keys();
    const other = records.get(otherKey);
    reads.length = 0;
    const approved = archive.prepareEraseAccount(scope.accountId);
    assert.equal(approved.count, 2);
    assert.equal(archive.prepareEraseAccount(scope.accountId + "\n"), undefined);
    assert.deepEqual(deletes, []);
    assert.deepEqual(approved.erase(), { status: "erased", count: 2 });
    assert.deepEqual(approved.erase(), { status: "changed" });
    assert.equal(records.get(otherKey), other);
    assert.equal(records.get(mismatched).scope.accountId, otherAccount.accountId);
    assert.equal(records.get(setting), "list");
    assert.equal(records.size, 3);
    assert.ok(reads.every(key => key.includes(scope.accountId) && key !== setting));
});

test("an account erase plan rejects concurrent copy changes before deleting and a failed delete can be retried", () => {
    const f = fixture();
    const { archive, records, deletes } = f;
    const otherChannel = { ...scope, channelId: "823456789012345678" };
    for (const selected of [scope, otherChannel]) assert.equal(archive.save(archive.prepare(selected, [event], now), now), "saved");
    const [[first, original], [second]] = records;
    const before = archive.prepareEraseAccount(scope.accountId);
    records.set(first, { ...original, entries: [{ ...event, before: "texte ajouté" }] });
    assert.deepEqual(before.erase(), { status: "changed" });
    assert.deepEqual(deletes, []);
    f.blockDelete(second);
    assert.deepEqual(archive.prepareEraseAccount(scope.accountId).erase(), { status: "partial", count: 1 });
    assert.equal(records.size, 1);
    assert.ok(records.has(second));
    f.blockDelete();
    assert.deepEqual(archive.prepareEraseAccount(scope.accountId).erase(), { status: "erased", count: 1 });
    assert.equal(records.size, 0);
});

test("bounds retained rows and UTF-8 bytes and allows replacing a scope at the limit", () => {
    const { archive } = fixture();
    const veryLarge = Array.from({ length: 80 }, () => ({ ...event, before: "😀".repeat(2_000), after: "é".repeat(4_000) }));
    const snapshot = archive.prepare(scope, veryLarge, now);
    assert.ok(snapshot.entries.length < 20 && snapshot.entries.length > 1);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= messageLogArchiveMaxBytes);
    assert.equal(archive.save(snapshot, now), "saved");
    const bytes = archive.exportSnapshot(snapshot, now);
    assert.ok(bytes.length <= messageLogArchiveMaxBytes + 64);
    assert.deepEqual(JSON.parse(Buffer.from(bytes).toString("utf8")).entries, snapshot.entries);
    const many = Array.from({ length: 81 }, () => event);
    assert.equal(archive.prepare(scope, many, now).entries.length, 80);

    for (let i = 0; i < 4; i++) {
        const selected = { ...scope, channelId: ("82345678901234567" + i) };
        assert.equal(archive.save(archive.prepare(selected, [event], now), now), i < 3 ? "saved" : "limit");
    }
    assert.equal(archive.save(archive.prepare(scope, [event], now), now), "saved");
    assert.deepEqual(archive.open(scope, now).entries, [event]);
});

test("exports a bounded, versioned UTF-8 snapshot without rewriting its storage or expiry", () => {
    const { archive, records } = fixture();
    const before = "Déjà vu 🪩\nSECRET";
    const source = [{ ...event, before }, { ...event, kind: "delete", before: "deuxième événement" }];
    const snapshot = archive.prepare(scope, source, now);
    assert.equal(archive.save(snapshot, now), "saved");
    const [[key, stored]] = records;
    const bytes = archive.exportSnapshot(snapshot, now + 500);
    assert.deepEqual(JSON.parse(Buffer.from(bytes).toString("utf8")), { format: "midnightcord.sunbird.message-journal", ...snapshot });
    assert.doesNotMatch(Buffer.from(bytes).toString("utf8"), /SECRET/);
    const original = Object.getOwnPropertyDescriptor(globalThis, "TextEncoder");
    try {
        Reflect.deleteProperty(globalThis, "TextEncoder");
        assert.deepEqual(archive.exportSnapshot(snapshot, now + 500), bytes);
    } finally {
        if (original) Object.defineProperty(globalThis, "TextEncoder", original);
    }
    assert.equal(archive.exportSnapshot(snapshot, snapshot.expiresAt), undefined);
    assert.equal(records.get(key), stored);
});

test("exports an exact message and every retained version without extending the copy’s lifetime", () => {
    const { archive, records, writes, deletes } = fixture();
    const revised = {
        ...event, timestamp: now - 2, before: "aussi SECRET", after: "suite", media: 3,
        attachments: [{ kind: "image", name: "capture.png", size: 24 }]
    };
    const removed = { kind: "delete", messageId: event.messageId, timestamp: now, before: revised.after };
    const sibling = { ...event, messageId: "623456789012345678", before: "hors sélection" };
    const snapshot = archive.prepare(scope, [event, sibling, revised, removed], now, 60 * 60_000);
    assert.equal(archive.save(snapshot, now), "saved");
    const [[key, stored]] = records;
    const bytes = archive.exportSnapshot(snapshot, now + 500, event.messageId);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), {
        format: "midnightcord.sunbird.message-journal",
        ...snapshot,
        entries: [event, { ...revised, before: "aussi [masqué]" }, removed]
    });
    assert.equal(archive.exportSnapshot(snapshot, now, "invalide"), undefined);
    assert.equal(archive.exportSnapshot(snapshot, now, "723456789012345678"), undefined);
    assert.equal(archive.exportSnapshot(snapshot, snapshot.expiresAt, event.messageId), undefined);
    assert.equal(records.get(key), stored);
    assert.deepEqual(writes, [key]);
    assert.deepEqual(deletes, []);
    records.set(key, { ...stored, entries: [event, { ...sibling, before: "archive modifiée" }, ...stored.entries.slice(2)] });
    assert.equal(archive.exportSnapshot(snapshot, now, event.messageId), undefined);
});

test("export rejects physical changes including newly added fields and equivalent redactions", () => {
    const { archive, records } = fixture();
    const snapshot = archive.prepare(scope, [{ ...event, before: "SECRET" }], now);
    assert.equal(archive.save(snapshot, now), "saved");
    const [[key, stored]] = records;
    for (const changed of [
        { ...stored, debug: "hidden payload" },
        { ...stored, scope: { ...scope, nickname: "hidden payload" } },
        { ...stored, entries: [{ ...stored.entries[0], attachment: "hidden payload" }] },
        { ...stored, entries: [{ ...stored.entries[0], before: "SECRET" }] },
        { ...stored, entries: [] }
    ]) {
        records.set(key, changed);
        assert.equal(archive.exportSnapshot(snapshot, now), undefined);
    }
    records.delete(key);
    assert.equal(archive.exportSnapshot(snapshot, now), undefined);
});

test("erases only the requested message's events without extending expiry, then removes the empty copy", () => {
    const { archive, records } = fixture();
    const sibling = { ...event, messageId: "623456789012345678", before: "texte à garder" };
    const sameMessage = { kind: "delete", messageId: event.messageId, timestamp: now, before: event.after };
    const otherScope = { ...scope, channelId: "823456789012345678" };
    assert.equal(archive.save(archive.prepare(otherScope, [event], now), now), "saved");
    const shown = archive.prepare(scope, [sameMessage, sibling, event], now);
    assert.equal(archive.save(shown, now), "saved");
    assert.deepEqual(archive.eraseMessage(shown, event.messageId, now + 500), {
        status: "erased", snapshot: { ...shown, entries: [sibling] }
    });
    const remaining = archive.open(scope, now + 500);
    assert.deepEqual(remaining, { ...shown, entries: [sibling] });
    assert.deepEqual(archive.eraseMessage(shown, sibling.messageId, now + 500), { status: "changed" });
    assert.deepEqual(archive.eraseMessage(remaining, sibling.messageId, now + 500), { status: "erased" });
    assert.equal(archive.open(scope, now + 500), undefined);
    assert.equal(records.size, 1);
    assert.ok(archive.open(otherScope, now + 500));
});

test("removes all revisions of selected messages in one write and denies mixed valid and absent IDs", () => {
    const { archive, records, writes, deletes } = fixture();
    const sibling = { ...event, messageId: "623456789012345678" };
    const untouched = { ...event, messageId: "723456789012345678" };
    const absent = "823456789012345678";
    const again = { kind: "delete", messageId: event.messageId, timestamp: now, before: "version voisine" };
    const shown = archive.prepare(scope, [event, sibling, untouched, again], now);
    assert.equal(archive.save(shown, now), "saved");
    const [[key, stored]] = records;
    for (const invalid of [[], [event.messageId, absent], [sibling.messageId, "bad"]]) {
        assert.deepEqual(archive.eraseMessages(shown, invalid, now), { status: "changed" });
        assert.equal(records.get(key), stored);
    }
    assert.equal(writes.length, 1);
    const result = archive.eraseMessages(shown, [event.messageId, sibling.messageId, event.messageId], now);
    const remaining = { ...shown, entries: [untouched] };
    assert.deepEqual(result, { status: "erased", snapshot: remaining });
    assert.deepEqual(records.get(key), remaining);
    assert.equal(writes.length, 2);
    assert.equal(deletes.length, 0);
    assert.deepEqual(archive.eraseMessages(shown, [untouched.messageId], now), { status: "changed" });
    assert.deepEqual(archive.eraseMessage(remaining, untouched.messageId, now), { status: "erased" });
    assert.equal(records.size, 0);
    assert.equal(writes.length, 2);
    assert.equal(deletes.length, 1);
});

test("requires the exact physical snapshot even when changed text redacts to the same display", () => {
    const { archive, records } = fixture();
    const displayed = archive.prepare(scope, [{ ...event, before: "SECRET" }], now);
    assert.equal(archive.save(displayed, now), "saved");
    const [[key, stored]] = records;
    records.set(key, { ...stored, entries: [{ ...stored.entries[0], before: "SECRET" }] });
    assert.deepEqual(archive.open(scope, now), displayed);
    assert.deepEqual(archive.eraseMessage(displayed, event.messageId, now), { status: "changed" });
    assert.equal(records.get(key).entries[0].before, "SECRET");
    records.set(key, stored);
    assert.deepEqual(archive.eraseMessage(displayed, event.messageId, displayed.expiresAt), { status: "changed" });
    assert.equal(records.get(key), stored);
});

test("persists and exports the optional ghost ping marker on deletion records", () => {
    const { archive, openArchive } = fixture();
    const marked = { kind: "delete", messageId: event.messageId, timestamp: now - 1, before: "a", ghostPing: "direct" };
    const legacy = { ...marked, messageId: "623456789012345678" };
    delete legacy.ghostPing;
    const general = { ...marked, messageId: "723456789012345678", ghostPing: "general" };
    const snapshot = archive.prepare(scope, [marked, general, { ...legacy, ghostPing: true }, { ...event, ghostPing: "general" }], now);
    assert.deepEqual(snapshot.entries, [marked, general, legacy, event]);
    assert.equal(archive.save(snapshot, now), "saved");
    assert.deepEqual(openArchive().open(scope, now), snapshot);
    const exportBytes = archive.exportSnapshot(snapshot, now);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(exportBytes)).entries, [marked, general, legacy, event]);
});

test("retains and exports only valid optional media flags while opening legacy archive rows", () => {
    const { archive, openArchive } = fixture();
    const plain = { ...event, messageId: "623456789012345678" };
    const annotated = { ...event, media: 13 };
    const expected = [annotated, plain, plain, plain];
    const snapshot = archive.prepare(scope, [annotated, plain, { ...plain, media: "3" }, { ...plain, media: 2 }], now);
    assert.deepEqual(snapshot.entries, expected);
    assert.equal(archive.save(snapshot, now), "saved");
    assert.deepEqual(openArchive().open(scope, now), snapshot);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(archive.exportSnapshot(snapshot, now))).entries, expected);
});

test("stores bounded retention per approved archive and preserves exact expiry on export and row removal", () => {
    const { archive, records } = fixture();
    const hour = 60 * 60_000;
    const standard = archive.prepare({ ...scope, channelId: "623456789012345678" }, [event], now);
    const medium = archive.prepare({ ...scope, channelId: "723456789012345678" }, [event], now, 6 * hour);
    const short = archive.prepare(scope, [event, { ...event, messageId: "823456789012345678" }], now, hour);
    for (const [snapshot, duration] of [[standard, 24 * hour], [medium, 6 * hour], [short, hour]]) {
        assert.equal(snapshot.expiresAt, now + duration);
        assert.equal(archive.save(snapshot, now), "saved");
        assert.deepEqual(archive.open(snapshot.scope, now + duration - 1), snapshot);
        const exported = archive.exportSnapshot(snapshot, now);
        assert.equal(JSON.parse(Buffer.from(exported).toString("utf8")).expiresAt, snapshot.expiresAt);
    }
    const result = archive.eraseMessage(short, event.messageId, now + 500);
    assert.deepEqual(result, { status: "erased", snapshot: { ...short, entries: [short.entries[1]] } });
    assert.equal(archive.open(scope, now + hour), undefined);
    assert.equal(records.size, 2);
    assert.deepEqual(archive.open(medium.scope, now + hour), medium);
    assert.deepEqual(archive.open(standard.scope, now + 6 * hour), standard);
    assert.equal(records.size, 1);
});

test("rejects unsupported, malformed and expired lifetimes in stored and prepared histories", () => {
    const { archive, records } = fixture();
    const hour = 60 * 60_000;
    for (const duration of [null, 0, "3600000", NaN, Infinity, -hour, 2 * hour, 25 * hour]) {
        assert.equal(archive.prepare(scope, [event], now, duration), undefined);
    }
    const short = archive.prepare(scope, [event], now, hour);
    assert.equal(archive.save(short, now + hour), "invalid");
    assert.equal(archive.save(short, now), "saved");
    const [[key, stored]] = records;
    for (const expiresAt of [String(now + hour), now - 1, now + 2 * hour, now + 25 * hour]) {
        records.set(key, { ...stored, expiresAt });
        assert.equal(archive.open(scope, now), undefined);
        assert.equal(archive.exportSnapshot(short, now), undefined);
    }
});

test("restores and merges without replacing captured rows, increasing retention, or trusting file metadata", () => {
    const { archive, records, writes, deletes } = fixture();
    const captured = archive.prepare(scope, [event], now, 6 * 60 * 60_000);
    assert.equal(archive.save(captured, now), "saved");
    const start = now + 1000;
    const extra = { ...event, timestamp: now + 500, kind: "delete", before: "SECRET de fichier",
        authorId: "623456789012345678", media: 3, ghostPing: "direct" };
    const incoming = {
        ...archive.prepare(scope, [{ ...event, before: "Conflict with local event" }, extra], start, 60 * 60_000),
        entries: [{ ...event, before: "Conflict with local event" }, extra]
    };
    const plan = archive.prepareRestore(incoming, start);
    assert.equal(plan.status, "ready");
    assert.equal(plan.added, 1);
    assert.equal(plan.expiresAt, incoming.expiresAt);
    assert.equal(writes.length, 1);
    assert.equal(deletes.length, 0);
    assert.equal(plan.save(start + 1_000), "saved");
    const merged = archive.open(scope, start + 1_000);
    assert.equal(merged.restored, true);
    assert.equal(merged.expiresAt, incoming.expiresAt);
    assert.equal(merged.savedAt, start);
    assert.deepEqual(merged.entries, [
        { kind: "delete", timestamp: extra.timestamp, messageId: extra.messageId, before: "[masqué] de fichier", imported: true },
        event
    ]);
    const serialized = JSON.parse(new TextDecoder().decode(archive.exportSnapshot(merged, start + 1_000)));
    assert.equal(serialized.restored, true);
    assert.equal(serialized.expiresAt, incoming.expiresAt);
    assert.equal(archive.prepareRestore(incoming, start).status, "duplicate");
    assert.equal(archive.open(scope, incoming.expiresAt), undefined);
    assert.equal(records.size, 0);
});

test("rejects a stale planned restore and refuses to discard existing entries when the merge exceeds capacity", () => {
    const { archive, writes } = fixture();
    const u = { ...event, kind: "delete", timestamp: now - 2, messageId: "623456789012345678" };
    const incoming = archive.prepare(scope, [u], now);
    const first = archive.prepareRestore(incoming, now);
    assert.equal(first.status, "ready");
    const different = archive.prepare(scope, [{ ...event, before: "Nouvelle copie" }], now);
    assert.equal(archive.save(different, now), "saved");
    assert.equal(first.save(now), "changed");
    const full = archive.prepare(scope, Array.from({ length: 80 }, (_, i) => ({ ...event, timestamp: now - i - 1 })), now);
    assert.equal(archive.save(full, now), "saved");
    assert.equal(archive.prepareRestore(incoming, now).status, "limit");
    assert.equal(writes.length, 2);
    assert.equal(archive.open(scope, now).entries.length, 80);
});

test("stores the first expiry when the existing archive ends before the imported file", () => {
    const { archive } = fixture();
    const short = archive.prepare(scope, [event], now, 60 * 60_000);
    assert.equal(archive.save(short, now), "saved");
    const next = now + 30_000;
    const incoming = archive.prepare(scope, [{ ...event, timestamp: next, messageId: "623456789012345678" }], next);
    const plan = archive.prepareRestore(incoming, next);
    assert.equal(plan.status, "ready");
    assert.equal(plan.expiresAt, short.expiresAt);
    assert.equal(plan.save(next), "saved");
    const merged = archive.open(scope, next);
    assert.equal(merged.expiresAt, short.expiresAt);
    assert.equal(merged.expiresAt - merged.savedAt, 60 * 60_000 - 30_000);
    assert.equal(archive.open(scope, short.expiresAt), undefined);
});

test("round-trips approved attachment metadata and matches exact nested retained values", () => {
    const { archive, records } = fixture();
    const attachments = [
        { name: "capture.png", kind: "image", size: 12, url: "https://example.invalid/fixture" },
        { name: "name@example.invalid", kind: "file", size: -1 }
    ];
    const saved = archive.prepare(scope, [{ ...event, media: 3, attachments }, event], now);
    assert.equal(archive.save(saved, now), "saved");
    const opened = archive.open(scope, now);
    assert.deepEqual(opened.entries[0].attachments, [{ kind: "image", name: "capture.png", size: 12 }, { kind: "file" }]);
    assert.deepEqual(opened.entries[1], event);
    assert.equal(archive.matchesStored(opened, now), true);
    const exported = archive.exportSnapshot(opened, now);
    const text = new TextDecoder().decode(exported);
    assert.doesNotMatch(text, /example\.invalid/u);
    const restored = parseMessageLoggerRestore(exported, scope.accountId, now, value => value);
    assert.ok(restored.entries.every(entry => !Object.hasOwn(entry, "attachments")));
    assert.deepEqual(parseMessageLoggerImport(exported, scope, now, value => value), [
        { kind: "edit", timestamp: event.timestamp, before: event.before, after: event.after },
        { kind: "edit", timestamp: event.timestamp, before: event.before, after: event.after }
    ]);
    const [[key, raw]] = records;
    raw.entries[0].attachments[0].size = 13;
    records.set(key, raw);
    assert.equal(archive.matchesStored(opened, now), false);
    assert.equal(archive.exportSnapshot(opened, now), undefined);
});
