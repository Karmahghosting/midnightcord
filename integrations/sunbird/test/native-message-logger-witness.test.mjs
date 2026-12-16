/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const sql = name => readFileSync(new URL("../message-logger-native/src/" + name + ".sql", import.meta.url), "utf8");
const roomQuery = sql("scope");
const verifiedMessage = sql("verified-message");
const capturePolicy = sql("capture-policy");
const mediaEvidence = sql("media-evidence");
const disabledMedia = sql("media-disabled");
const captureQuery = roomQuery + sql("capture-scope") + capturePolicy + "SELECT 1 AS verified FROM capture_scope";
const query = roomQuery + sql("witness") + capturePolicy + verifiedMessage + mediaEvidence + sql("witness-result");
const anchorQuery = roomQuery + sql("rendered-anchors") + capturePolicy + verifiedMessage + mediaEvidence + sql("rendered-anchors-result");
const sourceQuery = roomQuery + sql("witness") + capturePolicy + verifiedMessage + "SELECT 1 FROM verified";
const archiveQuery = roomQuery + sql("archive-witness");
const account = "100000000000000001";
const channel = "100000000000000002";
const guild = "100000000000000003";
const message = "100000000000000004";
const author = "100000000000000005";
const other = "100000000000000006";
const edited = "2026-12-15T20:01:04.123456+00:00";
const channelKey = key(guild, channel);
const privateKey = key("", channel);
const messageKey = key(channel, message);

function key(left, right) {
    return left.padStart(20, "0") + ":" + right.padStart(20, "0");
}

function policy(accountId, fields = {}) {
    return JSON.stringify({ version: 1, accountId, authors: [], channels: [], guilds: [], allowedAuthors: [], ...fields });
}

function fixture(t) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k, v); CREATE TABLE channels(k, v); CREATE TABLE messages(k, v);");
    const statementWithoutMedia = database.prepare(query.replace(mediaEvidence, disabledMedia));
    const anchorsWithoutMedia = database.prepare(anchorQuery.replace(mediaEvidence, disabledMedia));
    let indexedStatement;
    let indexedAnchors;
    const roomOnly = database.prepare(roomQuery + "SELECT 1 AS verified FROM scope");
    const source = database.prepare(sourceQuery);
    const capture = database.prepare(captureQuery);
    const archive = database.prepare(archiveQuery);
    const owner = { id: account };
    const room = { id: channel, type: 0 };
    const row = { id: message, channel_id: channel, type: 0, author: { id: author }, content: "Bonjour", edited_timestamp: null };
    const tables = Object.fromEntries(["meta", "channels", "messages"].map(name => [
        name, { insert: database.prepare("INSERT INTO " + name + " VALUES (?, ?)"), remove: database.prepare("DELETE FROM " + name + " WHERE k = ?") }
    ]));
    const encode = value => value == null ? null : Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
    const write = (table, id, value, duplicate = false) => {
        if (!duplicate) tables[table].remove.run(id);
        tables[table].insert.run(id, encode(value));
    };
    const inspect = ({ localAccount = account, localChannel = channel, localGuild = guild, target = message, writer = author,
        mentions = "0", rules = policy(localAccount), media = "0" } = {}) => {
        const reader = media === "0" ? statementWithoutMedia : (indexedStatement ??= database.prepare(query));
        const rows = reader.all({ 1: localAccount, 2: localChannel, 3: localGuild, 4: target, 5: writer, 6: mentions, 7: rules, 8: media });
        assert.equal(rows.length, 1);
        return { ...rows[0] };
    };
    write("meta", "me", owner);
    write("channels", channelKey, room);
    return {
        inspect,
        anchors(ids, { localAccount = account, localChannel = channel, localGuild = guild,
            ignoreBots = "0", ignoreSelf = "0", mentions = "0", json = JSON.stringify(ids), rules = policy(localAccount), media = "0" } = {}) {
            const reader = media === "0" ? anchorsWithoutMedia : (indexedAnchors ??= database.prepare(anchorQuery));
            return reader.all({ 1: localAccount, 2: localChannel, 3: localGuild, 4: json, 5: ignoreBots, 6: ignoreSelf, 7: mentions, 8: rules, 9: media })
                .map(row => ({ ...row }));
        },
        roomIsVerified: (localGuild = guild) => roomOnly.all({ 1: account, 2: channel, 3: localGuild }).length === 1,
        verifySource: (writer = author, rules = policy(account)) => source.all({
            1: account, 2: channel, 3: guild, 4: message, 5: writer, 6: "0", 7: rules, 8: "0"
        }).map(row => Object.values(row)),
        captureIsVerified: (rules, localGuild = guild) => capture.all({ 1: account, 2: channel, 3: localGuild, 4: rules }).length === 1,
        archiveIsVerified(authors, { localAccount = account, localChannel = channel, localGuild = guild } = {}) {
            return archive.all({ 1: localAccount, 2: localChannel, 3: localGuild, 4: JSON.stringify(authors) }).length === 1;
        },
        owner: value => write("meta", "me", value),
        room: (fields = {}, id = channelKey) => write("channels", id, { ...room, ...fields }),
        message: (fields = {}, id = message) => write("messages", key(channel, id), { ...row, id, ...fields }),
        remove: (table, id) => tables[table].remove.run(id),
        raw: write
    };
}

