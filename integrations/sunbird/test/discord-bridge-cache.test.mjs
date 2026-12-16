/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { readDiscordBridgeMessages, readDiscordBridgeSnapshot } from "../discord-bridge-cache.mts";
import { logCacheKey } from "../message-log-cache-scope.mts";

const accountId = "123456789012345678";
const guildOwner = "223456789012345678";
const guildId = "323456789012345678";
const channelId = "423456789012345678";
const peer = "523456789012345678";
const outsider = "623456789012345678";
const roleId = "723456789012345678";
const otherChannel = "823456789012345678";
const dmId = "923456789012345678";
const ownRoleBits = "66560";
const scope = { accountId, guildId, channelId };
const dm = { ...scope, channelId: dmId, guildId: null };
const messageId = index => String(1_200_000_000_000_000_000n + BigInt(index));

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const set = {};
    for (const table of ["meta", "guilds", "members", "channels", "messages"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID");
        const insert = db.prepare("INSERT OR REPLACE INTO " + table + " (k, v) VALUES (?, ?)");
        set[table] = (key, value) => insert.run(key, Buffer.from(JSON.stringify(value)));
    }
    const calls = [];
    let afterQuery;
    const stores = {
        async sql(query, ...args) {
            assert.equal(this, stores);
            const rows = db.prepare(query).all(Object.fromEntries(args.map((val, i) => [String(i + 1), val])));
            calls.push({ args, rows });
            await afterQuery?.(calls.length);
            return rows;
        }
    };
    const owner = (id = accountId) => set.meta("me", { id });
    function guild(permissions = ownRoleBits, patch = {}) {
        set.guilds(guildId.padStart(20, "0"), {
            properties: { id: guildId, owner_id: guildOwner, name: "Test" },
            roles: [{ id: guildId, permissions: "0" }, { id: roleId, permissions }], ...patch
        });
    }
    function member(patch = {}) {
        set.members(logCacheKey(guildId, accountId), { user_id: accountId, guild_id: guildId, roles: [roleId], ...patch });
    }
    function channel(selected = scope, patch = {}) {
        set.channels(logCacheKey(selected.guildId ?? "0", selected.channelId), {
            id: selected.channelId, guild_id: selected.guildId, type: selected.guildId ? 0 : 1,
            ...(selected.guildId ? { permission_overwrites: [] } : { recipients: [{ id: peer }] }), ...patch
        });
    }
    function add(index, content, selected = scope, fields = {}) {
        const id = messageId(index);
        set.messages(logCacheKey(selected.channelId, id), {
            id, content, channel_id: selected.channelId, guild_id: selected.guildId, type: 0, author: { id: peer }, ...fields
        });
        return id;
    }
    owner();
    guild();
    member();
    channel();
    channel(dm);
    return {
        owner, guild, member, channel, add, calls, stores,
        read(selected = scope) { return readDiscordBridgeMessages(stores, selected); },
        afterQuery(fn) { afterQuery = fn; }
    };
}

test("reads only the latest twenty eligible text records from the exact selected guild's indexed cache", async t => {
    const f = fixture(t);
    for (let index = 1; index <= 25; index++) f.add(index, `Message ${index}`);
    const reply = f.add(30, "Réponse autorisée", scope, { type: 19, author: { id: accountId } });
    f.add(31, "TEXTE AUTRE SALON", { ...scope, channelId: otherChannel });
    f.add(32, "TEXTE AUTRE COMPTE", dm);
    for (const [index, fields] of [
        [33, { guild_id: outsider }], [34, { channel_id: otherChannel }], [35, { deleted: true }],
        [36, { redacted: true }], [37, { flags: 1 << 6 }], [38, { hidden: true }], [39, { type: 21 }],
        [40, { webhook_id: outsider }], [41, { author: { id: peer, system: true } }], [42, { is_spam: true }],
        [43, { channel_type: 1 }], [44, { id: messageId(1) }], [45, { author: { id: "invalide" } }]
    ]) f.add(index, "TEXTE INÉLIGIBLE", scope, fields);
    const rows = await f.read();
    assert.equal(rows.length, 20);
    assert.deepEqual(rows[0], { id: reply, authorId: accountId, text: "Réponse autorisée" });
    assert.equal(rows.at(-1).text, "Message 7");
    assert.doesNotMatch(JSON.stringify(rows), /AUTRE |INÉLIGIBLE/u);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls[1].args.slice(-2), [channelId.padStart(20, "0") + ":", channelId.padStart(20, "0") + ";"]);
});

