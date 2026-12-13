/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createMessageLoggerCache, verifyMessageLoggerCapture } from "../message-logger-cache.mts";
import { verifyMessageLogScope } from "../message-log-cache-scope.mts";

const accountId = "123456789012345678";
const guildId = "223456789012345678";
const channelId = "323456789012345678";
const messageId = "423456789012345678";
const authorId = "523456789012345678";
const differentId = "623456789012345678";
const scope = { accountId, guildId, channelId };
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(
        "CREATE TABLE meta(k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;"
        + "CREATE TABLE channels(k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;"
        + "CREATE TABLE messages(k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;"
    );
    let calls = 0;
    let lastRows;
    const stores = {
        async sql(query, ...args) {
            assert.equal(this, stores);
            calls++;
            lastRows = db.prepare(query).all(...args);
            return lastRows;
        }
    };
    const encode = obj => Buffer.from(JSON.stringify(obj));
    const set = Object.fromEntries(["meta", "channels", "messages"].map(name =>
        [name, db.prepare("INSERT OR REPLACE INTO " + name + "(k,v) VALUES (?,?)")]));
    function owner(fields = {}) {
        set.meta.run("me", encode({ id: accountId, privateFixture: "not selected", ...fields }));
    }
    function channel(fields = {}, rowKey = key(guildId, channelId)) {
        set.channels.run(rowKey, encode({ id: channelId, guild_id: guildId, type: 0, ...fields }));
    }
    function message(fields = {}, rowKey = key(channelId, messageId)) {
        set.messages.run(rowKey, encode({
            id: messageId, channel_id: channelId, guild_id: guildId, author: { id: authorId },
            type: 0, content: "Bonjour", flags: 0, edited_timestamp: null, ...fields
        }));
    }
    owner();
    channel();
    return {
        db, set, owner, channel, message, stores, read: createMessageLoggerCache(stores),
        canCapture: (scope, excludedChannels) => verifyMessageLoggerCapture(stores, scope, excludedChannels),
        calls: () => calls, rows: () => lastRows?.map(row => ({ ...row }))
    };
}

test("reads only the exact padded, account-bound text snapshot from native-shaped SQLite BLOB rows", async t => {
    const f = fixture(t);
    const editedTimestamp = "2026-12-11T18:21:04.504928+00:00";
    f.message({
        guild_id: undefined, flags: undefined, type: 19, content: "édité 🎨\ntexte",
        edited_timestamp: editedTimestamp,
        attachments: [{ url: "https://example.invalid/fixture-do-not-select" }],
        embeds: [{ description: "fixture-do-not-select" }]
    });
    const expected = { state: "present", authorId, bot: false, editedTimestamp, content: "édité 🎨\ntexte" };
    assert.deepEqual(await f.read(scope, messageId), expected);
    assert.deepEqual(f.rows(), [{ ...expected, bot: 0 }]);
    assert.equal(f.calls(), 1);
    f.message({ content: "", edited_timestamp: undefined });
    assert.deepEqual(await f.read(scope, messageId), { state: "present", authorId, bot: false, editedTimestamp: null, content: "" });
});