const missing = state => ({ state, author: null, edited: null, content: null, mention: null, media: null });
const verified = (content, revision = null, user = author, mention = null) => ({ state: "verified", author: user, edited: revision, content, mention, media: null });
const status = id => ({ id, author: null, edited: null, content: null, mention: null, media: null });
const anchor = (id, content, user = author, revision = null, mention = null) => ({ id, author: user, edited: revision, content, mention, media: null });

test("native source navigation confirms only the original visible message under the current capture policy", t => {
    const f = fixture(t);
    f.message({ content: "Contenu du cache", edited_timestamp: edited });
    assert.deepEqual(f.verifySource(), [[1]]);
    assert.deepEqual(f.verifySource(other), []);
    assert.deepEqual(f.verifySource(author, policy(account, { authors: [author] })), []);
    f.message({ deleted: true });
    assert.deepEqual(f.verifySource(), []);
    f.message();
    f.owner({ id: other });
    assert.deepEqual(f.verifySource(), []);
});

test("native media evidence emits only a typed mask when indexing is enabled", t => {
    const f = fixture(t);
    const image = { id: other, filename: "image-secrète.png", content_type: "image/png", url: "https://example.invalid/att" };
    const video = { type: "gifv", video: { url: "https://example.invalid/preview" } };
    const enabled = { media: "1" };
    f.message({ attachments: [image], embeds: [video], edited_timestamp: edited });
    assert.deepEqual(f.inspect(), verified("Bonjour", edited));
    assert.deepEqual(f.inspect(enabled), { ...verified("Bonjour", edited), media: 15 });
    assert.deepEqual(f.anchors([message], enabled), [
        status("verified"), { ...anchor(message, "Bonjour", author, edited), media: 15 }
    ]);
    f.message({ attachments: [], embeds: [] });
    assert.deepEqual(f.inspect(enabled), { ...verified("Bonjour"), media: 0 });
    f.message({ attachments: [] });
    assert.deepEqual(f.inspect(enabled), verified("Bonjour"));
    f.message({ embeds: [video], flags: 4 });
    assert.deepEqual(f.inspect(enabled), verified("Bonjour"));
    f.message({ attachments: [image], embeds: [video], flags: 4 });
    assert.deepEqual(f.inspect(enabled), { ...verified("Bonjour"), media: 3 });
    assert.deepEqual(f.inspect({ media: 1 }), missing("unverified"));
    assert.deepEqual(f.anchors([message], { media: "on" }), [status("invalid")]);
});