test("projects the bounded title only from a proved current channel and only when requested", async t => {
    const f = fixture(t);
    const title = "Les archives";
    f.channel(scope, { name: title, topic: "Sujet hors partage" });
    f.channel({ ...scope, channelId: otherChannel }, { name: "Autre salon privé" });

    assert.deepEqual(await f.read(), []);
    assert.deepEqual(f.calls[1].rows.map(row => ({ ...row })), [{ verified: 1, id: null, authorId: null, content: null }]);
    assert.deepEqual(await readDiscordBridgeSnapshot(f.stores, scope, true), { messages: [], channel: { type: 0, name: title } });
    f.channel(scope, { name: "mcdb1." + "a".repeat(32) + "." + "b".repeat(64) + ".ctx" });
    assert.deepEqual(await readDiscordBridgeSnapshot(f.stores, scope, true), {
        messages: [], channel: { type: 0, name: "[donnée sensible masquée]" }
    });

    f.guild("1024");
    assert.equal(await readDiscordBridgeSnapshot(f.stores, scope, true), undefined);
});

test("does not derive private conversation titles from recipients", async t => {
    const f = fixture(t);
    f.channel(dm, { name: "Nom individuel", recipients: [{ id: peer, username: "Ne pas transmettre" }] });
    assert.deepEqual(await readDiscordBridgeSnapshot(f.stores, dm, true), { messages: [], channel: { type: 1, name: null } });
    const recipients = [{ id: peer, username: "Ne pas transmettre" }, { id: outsider, username: "Ne pas transmettre non plus" }];
    f.channel(dm, { type: 3, recipients });
    assert.deepEqual(await readDiscordBridgeSnapshot(f.stores, dm, true), { messages: [], channel: { type: 3, name: null } });
    f.channel(dm, { type: 3, name: "Équipe", recipients });
    assert.deepEqual(await readDiscordBridgeSnapshot(f.stores, dm, true), { messages: [], channel: { type: 3, name: "Équipe" } });
});

test("requires current foreground cache ownership and both effective guild permissions before reading text", async t => {
    for (const cause of ["owner", "member", "view", "history", "overwrite", "hidden", "nsfw", "server age", "wrong channel"]) {
        await t.test(cause, async subtest => {
            const f = fixture(subtest);
            f.add(1, "Donnée du canal");
            if (cause === "owner") f.owner(outsider);
            else if (cause === "member") f.member({ pending: true });
            else if (cause === "view") f.guild("65536");
            else if (cause === "history") f.guild("1024");
            else if (cause === "overwrite") f.channel(scope, {
                permission_overwrites: [{ id: accountId, type: 1, allow: "0", deny: "65536" }]
            });
            else if (cause === "hidden") f.channel(scope, { hidden: true });
            else if (cause === "nsfw") f.channel(scope, { nsfw: true });
            else if (cause === "server age") f.guild(ownRoleBits, { nsfw_level: 3 });
            else f.channel(scope, { id: otherChannel });
            assert.equal(await f.read(), undefined);
            assert.equal(f.calls.length, 1, "scope proof must finish before asking for cached text");
            assert.doesNotMatch(JSON.stringify(f.calls[0].rows), /Donnée du canal/u);
        });
    }
});

test("a changed guild permission witness between queries produces no message or authority row", async t => {
    const f = fixture(t);
    f.add(1, "Doit rester local");
    f.afterQuery(call => {
        if (call === 1) f.guild("1024");
    });
    assert.equal(await f.read(), undefined);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls[1].rows, []);
});