test("proves only the requested zero-guild DM or group cache row when private logging opts in", async t => {
    const f = fixture(t);
    const privateScope = { ...scope, guildId: null };
    const privateKey = key("0", channelId);
    assert.equal(await f.canCapture(privateScope, []), undefined);
    for (const type of [1, 3]) {
        f.channel({ type, guild_id: undefined }, privateKey);
        assert.equal(await verifyMessageLogScope(f.stores, privateScope), false);
        assert.equal(await f.canCapture(privateScope, [differentId]), "verified");
        assert.deepEqual(await f.read(privateScope, messageId), { state: "absent" });
        f.message({ guild_id: null, content: "Bonjour du DM" });
        assert.equal((await f.read(privateScope, messageId))?.content, "Bonjour du DM");
        f.message({ guild_id: "" });
        assert.equal(await f.read(privateScope, messageId), undefined);
        f.message({ guild_id: undefined });
        assert.equal(await f.read(privateScope, messageId, [], false, false, false, { id: differentId, authorId }), undefined);
        f.db.prepare("DELETE FROM messages WHERE k=?").run(key(channelId, messageId));
    }

    for (const overrides of [
        { id: differentId }, { type: 0 }, { type: "3" }, { guild_id: guildId }, { parent_id: guildId }, { deleted: true },
        { deleted_at: "2026-01-01" }, { redacted: true }, { unavailable: true }, { nsfw: true }, { flags: 1 << 17 }
    ]) {
        f.channel({ type: 1, guild_id: undefined, ...overrides }, privateKey);
        assert.equal(await f.canCapture(privateScope, []), undefined, JSON.stringify(overrides));
        assert.equal(await f.read(privateScope, messageId), undefined, JSON.stringify(overrides));
    }
    f.channel({ type: 1, guild_id: undefined }, privateKey);
    f.owner({ id: differentId });
    assert.equal(await f.canCapture(privateScope, []), undefined);
    assert.equal(await f.read(privateScope, messageId), undefined);
});

test("only a missing exact key after proving the cache owner and guild text channel reports absence", async t => {
    const f = fixture(t);
    f.message({}, key(channelId, differentId));
    f.message({}, channelId + ":" + messageId);
    f.message({}, key(differentId, messageId));
    assert.deepEqual(await f.read(scope, messageId), { state: "absent" });
    assert.equal(await f.read({ ...scope, accountId: differentId }, messageId), undefined);
    assert.equal(await f.read({ ...scope, guildId: differentId }, messageId), undefined);
    assert.equal(await f.read({ ...scope, channelId: differentId }, messageId), undefined);

    f.message();
    f.db.prepare("DELETE FROM messages WHERE k=?").run(key(channelId, messageId));
    assert.deepEqual(await f.read(scope, messageId), { state: "absent" });
    f.set.messages.run(key(channelId, messageId), Buffer.from("{invalid"));
    assert.equal(await f.read(scope, messageId), undefined);

    f.owner({ id: differentId });
    assert.equal(await f.read(scope, messageId), undefined);
    f.set.meta.run("me", Buffer.from("!"));
    assert.equal(await f.read(scope, messageId), undefined);
    f.owner();
    f.set.channels.run(key(guildId, channelId), Buffer.from("!"));
    assert.equal(await f.read(scope, messageId), undefined);
});

test("rejects malformed, migrated, or non-text channel rows even when the message key is absent", async t => {
    const f = fixture(t);
    for (const fields of [
        { id: differentId }, { guild_id: differentId }, { type: "0" }, { type: 1 },
        { type: 5 }, { type: 11 }, { nsfw: true }, { flags: 1 << 17 }, { flags: -1 }
    ]) {
        f.channel(fields);
        assert.equal(await f.read(scope, messageId), undefined, JSON.stringify(fields));
    }
    // The host's padded key establishes guild identity when the document omits it.
    f.channel({ guild_id: undefined });
    assert.deepEqual(await f.read(scope, messageId), { state: "absent" });
    f.channel({ guild_id: undefined }, guildId + ":" + channelId);
    f.db.prepare("DELETE FROM channels WHERE k=?").run(key(guildId, channelId));
    assert.equal(await f.read(scope, messageId), undefined);
});