test("invalid, ambiguous, expired and hidden media never receive a positive mask or a verified empty mask", t => {
    const f = fixture(t);
    const file = { id: other, filename: "report.pdf", content_type: "application/pdf" };
    const enabled = { media: "1" };
    for (const fields of [
        { attachments: [file, { ...file, filename: "spoiler_duplicate.png" }] },
        { attachments: [{ ...file, filename: "spoiler_image.png" }] },
        { attachments: [{ ...file, flags: 16 }] },
        { attachments: [{ ...file, expires_at: edited }] },
        { attachments: [{ ...file, is_thumbnail: true }] },
        { attachments: [{ ...file, filename: "path/part.png" }] },
        { attachments: Array(11).fill(file) },
        { attachments: { id: other } },
        { embeds: [{ type: "image", spoiler: true, image: { url: "https://example.invalid/leaf" } }] },
        { embeds: [{ type: "synthetic" }] }
    ]) {
        f.message({ attachments: [], embeds: [], ...fields });
        assert.deepEqual(f.inspect(enabled), verified("Bonjour"), JSON.stringify(fields));
    }
    f.message({ attachments: [file], embeds: [{ type: "rich", thumbnail: { url: "https://example.invalid/thumb" } }] });
    assert.deepEqual(f.inspect(enabled), { ...verified("Bonjour"), media: 11 });
    f.message({ attachments: [file], hidden: true });
    assert.deepEqual(f.inspect(enabled), missing("invalid"));
    f.remove("messages", messageKey);
    assert.deepEqual(f.inspect(enabled), missing("absent"));
});

test("the native capture policy checks the active room, guild and cached parent on every witness", t => {
    const f = fixture(t);
    f.room({ parent_id: other });
    f.message({ content: "Contenu du salon" });
    for (const fields of [{ channels: [channel] }, { channels: [other] }, { guilds: [guild] }]) {
        const rules = policy(account, fields);
        assert.equal(f.captureIsVerified(rules), false);
        assert.deepEqual(f.inspect({ rules }), missing("unverified"));
        assert.deepEqual(f.anchors([message], { rules }), [status("unverified")]);
        assert.equal(f.roomIsVerified(), true);
    }

    const rules = policy(account, { channels: [other] });
    for (const invalid of [channel, true, "0" + other, Number(other), {}]) {
        f.room({ parent_id: invalid });
        assert.deepEqual(f.inspect({ rules }), missing("unverified"));
    }
    f.room({ parent_id: null });
    assert.equal(f.captureIsVerified(rules), true);
    assert.deepEqual(f.inspect({ rules }), verified("Contenu du salon"));
    f.room({ parent_id: other });
    f.remove("messages", messageKey);
    assert.deepEqual(f.inspect({ rules }), missing("unverified"));
});

test("capture applies author denials before author or exact scope authorizations", t => {
    const f = fixture(t);
    f.room({ parent_id: other });
    f.message({ content: "Contenu de l’auteur" });
    for (const allowedAuthors of [[author], [guild], [channel], []]) {
        const rules = policy(account, { allowedAuthors });
        assert.deepEqual(f.inspect({ rules }), verified("Contenu de l’auteur"));
        assert.deepEqual(f.anchors([message], { rules }), [status("verified"), anchor(message, "Contenu de l’auteur")]);
    }
    for (const fields of [{ authors: [author], allowedAuthors: [channel] }, { allowedAuthors: [other] }]) {
        const rules = policy(account, fields);
        assert.deepEqual(f.inspect({ rules }), missing("unverified"));
        assert.deepEqual(f.anchors([message], { rules }), [status("verified")]);
    }
    f.remove("messages", messageKey);
    assert.deepEqual(f.inspect({ rules: policy(account, { authors: [author] }) }), missing("unverified"));
});

test("a malformed or differently scoped capture policy never relaxes capture", t => {
    const f = fixture(t);
    f.message();
    for (const rules of ["truncated {", "[]", " ".repeat(4097), policy(other), policy(account, { authors: "faux" }),
        policy(account, { authors: [Number(author)] }), policy(account, { guilds: [guild, guild] }),
        policy(account, { allowedAuthors: Array(41).fill("100000000000000999") }),
        policy(account, { version: 2 }), policy(account).replace('"guilds":[]', '"guilds":[],"guilds":[]')]) {
        assert.equal(f.captureIsVerified(rules), false);
        assert.deepEqual(f.inspect({ rules }), missing("unverified"));
        assert.deepEqual(f.anchors([message], { rules }), [status("unverified")]);
    }
});