test("accepts only exact verified personal and group DM participants", async t => {
    const f = fixture(t);
    f.add(1, "Pair du DM", dm);
    f.add(2, "Mon message", dm, { author: { id: accountId } });
    f.add(3, "Autre auteur", dm, { author: { id: outsider } });
    f.add(4, "Identité de salon fausse", dm, { guild_id: guildId });
    f.add(5, "TEXTE AUTRE", { ...dm, channelId: otherChannel });
    assert.deepEqual((await f.read(dm)).map(row => row.text), ["Mon message", "Pair du DM"]);
    assert.equal(f.calls.length, 1);

    f.channel(dm, { type: 3, recipients: [{ id: peer }, { id: outsider }] });
    assert.deepEqual((await f.read(dm)).map(row => row.text), ["Autre auteur", "Mon message", "Pair du DM"]);
    f.channel(dm, { type: 3, recipients: [{ id: outsider }] });
    assert.deepEqual((await f.read(dm)).map(row => row.text), ["Autre auteur", "Mon message"]);

    for (const patch of [
        { recipients: [] }, { recipients: [{ id: accountId }] }, { recipients: [peer] },
        { recipients: [{ id: peer }, { id: outsider }] }, { recipients: [{ id: peer }, { id: peer }], type: 3 },
        { recipients: [{ id: peer }, { id: "bad" }], type: 3 }, { recipients: Array(33).fill({ id: peer }), type: 3 },
        { hidden: true }, { nsfw: true }, { deleted: true }, { is_message_request: true }, { is_spam: true },
        { message_request_timestamp: "2026-12-10T12:00:00Z" }
    ]) {
        f.channel(dm, patch);
        assert.equal(await f.read(dm), undefined, JSON.stringify(patch));
        assert.deepEqual(f.calls.at(-1).rows, []);
    }
});

test("masks normalized credentials, spoilers, private links and controls before the 240-unit output bound", async t => {
    const f = fixture(t);
    const apiKey = "ghp_Ab3dF7kM2nP4qR6suV8WxY9Z0a1b2c3d4e5";
    const pairing = "ＭＣＤＢ１．" + "A".repeat(32) + "." + "b".repeat(64);
    const values = [
        ["Toi\u202E   ami\n\tici", "Toi ami ici"],
        ["Un début ||contenu privé||", "[spoiler masqué]"],
        ["Visite https://cdn.discordapp.com/attachments/1/2/file?ex=signed", "[lien masqué]"],
        ["Même sans schéma media.discordapp.net/attachments/1/2/privé", "[lien masqué]"],
        ["Chemin /ephemeral-attachments/1/2/privé", "[lien masqué]"],
        ["Adresse encodée https%3a%2f%2fmedia%2ediscordapp%2enet%2f1", "[lien masqué]"],
        ["Association " + pairing, "[donnée sensible masquée]"],
        ["Cas inhabituel Bearer 1234567890ABCDEF", "[donnée sensible masquée]"],
        ["Session mfa." + "u".repeat(20), "[donnée sensible masquée]"],
        ["Session " + "x".repeat(20) + "." + "s".repeat(5) + "." + "y".repeat(20), "[donnée sensible masquée]"],
        [`Salut <@${peer}>`, "Salut [mention masquée]"],
        ["x".repeat(245) + " " + apiKey, "[donnée sensible masquée]"],
        ["x".repeat(238) + "🙂" + "z".repeat(100), "x".repeat(238) + "…"]
    ];
    for (const [index, [content]] of values.entries()) f.add(index + 1, content);
    const rows = await f.read();
    assert.deepEqual(rows.map(row => row.text), values.map(value => value[1]).reverse());
    assert.ok(rows.every(row => row.text.length <= 240));
    assert.doesNotMatch(JSON.stringify(rows), /https|signature|ghp_|mcdb1|contenu privé|\u202e/iu);
});

test("distinguishes empty from unproven, has no cross-scope fallback, and stops at the finite candidate window", async t => {
    const f = fixture(t);
    assert.deepEqual(await f.read(), []);
    assert.deepEqual(await f.read(dm), []);
    assert.equal(await f.read({ ...scope, channelId: otherChannel }), undefined);
    assert.equal(await f.read({ ...scope, channelId: "invalid" }), undefined);
    f.add(0, "Outside the bounded recent slice");
    for (let i = 1; i <= 80; i++) f.add(i, "Hidden", scope, { flags: 1 << 6 });
    assert.deepEqual(await f.read(), []);
});

test("only reads a categorized channel when its exact cached category is visibly safe", async t => {
    const f = fixture(t);
    const category = { ...scope, channelId: otherChannel };
    f.channel(scope, { parent_id: category.channelId });
    f.add(1, "Catégorie vérifiée");
    assert.equal(await f.read(), undefined);
    f.channel(category, { type: 4, nsfw: true });
    assert.equal(await f.read(), undefined);
    f.channel(category, { type: 4, flags: 1 << 17 });
    assert.equal(await f.read(), undefined);
    f.channel(category, { type: 4, nsfw: false });
    assert.deepEqual((await f.read()).map(row => row.text), ["Catégorie vérifiée"]);
});