test("disallowed content, inconsistent identities and invalid texts never become missing rows", async t => {
    const f = fixture(t);
    for (const fields of [
        { id: differentId }, { channel_id: differentId }, { guild_id: differentId },
        { author: undefined }, { author: { id: "_invalid_" } }, { type: 7 }, { type: "0" },
        { webhook_id: differentId }, { author: { id: authorId, bot: true } }, { author: { id: authorId, system: true } },
        { flags: 1 << 6 }, { flags: 1 << 7 }, { flags: 1 << 14 }, { flags: 1 << 15 }, { flags: 4294967296 },
        { redacted: true }, { deleted: true }, { deleted_at: "2026-12-11T12:06:13Z" },
        { content: ["not text"] }, { content: "some ||hidden|| text" }, { content: "truncated\u0000text" },
        { content: "\u200b\u200c\u200bNC_WP:wallpaper fixture" },
        { content: "back\u202efront" }, { content: "💚".repeat(4001) },
        { edited_timestamp: "2026-02-29T18:21:04.504928+00:00" }, { edited_timestamp: 0 },
        { author: { id: authorId + "\u0000" } },
        { edited_timestamp: "2026-12-11T18:21:04Z\u0000other" },
        { edited_timestamp: "2026-12-11T18:21:04Z\n" }
    ]) {
        f.message(fields);
        assert.equal(await f.read(scope, messageId), undefined, JSON.stringify(fields).slice(0, 100));
    }
    f.message({ content: "💚".repeat(4000), edited_timestamp: "2024-02-29T12:06:13Z" });
    assert.equal((await f.read(scope, messageId)).content.length, 8000);
});

test("admits only boolean bot witnesses on opt-in and keeps hidden or malformed messages excluded", async t => {
    const f = fixture(t);
    const bot = { id: authorId, bot: true };
    f.message({ author: bot });
    assert.equal(await f.read(scope, messageId), undefined);
    assert.deepEqual(f.rows(), [{ state: "unproven", authorId: null, bot: null, content: null, editedTimestamp: null }]);
    assert.deepEqual(await f.read(scope, messageId, [], true), {
        state: "present", authorId, bot: true, editedTimestamp: null, content: "Bonjour"
    });
    for (const fields of [
        { author: { ...bot, system: true } }, { type: 7 }, { type: "19" },
        { webhook_id: differentId }, { flags: 1 << 6 }, { flags: 1 << 7 }, { flags: 1 << 14 }, { flags: 1 << 15 },
        { redacted: true }, { deleted: true }, { guild_id: differentId }, { channel_id: differentId },
        ...[null, 1, 0, "true", [], {}].map(value => ({ author: { id: authorId, bot: value } }))
    ]) {
        f.message({ author: bot, ...fields });
        assert.equal(await f.read(scope, messageId, [], true), undefined, JSON.stringify(fields));
        assert.equal(f.rows()?.[0]?.content, null);
    }
    for (const value of [false, undefined]) {
        f.message({ author: { id: authorId, bot: value } });
        assert.equal((await f.read(scope, messageId)).bot, false);
        assert.equal((await f.read(scope, messageId, [], true)).bot, false);
    }
    f.message({ author: bot });
    assert.equal(await f.read({ ...scope, accountId: differentId }, messageId, [], true), undefined);
    assert.equal(await f.read({ ...scope, channelId: differentId }, messageId, [], true), undefined);
});

test("excludes exact channel parents in the same SQLite snapshot as the message without reading its content", async t => {
    const f = fixture(t);
    const categoryId = "723456789012345678";
    f.message({ content: "private-fixture-must-never-be-returned" });
    f.channel({ parent_id: categoryId });
    assert.equal(await f.canCapture(scope, [categoryId]), "excluded");
    assert.deepEqual(await f.read(scope, messageId, [categoryId]), { state: "excluded" });
    assert.deepEqual(f.rows(), [{ state: "excluded", authorId: null, bot: null, content: null, editedTimestamp: null }]);
    assert.deepEqual(await f.read(scope, differentId, [categoryId]), { state: "excluded" });
    assert.equal(await f.canCapture(scope, [differentId]), "verified");
    assert.equal((await f.read(scope, messageId, [differentId])).state, "present");

    for (const malformed of [channelId, 42, "not-a-snowflake", [categoryId], categoryId + "\u0000", "99999999999999999999"]) {
        f.channel({ parent_id: malformed });
        assert.equal(await f.canCapture(scope, [categoryId]), "excluded");
        assert.deepEqual(await f.read(scope, messageId, [categoryId]), { state: "excluded" });
    }
    for (const uncategorized of [{}, { parent_id: null }]) {
        f.channel(uncategorized);
        assert.equal(await f.canCapture(scope, [categoryId]), "verified");
        assert.equal((await f.read(scope, messageId, [categoryId])).state, "present");
    }
    assert.equal(await f.canCapture({ ...scope, accountId: differentId }, [categoryId]), undefined);
    f.channel({ parent_id: categoryId });
    assert.equal(await f.canCapture(scope, []), "verified");
    assert.equal((await f.read(scope, messageId)).state, "present");
});