test("the native MessageLogger witness projects only the selected account's exact message and known text revision", t => {
    const f = fixture(t);
    assert.deepEqual(f.inspect(), missing("absent"));
    f.message({ attachments: [{ filename: "secret.png", url: "https://example.invalid/private" }] });
    assert.deepEqual(f.inspect(), verified("Bonjour"));
    f.message({
        type: 19, guild_id: guild, content: "Café et musique 🎵", edited_timestamp: edited,
        author: { id: author, bot: true }
    });
    assert.deepEqual(f.inspect(), verified("Café et musique 🎵", edited));
    f.message({ author: { id: account }, content: "" });
    assert.deepEqual(f.inspect({ writer: account }), verified("", null, account));
    assert.deepEqual(f.inspect(), missing("invalid"));
    f.raw("messages", messageKey, null);
    assert.deepEqual(f.inspect(), missing("invalid"));
});

test("a missing or ambiguous text room never becomes evidence of a deletion", t => {
    const f = fixture(t);
    f.message();
    assert.equal(f.roomIsVerified(), true);
    for (const fields of [
        { id: other }, { guild_id: other }, { type: 1 }, { type: 2 }, { type: "0" },
        { nsfw: true }, { nsfw: "false" }, { hidden: true }, { deleted: 1 }, { deleted_at: edited },
        { unavailable: true }, { redacted: true }, { tombstone: true }, { tombstoned: true },
        { flags: 1 << 17 }, { flags: -1 }, { flags: "0" }
    ]) {
        f.room(fields);
        assert.equal(f.roomIsVerified(), false, JSON.stringify(fields));
        assert.deepEqual(f.inspect(), missing("unverified"), JSON.stringify(fields));
    }
    f.room();
    f.room({}, key(other, channel));
    assert.deepEqual(f.inspect(), missing("unverified"));
    f.raw("channels", key(other, channel), null);
    assert.deepEqual(f.inspect(), missing("unverified"));
});

test("unknown owners and noncanonical identity inputs cannot authorize either cache presence or absence", t => {
    const f = fixture(t);
    for (const fields of [
        { localAccount: other }, { localChannel: other }, { localGuild: other },
        { localAccount: "0" + account }, { localAccount: Number(account) }, { localAccount: null },
        { target: message + "\0" }, { target: "18446744073709551616" },
        { writer: author + " " }, { writer: "not-an-author" }
    ]) {
        assert.deepEqual(f.inspect(fields), missing("unverified"), JSON.stringify(fields));
    }
    f.owner({ id: other });
    assert.deepEqual(f.inspect(), missing("unverified"));
    f.owner({ id: account });
    f.raw("meta", "me", { id: account }, true);
    assert.deepEqual(f.inspect(), missing("unverified"));
});

test("malformed, hidden, mismatched and tombstoned exact rows are invalid even when they carry an excerpt", t => {
    const f = fixture(t);
    for (const fields of [
        { id: other }, { channel_id: other }, { guild_id: other }, { author: { id: other } },
        { type: 3 }, { type: "0" }, { author: { id: author, bot: 1 } }, { author: { id: author, system: true } },
        { webhook_id: other }, { hidden: true }, { expired: true }, { redacted: true }, { unavailable: true },
        { deleted: true }, { deleted_at: edited }, { tombstone: true }, { tombstoned: true },
        { flags: 1 << 3 }, { flags: 1 << 6 }, { flags: 1 << 7 }, { flags: 1 << 9 },
        { flags: 1 << 13 }, { flags: 1 << 14 }, { flags: 1 << 15 }, { flags: 1 << 17 },
        { flags: -1 }, { flags: "0" }, { edited_timestamp: 16 },
        { edited_timestamp: "not-a-date" }, { edited_timestamp: edited + "\0" }
    ]) {
        f.message(fields);
        assert.deepEqual(f.inspect(), missing("invalid"), JSON.stringify(fields));
    }
    for (const raw of ["{malformé", null]) {
        f.raw("messages", messageKey, raw);
        assert.deepEqual(f.inspect(), missing("invalid"));
    }
    f.message({ content: "x".repeat(262145) });
    assert.deepEqual(f.inspect(), missing("invalid"));
    f.message();
    f.raw("messages", messageKey, null, true);
    assert.deepEqual(f.inspect(), missing("invalid"));
});

