/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createMessageLogArchive, messageLogArchiveLifetimeMs, messageLogArchiveMaxBytes } from "../message-logger-archive.mts";

const scope = { accountId: "123456789012345678", guildId: "223456789012345678", channelId: "323456789012345678" };
const now = Date.parse("2026-12-12T10:00:00Z");
const event = { kind: "edit", messageId: "523456789012345678", timestamp: now - 1, before: "a", after: "b" };

function fixture() {
    const records = new Map(), reads = [], deletes = [];
    const storage = {
        get(key) { reads.push(key); return records.get(key); },
        set(key, value) { records.set(key, JSON.parse(JSON.stringify(value))); },
        keys() { return [...records.keys()]; },
        delete(key) { deletes.push(key); records.delete(key); }
    };
    const openArchive = () => createMessageLogArchive(storage, text => text.replace(/SECRET/g, "[masqué]"));
    return { archive: openArchive(), openArchive, records, reads, deletes };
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

test("bounds retained rows and UTF-8 bytes and allows replacing a scope at the limit", () => {
    const { archive } = fixture();
    const veryLarge = Array.from({ length: 80 }, () => ({ ...event, before: "😀".repeat(2_000), after: "é".repeat(4_000) }));
    const snapshot = archive.prepare(scope, veryLarge, now);
    assert.ok(snapshot.entries.length < 20 && snapshot.entries.length > 1);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= messageLogArchiveMaxBytes);
    assert.equal(archive.save(snapshot, now), "saved");
    const many = Array.from({ length: 81 }, () => event);
    assert.equal(archive.prepare(scope, many, now).entries.length, 80);

    for (let i = 0; i < 4; i++) {
        const selected = { ...scope, channelId: ("82345678901234567" + i) };
        assert.equal(archive.save(archive.prepare(selected, [event], now), now), i < 3 ? "saved" : "limit");
    }
    assert.equal(archive.save(archive.prepare(scope, [event], now), now), "saved");
    assert.deepEqual(archive.open(scope, now).entries, [event]);
});