test("invalid arguments and unsupported SQL never produce a positive or negative witness", async t => {
    const f = fixture(t);
    assert.equal(await f.read(scope, "invalid"), undefined);
    assert.equal(await f.read({ ...scope, guildId: "123' OR 1 = 1" }, messageId), undefined);
    assert.equal(f.calls(), 0);
    f.db.exec("DROP TABLE messages");
    assert.equal(await f.read(scope, messageId), undefined);
});

test("projects verified direct mentions and only strict Boolean general mentions when requested", async t => {
    const f = fixture(t);
    const readWithMentions = () => f.read(scope, messageId, [], false, true);
    for (const mention of [accountId, { id: accountId, username: "not projected" }]) {
        f.message({ mentions: [mention] });
        assert.equal((await readWithMentions()).mention, "direct");
        assert.equal((await f.read(scope, messageId)).mention, undefined);
        assert.equal(Object.hasOwn(f.rows()[0], "mentionKind"), false);
    }
    for (const fields of [
        { mentions: [{ id: differentId }], mention_roles: [accountId] },
        { mentions: [{ id: Number(accountId) }] },
        { mentions: accountId },
        { mentions: Array(101).fill(accountId) },
        { mentions: [accountId], author: { id: accountId } }
    ]) {
        f.message(fields);
        assert.equal((await readWithMentions()).mention, undefined);
    }
    for (const mention_everyone of [undefined, null, false, 1, "true", "1", {}]) {
        f.message({ mention_everyone });
        assert.equal((await readWithMentions()).mention, undefined);
    }
    f.message({ mention_everyone: true });
    assert.equal((await readWithMentions()).mention, "general");
    f.message({ mention_everyone: true, mentions: [accountId] });
    assert.equal((await readWithMentions()).mention, "direct");
    f.message({ mention_everyone: true, author: { id: accountId } });
    assert.equal((await readWithMentions()).mention, undefined);
    f.message({ mention_everyone: true, mentions: [accountId] });
    f.owner({ id: differentId });
    assert.equal(await readWithMentions(), undefined);
});

test("projects opt-in attachment metadata and preview type bits from the exact visible message", async t => {
    const f = fixture(t);
    const withMedia = () => f.read(scope, messageId, [], false, false, true);
    const attachment = { id: differentId, filename: "fixture-private-name.png", content_type: "image/png", url: "https://example.invalid/fixture" };
    const embed = { type: "article", title: "fixture-preview", video: { url: "https://example.invalid/fixture-preview" } };
    f.message({ attachments: [attachment, "invalid-item"], embeds: [42, embed] });
    assert.equal((await f.read(scope, messageId)).media, undefined);
    assert.equal(Object.hasOwn(f.rows()[0], "mediaMask"), false);
    assert.equal(Object.hasOwn(f.rows()[0], "attachments"), false);
    const indexed = await withMedia();
    assert.equal(indexed.media, 15);
    assert.deepEqual(indexed.attachments, [{ name: "fixture-private-name.png", kind: "image" }]);
    assert.equal(f.rows()[0].mediaMask, 15);
    assert.doesNotMatch(JSON.stringify(f.rows()), /fixture-preview|example\.invalid/);

    f.message({ attachments: [{ ...attachment, content_type: "video/webm" }], flags: 1 << 2, embeds: [embed] });
    assert.equal((await withMedia()).media, 5);
    f.message({ embeds: [{ type: "link", thumbnail: { url: "https://example.invalid/fixture" } }] });
    assert.equal((await withMedia()).media, 10);
    f.message({ attachments: [{ ...attachment, content_type: null }] });
    assert.equal((await withMedia()).media, 1);
    f.message({ embeds: [embed], mention_everyone: true });
    const combined = await f.read(scope, messageId, [], false, true, true);
    assert.equal(combined.media, 12);
    assert.equal(combined.mention, "general");
    f.owner({ id: differentId });
    assert.equal(await withMedia(), undefined);
});