test("duplicate JSON fields cannot provide a conflicting visibility or author witness", t => {
    const f = fixture(t);
    f.raw("meta", "me", `{"id":"${account}","id":"${other}"}`);
    assert.deepEqual(f.inspect(), missing("unverified"));
    f.owner({ id: account });

    f.raw("channels", channelKey, `{"id":"${channel}","type":0,"hidden":false,"hidden":true}`);
    assert.deepEqual(f.inspect(), missing("unverified"));
    f.room();

    const target = `"id":"${message}","channel_id":"${channel}","type":0,"content":"Bonjour"`;
    f.raw("messages", messageKey, `{${target},"author":{"id":"${author}"},"deleted":false,"deleted":true}`);
    assert.deepEqual(f.inspect(), missing("invalid"));
    f.raw("messages", messageKey, `{${target},"author":{"id":"${author}","id":"${other}"}}`);
    assert.deepEqual(f.inspect(), missing("invalid"));
});

test("missing and oversized body text never leaves the bounded metadata witness", t => {
    const f = fixture(t);
    for (const content of [undefined, null, { secret: true }, "x".repeat(4097), "é".repeat(2049), "visible\0sensitive"]) {
        f.message({ content, edited_timestamp: edited });
        assert.deepEqual(f.inspect(), verified(null, edited));
    }
    for (const content of ["x".repeat(4096), "é".repeat(2048)]) {
        f.message({ content });
        assert.deepEqual(f.inspect(), verified(content));
    }
    f.raw("messages", key(other, message), { content: "Unrelated row in another room" });
    assert.deepEqual(f.inspect(), verified("é".repeat(2048)));
});

test("the rendered anchor batch projects only permitted existing rows in request order", t => {
    const f = fixture(t);
    const reply = "100000000000000007";
    const notRequested = "100000000000000008";
    f.message({ content: "Bonjour", attachments: [{ url: "https://example.invalid/attachment" }] });
    f.message({ type: 19, content: "é".repeat(2049), edited_timestamp: edited }, reply);
    f.message({ content: "Ce message n’a pas été sélectionné" }, notRequested);
    f.raw("messages", key(other, other), {
        id: other, channel_id: other, type: 0, author: { id: author }, content: "Hors du salon"
    });

    assert.deepEqual(f.anchors([reply, other, message]), [
        status("verified"), anchor(reply, null, author, edited), anchor(message, "Bonjour")
    ]);
    assert.deepEqual(f.anchors([other]), [status("verified")]);
    assert.deepEqual(f.anchors([]), [status("verified")]);
    assert.deepEqual(f.anchors([message], { localAccount: other }), [status("unverified")]);
    assert.deepEqual(f.anchors([message], { localGuild: other }), [status("unverified")]);
    f.room({}, key(other, channel));
    assert.deepEqual(f.anchors([message]), [status("unverified")]);
});

test("the rendered anchor batch enforces its request limit and rejects an invalid or ambiguous list", t => {
    const f = fixture(t);
    const ids = Array.from({ length: 13 }, (_, index) => (18446744073709551603n + BigInt(index)).toString());
    for (const id of ids) f.message({ content: id }, id);

    const maximum = ids.slice(1).reverse();
    assert.deepEqual(f.anchors(maximum), [status("verified"), ...maximum.map(id => anchor(id, id))]);
    for (const invalid of [
        ids, [ids[0], ids[0]], [Number(ids[0])], [null], [ids[0] + " "], [ids[0] + "\0"],
        ["18446744073709551616"], ["0" + ids[0].slice(1)], [{ id: ids[0] }]
    ]) {
        assert.deepEqual(f.anchors(invalid), [status("invalid")], JSON.stringify(invalid));
    }
    for (const json of ["{malformé", "{}", "0", "null", "[" + " ".repeat(320) + "]"]) {
        assert.deepEqual(f.anchors(null, { json }), [status("invalid")]);
    }
    assert.deepEqual(f.anchors(maximum, { ignoreBots: "true" }), [status("invalid")]);
    assert.deepEqual(f.anchors(maximum, { ignoreSelf: 1 }), [status("invalid")]);
});

