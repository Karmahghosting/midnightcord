/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { registerExportDm } from "../export-dm.mts";

const account = "123456789012345679";
const otherAccount = "223456789012345679";
const channel = "323456789012345679";
const otherChannel = "423456789012345679";
const guild = "523456789012345679";
const now = Date.parse("2026-12-11T12:00:00Z");
const key = (prefix, id) => `${prefix.padStart(20, "0")}:${id.padStart(20, "0")}`;

function fixture(t, { channelType = 1, save = true, enabled = true, choose, result = "saved" } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB);");
    const insert = (table, name, value) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(name, Buffer.from(JSON.stringify(value)));
    const place = { channelId: channel, guildId: null, currentUserId: account };
    insert("meta", "me", { id: account });
    insert("channels", key("0", channel), { id: channel, type: channelType });
    insert("channels", key("0", otherChannel), { id: otherChannel, type: 1 });
    const opened = [];
    const saved = [];
    const queries = [];
    const replies = [];
    let command, switchAccount, unload, removed = 0;
    const module = registerExportDm({
        settings: { define(schema) { return { exportDmEnabled: schema.exportDmEnabled.default }; } },
        stores: { async sql(query, ...args) {
            const binds = Object.fromEntries(args.map((value, index) => [`?${index + 1}`, value]));
            queries.push({ args, plan: db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(binds).map(row => row.detail) });
            return db.prepare(query).all(binds);
        } },
        commands: { register(spec) { command = spec; return () => { removed++; }; } },
        ui: {
            currentPlace: () => ({ ...place }),
            async showSheet(sheet) { opened.push(sheet); return choose?.(controls) ?? 0; },
            ...(save && { async offerFileDownload(file) {
                saved.push({ filename: file.filename, copied: Buffer.from(file.data), handed: file.data });
                return result;
            } })
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled }, () => now);
    function insertMessage(index, content, payload = {}, channelId = channel) {
        const id = String(725000000000000000n + BigInt(index));
        insert("messages", key(channelId, id), {
            id, channel_id: channelId, author: { global_name: "Élodie" }, type: 0, flags: 0, content, ...payload
        });
        return id;
    }
    const controls = {
        place, switchAccount, unload, insertMessage,
        updateIdentity(id) { insert("meta", "me", { id }); },
        deleteMessage(id) { db.prepare("DELETE FROM messages WHERE k=?").run(key(channel, id)); }
    };
    async function run(options = {}) {
        const returned = await command.execute("", {
            currentUserId: account, channelId: channel,
            reply(value) { replies.push(value); return "local"; }, ...options
        });
        assert.equal(returned, undefined, "a returned command result could publish to Discord");
    }
    return { module, command, run, opened, saved, queries, replies, controls, removed: () => removed };
}

test("exports only the selected account's exact DM row and safe current text in chronological order", async t => {
    const f = fixture(t);
    const first = f.controls.insertMessage(1, "Bonjour 👋\nCette ligne est visible", { attachments: [{ filename: "private-media.jpg" }] });
    const latest = f.controls.insertMessage(2, "Réponse visible", { type: 19, referenced_message: { content: "nested-deleted-text" } });
    f.controls.insertMessage(3, "outside active DM", {}, otherChannel);
    f.controls.insertMessage(4, "type system", { type: 4 });
    f.controls.insertMessage(5, "ephemeral plaintext", { flags: 64 });
    f.controls.insertMessage(6, "redacted plaintext", { redacted: true });
    f.controls.insertMessage(7, "deleted plaintext", { deleted_at: "2026-12-11" });
    f.controls.insertMessage(8, "wrong account-guild", { guild_id: guild });
    f.controls.insertMessage(9, "wrong physical id", { id: first });
    f.controls.insertMessage(10, "wrong physical channel", { channel_id: otherChannel });
    f.controls.insertMessage(11, "invisible partial", { flags: 128 });
    f.controls.insertMessage(12, "||spoiler plaintext|| text");
    f.controls.insertMessage(13, "prefix ||spoiler unclosed");
    f.controls.insertMessage(14, "https://cdn.discordapp.com/attachments/1/2/file.txt?hm=never-export-this");
    f.controls.insertMessage(15, "hidden\0plaintext");

    await f.run({ currentUserId: null, options: { format: "json" } });
    assert.equal(f.saved[0].filename, "midnightcord-dm-2026-12-11.json");
    const content = f.saved[0].copied.toString();
    const exported = JSON.parse(content);
    assert.equal(exported.source, "local-cache");
    assert.equal(exported.channelId, channel);
    assert.deepEqual(exported.messages.map(({ content }) => content), [
        "Bonjour 👋\nCette ligne est visible", "Réponse visible", "[message contenant un spoiler masqué]",
        "[message contenant un spoiler masqué]", "[message contenant une donnée sensible masquée]"
    ]);
    assert.equal(exported.messages[0].author, "Élodie");
    assert.deepEqual(exported.messages.slice(0, 2).map(row => row.id), [first, latest]);
    assert.doesNotMatch(content, /private-media|nested-deleted-text|outside active DM|plaintext|never-export-this|wrong physical/);
    assert.doesNotMatch(f.opened[0].text, /Élodie|Bonjour|Réponse visible/);
    assert.equal(f.queries.length, 2);
    assert.deepEqual(f.queries[0].args, [account, channel.padStart(20, "0"), channel]);
    assert.match(f.queries[0].plan.join("\n"), /SEARCH messages USING INDEX.*\(k>\? AND k<\?\)/);
    assert.ok(f.saved[0].handed.every(byte => byte === 0));
});