test("hidden media, suppressed previews and malformed lists do not add type bits", async t => {
    const f = fixture(t);
    const read = () => f.read(scope, messageId, [], false, false, true);
    const attachment = { id: differentId, filename: "fixture.png", content_type: "image/png" };
    const embed = { type: "image", image: { url: "https://example.invalid/fixture" } };
    for (const fields of [
        { attachments: [{ ...attachment, filename: "SPOILER_fixture.png" }] },
        { attachments: [{ ...attachment, ephemeral: true }] },
        { attachments: [{ ...attachment, spoiler: true }] },
        { attachments: [{ ...attachment, is_spoiler: true }] },
        { attachments: [{ ...attachment, is_thumbnail: true }] },
        { attachments: [{ ...attachment, expired: true }] },
        { attachments: [{ ...attachment, deleted: true }] },
        { attachments: [{ ...attachment, expires_at: "2026-12-10T00:00:00Z" }] },
        { attachments: [attachment, { ...attachment, hidden: true }] },
        { attachments: [{ ...attachment, flags: 1 << 3 }] },
        { attachments: [{ ...attachment, flags: "0" }] },
        { attachments: [{ ...attachment, id: "junk" }] },
        { attachments: { attachment } },
        { attachments: Array(11).fill(attachment) },
        { embeds: [embed], flags: 1 << 2 },
        { embeds: [{ ...embed, is_spoiler: true }] },
        { embeds: [{ ...embed, type: "unknown" }] },
        { embeds: Array(11).fill(embed) }
    ]) {
        f.message(fields);
        const snapshot = await read();
        assert.equal(snapshot.state, "present");
        assert.equal(snapshot.media, undefined, JSON.stringify(fields));
        assert.equal(snapshot.attachments, undefined, JSON.stringify(fields));
    }
});

test("projects exact allowed webhook messages without webhook fields or bot exemptions", async t => {
    const f = fixture(t);
    const webhook = { id: differentId, authorId };
    const read = (expected, allowBots = false, currentScope = scope) => f.read(currentScope, messageId, [], allowBots, false, false, expected);
    f.message({
        webhook_id: differentId, author: { id: authorId, bot: true }, webhook_token: "fixture-no-projection",
        webhook_url: "https://example.invalid/fixture-no-projection"
    });
    assert.equal(await read(undefined, true), undefined);
    assert.equal(await read(webhook), undefined);
    assert.deepEqual(await read(webhook, true), { state: "present", authorId, bot: true, editedTimestamp: null, content: "Bonjour" });
    assert.deepEqual(Object.keys(f.rows()[0]), ["state", "authorId", "bot", "content", "editedTimestamp"]);
    assert.doesNotMatch(JSON.stringify(f.rows()), new RegExp(differentId + "|fixture-no-projection"));
    assert.equal(await read({ ...webhook, id: channelId }, true), undefined);
    assert.equal(await read({ ...webhook, authorId: differentId }, true), undefined);
    assert.equal(await read(webhook, true, { ...scope, accountId: differentId }), undefined);
    assert.equal(await read(webhook, true, { ...scope, channelId: differentId }), undefined);
    assert.equal(await read(webhook, true, { ...scope, guildId: differentId }), undefined);

    f.message({ webhook_id: differentId, author: { id: authorId }, flags: 1 << 6 });
    assert.equal(await read(webhook, true), undefined);
    f.message({ webhook_id: differentId, author: { id: authorId } });
    assert.equal((await read(webhook)).content, "Bonjour");
    f.db.prepare("DELETE FROM messages WHERE k=?").run(key(channelId, messageId));
    assert.deepEqual(await read(webhook), { state: "absent" });
});