test("rendered anchors omit invalid message rows and honor bot and self preferences independently", t => {
    const f = fixture(t);
    const bot = "100000000000000007";
    const self = "100000000000000008";
    const hidden = "100000000000000009";
    const ambiguous = "100000000000000010";
    const falseAuthor = "100000000000000011";
    f.message();
    f.message({ author: { id: other, bot: true }, content: "Bot" }, bot);
    f.message({ author: { id: account }, content: "Moi" }, self);
    f.message({ flags: 1 << 14, content: "Masqué" }, hidden);
    f.message({ content: "Équivoque" }, ambiguous);
    f.raw("messages", key(channel, ambiguous), null, true);
    f.message({ author: { id: "18446744073709551616" }, content: "Auteur invalide" }, falseAuthor);

    const requested = [ambiguous, falseAuthor, message, bot, hidden, self];
    assert.deepEqual(f.anchors(requested), [
        status("verified"), anchor(message, "Bonjour"), anchor(bot, "Bot", other), anchor(self, "Moi", account)
    ]);
    assert.deepEqual(f.anchors(requested, { ignoreBots: "1" }), [
        status("verified"), anchor(message, "Bonjour"), anchor(self, "Moi", account)
    ]);
    assert.deepEqual(f.anchors(requested, { ignoreSelf: "1" }), [
        status("verified"), anchor(message, "Bonjour"), anchor(bot, "Bot", other)
    ]);
    assert.deepEqual(f.anchors(requested, { ignoreBots: "1", ignoreSelf: "1" }), [status("verified"), anchor(message, "Bonjour")]);
    assert.deepEqual(f.inspect({ target: ambiguous }), missing("invalid"));
    f.room({ hidden: true });
    assert.deepEqual(f.anchors(requested), [status("unverified")]);
});

test("native mention witnesses expose only an opted-in class for the exact verified message and revision", t => {
    const f = fixture(t);
    const capture = { mentions: "1" };
    for (const recipient of [{ id: account, username: "nom qui ne doit pas être retourné" }, account]) {
        f.message({ mentions: [{ id: other }, recipient], mention_everyone: true, edited_timestamp: edited });
        assert.deepEqual(f.inspect(), verified("Bonjour", edited));
        assert.deepEqual(f.inspect(capture), verified("Bonjour", edited, author, "direct"));
        assert.deepEqual(f.anchors([message], capture), [status("verified"), anchor(message, "Bonjour", author, edited, "direct")]);
    }

    f.message({ mentions: [{ id: other }], mention_everyone: true });
    assert.deepEqual(f.inspect(capture), verified("Bonjour", null, author, "general"));
    assert.deepEqual(f.anchors([message], capture), [status("verified"), anchor(message, "Bonjour", author, null, "general")]);
    f.message({ author: { id: account }, mentions: [{ id: account }], mention_everyone: true });
    assert.deepEqual(f.inspect({ ...capture, writer: account }), verified("Bonjour", null, account));
    assert.deepEqual(f.anchors([message], capture), [status("verified"), anchor(message, "Bonjour", account)]);
    f.message({ hidden: true, mentions: [{ id: account }], mention_everyone: true });
    assert.deepEqual(f.inspect(capture), missing("invalid"));
    assert.deepEqual(f.anchors([message], capture), [status("verified")]);
    assert.deepEqual(f.inspect({ mentions: "true" }), missing("unverified"));
    assert.deepEqual(f.anchors([message], { mentions: 1 }), [status("invalid")]);
});

test("mention metadata rejects ambiguous or oversized lists and suppresses general mentions in private rooms", t => {
    const f = fixture(t);
    const capture = { mentions: "1" };
    for (const recipients of [[Number(account)], [account + " "], [{ id: other }], { id: account },
        Array(101).fill({ id: account })]
    ) {
        f.message({ mentions: recipients, mention_everyone: "true" });
        assert.deepEqual(f.inspect(capture), verified("Bonjour"));
    }
    f.raw("messages", messageKey, `{"id":"${message}","channel_id":"${channel}","type":0,"author":{"id":"${author}"},"content":"Bonjour","mentions":[{"id":"${account}","id":"${other}"}]}`);
    assert.deepEqual(f.inspect(capture), verified("Bonjour"));

    f.remove("channels", channelKey);
    f.room({ type: 1, recipients: [{ id: author }] }, privateKey);
    const privateCapture = { ...capture, localGuild: "" };
    f.message({ mention_everyone: true });
    assert.deepEqual(f.inspect(privateCapture), verified("Bonjour"));
    f.message({ mentions: [{ id: account }], mention_everyone: true });
    assert.deepEqual(f.inspect(privateCapture), verified("Bonjour", null, author, "direct"));
});