test("the native DM export command saves Markdown, CSV, and standalone HTML", async t => {
    const f = fixture(t);
    const id = f.controls.insertMessage(1, "Bonjour <b>👋</b>\nLigne suivante", { author: { global_name: "=Élodie" } });
    f.controls.insertMessage(2, "||masqué||");
    assert.deepEqual(f.command.options[0].choices.map(option => option.value), ["txt", "json", "csv", "md", "html"]);

    for (const format of ["md", "csv", "html"]) {
        await f.run({ options: { format } });
        const saved = f.saved.at(-1);
        assert.equal(saved.filename, "midnightcord-dm-2026-12-11." + format);
        assert.ok(saved.handed.every(byte => byte === 0));
        const text = saved.copied.toString("utf8");
        assert.match(text, /message contenant un spoiler masqué/);
        assert.doesNotMatch(text, /\|\|masqué\|\|/);
        if (format === "md") assert.match(text, /Bonjour <b>👋<\/b>/);
        if (format === "html") assert.match(text, /Bonjour &lt;b&gt;👋&lt;\/b&gt;/);
        if (format === "csv") {
            assert.ok(text.startsWith("ID,Timestamp,AuthorName,Content\r\n"));
            assert.ok(text.includes('"' + id + '"'));
            assert.ok(text.includes("\"'=Élodie\""));
        }
    }
});

test("rejects a guild, unsupported channel type, malformed context, absent file capability or wrong cache account", async t => {
    const missing = fixture(t, { save: false });
    assert.equal(missing.module, undefined);
    assert.equal(missing.command, undefined);

    const incompatible = fixture(t, { channelType: 0 });
    incompatible.controls.insertMessage(1, "not a DM");
    await incompatible.run();
    assert.equal(incompatible.opened.length, 0);
    assert.equal(incompatible.saved.length, 0);

    const f = fixture(t);
    f.controls.insertMessage(1, "correct row, wrong view");
    await f.run({ channelId: otherChannel });
    await f.run({ currentUserId: otherAccount });
    f.controls.place.guildId = guild;
    await f.run();
    assert.deepEqual(f.queries, []);
    f.controls.place.guildId = null;
    f.controls.updateIdentity(otherAccount);
    await f.run();
    assert.equal(f.queries.length, 1);
    assert.deepEqual(f.opened, []);
    assert.deepEqual(f.saved, []);
});

test("selects at most the latest 100 cached text messages from an open group DM", async t => {
    const f = fixture(t, { channelType: 3 });
    for (let index = 1; index <= 105; index++) f.controls.insertMessage(index, `ligne ${index}`);
    await f.run();
    const content = f.saved[0].copied.toString();
    assert.match(f.opened[0].text, /100 messages texte/);
    assert.equal(f.saved[0].filename, "midnightcord-dm-2026-12-11.txt");
    assert.doesNotMatch(content, /ligne [1-5]\n/);
    assert.equal(content.match(/ligne \d+/g).length, 100);
    assert.ok(content.indexOf("ligne 6\n") < content.indexOf("ligne 105\n"));
});

test("cancel, cached deletion, account switch, navigation or unload is checked before handing bytes to the native picker", async t => {
    for (const outcome of ["cancel", "delete", "switch", "navigate", "unload"]) await t.test(outcome, async sub => {
        let id;
        const f = fixture(sub, { choose(controls) {
            if (outcome === "cancel") return 1;
            if (outcome === "delete") controls.deleteMessage(id);
            if (outcome === "switch") controls.switchAccount(otherAccount);
            if (outcome === "navigate") controls.place.channelId = otherChannel;
            if (outcome === "unload") controls.unload();
            return 0;
        } });
        id = f.controls.insertMessage(1, "sensitive-local-content");
        await f.run();
        assert.deepEqual(f.saved, []);
        if (outcome === "delete") assert.match(f.replies.at(-1), /cache a changé/);
        else assert.deepEqual(f.replies, []);
        if (outcome === "unload") assert.equal(f.removed(), 1);
    });
});