test("rejects malformed or stripped webhook identity before or inside the exact SQL witness", async t => {
    const f = fixture(t);
    const webhook = { id: differentId, authorId };
    const read = (expected = webhook) => f.read(scope, messageId, [], false, false, false, expected);
    const calls = f.calls();
    for (const invalid of [null, { id: "junk", authorId }, { id: Number(differentId), authorId }, { id: differentId, authorId: "junk" }]) {
        assert.equal(await read(invalid), undefined);
    }
    assert.equal(f.calls(), calls);
    for (const value of [undefined, null, {}, Number(differentId), differentId + "\u0000", differentId + " ", authorId]) {
        f.message({ webhook_id: value });
        assert.equal(await read(), undefined);
    }
    f.message({ webhook_id: differentId, author: { id: Number(authorId) } });
    assert.equal(await read(), undefined);
});

test("records zero media only for an opted-in snapshot with both explicitly empty lists", async t => {
    const f = fixture(t);
    const indexed = () => f.read(scope, messageId, [], false, false, true);
    for (const fields of [
        {},
        { attachments: [] },
        { embeds: [] },
        { attachments: [], embeds: null },
        { attachments: ["invalid"], embeds: [] },
        { attachments: [], embeds: [{ type: "image", image: { url: "https://example.invalid/fixture" } }], flags: 1 << 2 }
    ]) {
        f.message(fields);
        const snapshot = await indexed();
        assert.equal(snapshot.state, "present");
        assert.equal(snapshot.media, undefined);
        assert.equal(f.rows()[0].mediaMask, null);
    }
    f.message({ attachments: [], embeds: [] });
    assert.equal((await indexed()).media, 0);
    assert.equal(f.rows()[0].mediaMask, 0);
    assert.equal((await f.read(scope, messageId)).media, undefined);
    assert.equal(Object.hasOwn(f.rows()[0], "mediaMask"), false);
});

test("attachment details exclude hidden, expired and ambiguous objects without projecting URLs or identifiers", async t => {
    const f = fixture(t);
    const id = "1334567890123456789";
    const file = (offset, filename, patch) => ({
        id: (BigInt(id) + BigInt(offset)).toString(), filename, url: "https://cdn.invalid/file?secret=fixture-signature",
        proxy_url: "https://proxy.invalid/fixture", ...patch
    });
    f.message({ attachments: [
        file(0, "plan.png", { content_type: "image/png", size: 2_500 }),
        file(1, "brief.ogg", { content_type: "audio/ogg", size: "1" }),
        file(2, "SPOILER_hidden.png", { size: 2 }),
        file(3, "cached-expired.txt", { expired: true }),
        file(4, "cached-unavailable.txt", { unavailable: true }),
        file(5, "retired-by-timestamp.txt", { expires_at: "2026-12-10T00:00:00Z" }),
        file(6, "duplicate-a.pdf", { size: 3 }),
        file(6, "duplicate-b.pdf", { hidden: true }),
        file(7, "name@example.invalid", { size: 4 }),
        file(8, "clip.webm", { content_type: "video/webm", size: 0 })
    ] });
    const read = () => f.read(scope, messageId, [], false, false, true);
    assert.deepEqual((await read()).attachments, [
        { kind: "image", name: "plan.png", size: 2_500 },
        { kind: "audio", name: "brief.ogg" },
        { kind: "file", size: 4 },
        { kind: "video", name: "clip.webm", size: 0 }
    ]);
    const result = JSON.stringify(f.rows());
    assert.doesNotMatch(result, /SPOILER|cached-expired|cached-unavailable|retired-by|duplicate-|proxy\.invalid|cdn\.invalid|signature|1334567890123456789/u);
    assert.equal((await f.read(scope, messageId)).attachments, undefined);
    f.message({ deleted: true, attachments: [file(1, "safe.png", { size: 4 })] });
    assert.equal(await read(), undefined);
    assert.equal(f.rows()[0].attachments, null);
});