test("private witnesses authorize only the owner and members of the exact one-to-one or group conversation", t => {
    const f = fixture(t);
    const outgoing = "100000000000000007";
    const groupPeer = "100000000000000008";
    assert.deepEqual(f.inspect({ localGuild: "" }), missing("unverified"));
    f.remove("channels", channelKey);
    f.room({ type: 1, recipients: [{ id: author }] }, privateKey);
    assert.equal(f.roomIsVerified(""), true);
    assert.equal(f.roomIsVerified(), false);
    assert.deepEqual(f.inspect({ localGuild: "" }), missing("absent"));
    assert.deepEqual(f.inspect({ localGuild: "", writer: other }), missing("unverified"));

    f.message({ content: "Bonjour du DM" });
    f.message({ content: "Moi", author: { id: account }, guild_id: null }, outgoing);
    f.message({ content: "Tiers", author: { id: other } }, groupPeer);
    assert.deepEqual(f.inspect({ localGuild: "" }), verified("Bonjour du DM"));
    assert.deepEqual(f.inspect({ localGuild: "", target: outgoing, writer: account }), verified("Moi", null, account));
    assert.deepEqual(f.inspect({ localGuild: "", target: groupPeer, writer: other }), missing("unverified"));
    assert.deepEqual(f.anchors([outgoing, groupPeer, message], { localGuild: "" }), [
        status("verified"), anchor(outgoing, "Moi", account), anchor(message, "Bonjour du DM")
    ]);

    f.room({ type: 3, owner_id: other, recipients: [{ id: author }, { id: other }] }, privateKey);
    assert.deepEqual(f.inspect({ localGuild: "", target: groupPeer, writer: other }), verified("Tiers", null, other));
    assert.deepEqual(f.anchors([outgoing, groupPeer, message], { localGuild: "", ignoreSelf: "1" }), [
        status("verified"), anchor(groupPeer, "Tiers", other), anchor(message, "Bonjour du DM")
    ]);
    assert.deepEqual(f.anchors([message], { localGuild: "", localAccount: other }), [status("unverified")]);
    for (const guild_id of ["", guild, 0]) {
        f.message({ guild_id });
        assert.deepEqual(f.inspect({ localGuild: "" }), missing("invalid"));
        assert.deepEqual(f.anchors([message], { localGuild: "" }), [status("verified")]);
    }

    f.remove("messages", key(channel, groupPeer));
    f.room({ type: 3, owner_id: account, recipients: [{ id: author }] }, privateKey);
    assert.equal(f.roomIsVerified(""), true);
    assert.deepEqual(f.inspect({ localGuild: "", target: groupPeer, writer: other }), missing("unverified"));
    assert.deepEqual(f.inspect({ localGuild: "", target: groupPeer, writer: author }), missing("absent"));
});

test("private scopes reject conflicting keys, incomplete rosters and ineligible conversations", t => {
    const f = fixture(t);
    const room = { type: 1, recipients: [{ id: author }] };
    f.message();
    f.room(room, privateKey);
    assert.equal(f.roomIsVerified(""), false);
    assert.equal(f.roomIsVerified(), false);
    f.remove("channels", channelKey);
    f.raw("channels", privateKey, { id: channel, ...room }, true);
    assert.equal(f.roomIsVerified(""), false);

    for (const fields of [
        { type: 0 }, { type: "1" }, { id: other }, { guild_id: "" }, { guild_id: guild }, { parent_id: guild },
        { recipients: undefined }, { recipients: [] }, { recipients: [author] }, { recipients: [{ id: account }] },
        { recipients: [{ id: Number(author) }] }, { recipients: [{ id: author + "\0" }] },
        { recipients: [{ id: author }, { id: other }] }, { recipients: [{ id: "18446744073709551616" }] },
        { type: 3, recipients: [{ id: author }, { id: author }] },
        { type: 3, recipients: [{ id: author }, null] },
        { type: 3, recipients: Array.from({ length: 33 }, (_, index) => ({ id: (100000000000000030n + BigInt(index)).toString() })) },
        { owner_id: other }, { owner_id: Number(author) }, { is_spam: true }, { is_message_request: "false" },
        { expired: true }, { hidden: true }, { unavailable: true }, { redacted: true }, { deleted: 1 },
        { tombstone: true }, { nsfw: true }, { flags: 1 << 17 }
    ]) {
        f.room({ ...room, ...fields }, privateKey);
        assert.equal(f.roomIsVerified(""), false, JSON.stringify(fields));
        assert.deepEqual(f.inspect({ localGuild: "" }), missing("unverified"), JSON.stringify(fields));
    }
    f.raw("channels", privateKey, `{"id":"${channel}","type":1,"recipients":[{"id":"${author}","id":"${other}"}]}`);
    assert.deepEqual(f.inspect({ localGuild: "" }), missing("unverified"));
    f.room({ ...room, is_spam: false, is_message_request: false }, privateKey);
    assert.equal(f.roomIsVerified(""), true);
    assert.deepEqual(f.inspect({ localGuild: "0" }), missing("unverified"));
    assert.deepEqual(f.inspect({ localGuild: null }), missing("unverified"));
    f.owner({ id: other });
    assert.deepEqual(f.inspect({ localGuild: "" }), missing("unverified"));
});

