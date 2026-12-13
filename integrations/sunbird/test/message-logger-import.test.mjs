/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { messageLogImportMaxBytes, parseMessageLoggerImport, parseMessageLoggerRestore } from "../message-logger-import.mts";

const scope = { accountId: "123456789012345678", guildId: "223456789012345678", channelId: "323456789012345678" };
const messageId = "423456789012345678";
const siblingId = "523456789012345678";
const alternate = "623456789012345678";
const sent = "2026-12-08T10:00:00.000Z";
const edited = "2026-12-08T11:00:00.001Z";
const earlierEdit = "2026-12-08T10:15:00Z";
const deleted = "2026-12-08T12:00:00Z";
const now = Date.parse("2026-12-12T10:00:00Z");
const native = {
    format: "midnightcord.sunbird.message-journal", version: 1, scope,
    savedAt: Date.parse(deleted), expiresAt: Date.parse(deleted) + 60 * 60_000
};
const bytes = value => new TextEncoder().encode(JSON.stringify(value));
const parse = value => parseMessageLoggerImport(bytes(value), scope, now, text => text.replace(/SECRET.*$/, "[texte sensible masqué]"));
const nativeEvent = (extra = {}) => ({ kind: "edit", messageId, timestamp: Date.parse(edited), before: "Premier texte", after: "Second texte", ...extra });
const classicRecord = (outer = {}, inner = {}) => ({
    message_id: messageId, channel_id: scope.channelId, status: "DELETED",
    message: {
        id: messageId, channel_id: scope.channelId, guildId: scope.guildId, timestamp: sent,
        deleted: true, deletedTimestamp: deleted, type: 0, flags: 0,
        content: "Dernier texte", editHistory: [{ timestamp: earlierEdit, content: "Ancien" }, { timestamp: edited, content: "Intermédiaire" }],
        ...inner
    }, ...outer
});

test("reads only selected-scope native rows and never treats file metadata as verified", () => {
    const input = {
        ...native, entries: [nativeEvent({
            authorId: alternate, media: 3, ghostPing: "direct", before: `Salut <@${alternate}>`, after: "SECRET-fichier"
        }), { kind: "delete", timestamp: Date.parse(deleted), messageId, before: "Dernier", ghostPing: "general" }]
    };
    assert.deepEqual(parse(input), [
        { kind: "edit", timestamp: Date.parse(edited), before: "Salut [mention masquée]", after: "[texte sensible masqué]" },
        { kind: "delete", timestamp: Date.parse(deleted), before: "Dernier" }
    ]);
    for (const field of ["accountId", "guildId", "channelId"]) {
        assert.equal(parse({ ...input, scope: { ...scope, [field]: alternate } }), undefined);
    }
    assert.equal(parse({ ...input, source: "autre" }), undefined);
    assert.equal(parse({ ...input, version: 2 }), undefined);
    assert.equal(parse({ ...input, entries: [nativeEvent({ channelId: alternate })] }), undefined);
    assert.equal(parse({ ...input, entries: [nativeEvent({ timestamp: now })] }), undefined);
});

test("opens Classic batched history for the selected channel and drops identities, links and attachment fields", () => {
    const selected = classicRecord({}, {
        author: { id: alternate, username: "not projected" },
        attachments: [{ filename: "fixture-private.zip", url: "https://example.invalid/fixture-secret" }],
        referenced_message: { content: "another channel" },
        editHistory: [{ timestamp: earlierEdit, content: "https://discord.com/api/webhooks/fixture-secret" },
            { timestamp: edited, content: "Donnée ||masquée||" }]
    });
    const outside = classicRecord({ channel_id: siblingId }, { channel_id: siblingId, content: "Texte hors du salon" });
    const rows = parse({ messages: [[outside, selected]] });
    assert.deepEqual(rows, [
        { kind: "delete", timestamp: Date.parse(deleted), before: "Dernier texte" },
        { kind: "edit", timestamp: Date.parse(edited), before: "[texte sensible masqué]", after: "Dernier texte" },
        { kind: "edit", timestamp: Date.parse(earlierEdit), before: "[texte sensible masqué]", after: "[texte sensible masqué]" }
    ]);
    assert.doesNotMatch(JSON.stringify(rows), /fixture|another channel|outside|not projected|Texte hors|masquée\|\|/);
    const legacy = { message: { ...classicRecord().message, guildId: undefined, guild_id: scope.guildId } };
    assert.equal(parse({ messages: [legacy] }).length, 3);
    const channelOnly = classicRecord({}, { guildId: undefined });
    assert.equal(parse({ messages: [channelOnly] }).length, 3);
    assert.equal(parse({ messages: [outside] }), undefined);
});

test("refuses an older account-agnostic Classic import for a private conversation", () => {
    const input = { messages: [classicRecord({}, { guildId: undefined })] };
    assert.equal(parse(input).length, 3);
    assert.equal(parseMessageLoggerImport(bytes(input), { ...scope, guildId: null }, now, text => text), undefined);
});

test("rejects ambiguous Classic records and malformed archives", () => {
    for (const invalid of [
        classicRecord({ channel_id: alternate }),
        classicRecord({ guild_id: alternate }),
        classicRecord({ accountId: alternate }),
        classicRecord({}, { guildId: alternate }),
        classicRecord({}, { guild_id: alternate }),
        classicRecord({ message_id: alternate }),
        classicRecord({ status: "EDITED" }),
        classicRecord({}, { flags: 1 << 6 }),
        classicRecord({}, { deletedTimestamp: "2026-02-29T12:00:00Z" }),
        classicRecord({}, { editHistory: [{ timestamp: edited, content: "Texte" }, { timestamp: earlierEdit, content: "Ancien" }] }),
        classicRecord({}, { editHistory: [{ timestamp: "2026-12-08T13:00:00Z", content: "Plus tard" }] })
    ]) assert.equal(parse({ messages: [invalid] }), undefined);
    assert.equal(parse({ messages: [classicRecord(), classicRecord()] }), undefined);
    const wrongUtf8 = Uint8Array.from([0x7b, 0xff, 0x7d]);
    const decode = bytes => parseMessageLoggerImport(bytes, scope, now, text => text);
    assert.equal(decode(wrongUtf8), undefined);
    assert.equal(decode(new Uint8Array(messageLogImportMaxBytes + 1)), undefined);
    assert.equal(decode(new Uint8Array()), undefined);
});

test("opens older native files after their separate in-app archive date without changing the imported rows", () => {
    assert.ok(native.expiresAt < now);
    const value = { ...native, entries: [nativeEvent()] };
    const dec = Object.getOwnPropertyDescriptor(globalThis, "TextDecoder");
    try {
        Reflect.deleteProperty(globalThis, "TextDecoder");
        assert.deepEqual(parse(value), [{
            kind: "edit", timestamp: Date.parse(edited), before: "Premier texte", after: "Second texte"
        }]);
    } finally {
        if (dec) Object.defineProperty(globalThis, "TextDecoder", dec);
    }
});

test("persistent restoration retains only unexpired native exports for the current account and marks file provenance", () => {
    const savedAt = now - 60 * 60_000;
    const valid = { ...native, savedAt, expiresAt: savedAt + 6 * 60 * 60_000, entries: [nativeEvent({
        authorId: alternate, media: 3, ghostPing: "direct", before: `Salut <@${alternate}>`, after: "https://exemple.invalid/"
    })] };
    const restore = input => parseMessageLoggerRestore(bytes(input), scope.accountId, now, text => text);
    assert.deepEqual(restore(valid)?.entries, [{
        kind: "edit", messageId, timestamp: Date.parse(edited), before: "Salut [mention masquée]",
        after: "[texte sensible masqué]", imported: true
    }]);
    assert.equal(restore({ ...valid, expiresAt: now }), undefined);
    assert.equal(restore({ ...valid, scope: { ...scope, accountId: alternate } }), undefined);
    assert.equal(restore({ messages: [classicRecord()] }), undefined);
    assert.equal(restore({ ...valid, expiresAt: now + 250 }), undefined);
    const reexported = { ...valid, restored: true, expiresAt: now + 250 };
    assert.deepEqual(restore(reexported)?.expiresAt, now + 250);
    assert.equal(restore({ ...reexported, entries: [nativeEvent({ imported: false })] }), undefined);
});