test("the archive witness verifies the exact account and visible public room", t => {
    const f = fixture(t);
    const authors = [account, author, other];
    assert.equal(f.archiveIsVerified(authors), true);
    for (const invalid of [[], { author }, [0], [author + "\0"], ["18446744073709551616"], Array(49).fill(author)]) {
        assert.equal(f.archiveIsVerified(invalid), false);
    }
    assert.equal(f.archiveIsVerified(authors, { localAccount: other }), false);
    assert.equal(f.archiveIsVerified(authors, { localChannel: other }), false);
    assert.equal(f.archiveIsVerified(authors, { localGuild: other }), false);
    assert.equal(f.archiveIsVerified(authors, { localGuild: "" }), false);
    f.room({ hidden: true });
    assert.equal(f.archiveIsVerified(authors), false);
    f.room();
    f.room({ type: 3, recipients: [{ id: author }] }, privateKey);
    assert.equal(f.archiveIsVerified(authors), false);
});

test("a private archive requires every saved author to remain in the current account and participant roster", t => {
    const f = fixture(t);
    const privateScope = { localGuild: "" };
    const outsider = "100000000000000007";
    f.remove("channels", channelKey);
    f.room({ type: 1, recipients: [{ id: author }] }, privateKey);
    assert.equal(f.archiveIsVerified([account], privateScope), true);
    assert.equal(f.archiveIsVerified([account, author], privateScope), true);
    assert.equal(f.archiveIsVerified([account, outsider], privateScope), false);
    assert.equal(f.archiveIsVerified([author, Number(author)], privateScope), false);

    f.room({ type: 3, owner_id: account, recipients: [{ id: author }, { id: other }] }, privateKey);
    assert.equal(f.archiveIsVerified([author, other], privateScope), true);
    assert.equal(f.archiveIsVerified([author, other, outsider], privateScope), false);
    f.room({ type: 3, owner_id: account, recipients: [{ id: author }] }, privateKey);
    assert.equal(f.archiveIsVerified([author, other], privateScope), false);
    assert.equal(f.archiveIsVerified([account, author], privateScope), true);
    assert.equal(f.archiveIsVerified([account], { ...privateScope, localAccount: other }), false);
});

test("missing and ambiguous private channel rosters cannot authorize an archive of only your messages", t => {
    const f = fixture(t);
    const privateScope = { localGuild: "" };
    f.remove("channels", channelKey);
    for (const recipients of [undefined, [], [{ id: author }, { id: author }], [{ id: author }, null]]) {
        f.room({ type: 3, recipients }, privateKey);
        assert.equal(f.archiveIsVerified([account], privateScope), false, JSON.stringify(recipients));
    }
    const room = { id: channel, type: 3, recipients: [{ id: author }, { id: other }] };
    f.room(room, privateKey);
    assert.equal(f.archiveIsVerified([account], privateScope), true);
    f.raw("channels", privateKey, room, true);
    assert.equal(f.archiveIsVerified([account], privateScope), false);
    f.room(room, privateKey);
    f.room();
    assert.equal(f.archiveIsVerified([account], privateScope), false);
});
