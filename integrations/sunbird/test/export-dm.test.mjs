/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerExportDm } from "../export-dm.mts";

const account = "123456789012345679";
const otherAccount = "223456789012345679";
const channel = "323456789012345679";
const otherChannel = "423456789012345679";
const guild = "523456789012345679";
const now = Date.parse("2026-12-11T12:00:00Z");
const key = (prefix, id) => `${prefix.padStart(20, "0")}:${id.padStart(20, "0")}`;

function fixture(t, {
    channelType = 1, save = true, enabled = true, choose, result = "saved",
    native = false, pickFormat, withCommands = true, omitGuild = false
} = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB);");
    const insert = (table, name, value) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(name, Buffer.from(JSON.stringify(value)));
    const place = { channelId: channel, currentUserId: account, ...(!omitGuild && { guildId: null }) };
    insert("meta", "me", { id: account });
    insert("channels", key("0", channel), { id: channel, type: channelType });
    insert("channels", key("0", otherChannel), { id: otherChannel, type: 1 });
    const opened = [];
    const saved = [];
    const queries = [];
    const replies = [];
    const selections = [];
    const toasts = [];
    const headers = [];
    const settings = {};
    let schema, command, switchAccount, unload, removed = 0, headersRemoved = 0;
    const module = registerExportDm({
        settings: { define(spec) {
            schema = spec;
            for (const [key, definition] of Object.entries(spec)) settings[key] = definition.default;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            const binds = Object.fromEntries(args.map((value, index) => [`?${index + 1}`, value]));
            queries.push({ args, plan: db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(binds).map(row => row.detail) });
            return db.prepare(query).all(binds);
        } },
        commands: withCommands ? { register(spec) { command = spec; return () => { removed++; }; } } : undefined,
        ui: {
            currentPlace: () => ({ ...place }),
            async showSheet(sheet) { opened.push(sheet); return choose?.(controls) ?? 0; },
            ...(native && {
                async choose(options) { selections.push(options); return pickFormat?.(controls) ?? 0; },
                toast(text) { toasts.push(text); },
                addHeaderButton(spec) { headers.push(spec); return () => { headersRemoved++; }; }
            }),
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
    return {
        module, command, schema, run, opened, saved, queries, replies, controls, selections, toasts, headers,
        removed: () => removed, headersRemoved: () => headersRemoved,
        toggle(key, value) { settings[key] = value; schema[key].onChange(); }
    };
}

test("exports only the selected account's exact DM row and safe current text in chronological order", async t => {
    const f = fixture(t);
    const first = f.controls.insertMessage(1, "Bonjour 👋\nCette ligne est visible", {
        attachments: [{ id: otherChannel, filename: "private-media.jpg", size: 12 }]
    });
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
    assert.deepEqual(f.queries[0].args, [account, key("0", channel), channel, "", channel.padStart(20, "0"), "0"]);
    assert.match(f.queries[0].plan.join("\n"), /SEARCH messages USING INDEX.*\(k>\? AND k<\?\)/);
    assert.ok(f.saved[0].handed.every(byte => byte === 0));
});

test("attachment information is optional and available in all formats for visible messages in the active DM", async t => {
    const f = fixture(t);
    const visible = { id: account, filename: "notes<2026>.pdf", size: 42, flags: 0,
        url: "https://cdn.discordapp.com/attachments/1/2/file.txt?hm=never-export-this", description: "private-metadata" };
    const files = [
        visible, { ...visible, id: channel, filename: "SPOILER_hidden.png" },
        { ...visible, id: otherAccount, filename: "hidden-flag.png", flags: 8 },
        { ...visible, id: otherAccount, filename: "temporary.png", ephemeral: true },
        { ...visible, id: guild, filename: "spoiler-field.png", spoiler: true },
        { ...visible, id: otherChannel, filename: "bad-flags.png", flags: "0" },
        { ...visible, id: otherChannel, filename: "bad-name\u0000.png" },
        { ...visible, id: otherChannel, filename: "https://download.invalid/hidden.txt" },
        "malformed"
    ];
    const id = f.controls.insertMessage(1, "", { attachments: files });
    f.controls.insertMessage(2, "||masqué||", { attachments: [{ ...visible, filename: "hidden-message.pdf" }] });
    f.controls.insertMessage(3, "", { attachments: [{ ...visible, filename: "foreign-message.pdf" }] }, otherChannel);
    assert.equal(f.schema.exportDmAttachmentInfo.default, false);
    f.toggle("exportDmAttachmentInfo", true);
    for (const format of ["json", "txt", "md", "html", "csv"]) {
        await f.run({ options: { format } });
        const content = f.saved.at(-1).copied.toString("utf8");
        assert.match(f.opened.at(-1).text, /noms et tailles/);
        assert.doesNotMatch(f.opened.at(-1).text, /notes<2026>/);
        assert.doesNotMatch(content, /private-metadata|never-export-this|hidden|temporary|bad-flags|bad-name|foreign-message/);
        if (format === "json") {
            const [attachmentOnly, maskedMessage] = JSON.parse(content).messages;
            assert.equal(attachmentOnly.id, id);
            assert.equal(attachmentOnly.content, "");
            assert.deepEqual(attachmentOnly.attachments, [{ filename: "notes<2026>.pdf", size: 42 }]);
            assert.equal(maskedMessage.attachments, undefined);
        } else if (format === "html") {
            assert.match(content, /notes&lt;2026&gt;\.pdf \(42 octets\)/);
            assert.doesNotMatch(content, /<(?:a\s|img\s|audio\s|video\s)/);
        } else {
            assert.match(content, /notes<2026>\.pdf \(42 octets\)/);
            if (format === "csv") assert.ok(content.startsWith("ID,Timestamp,AuthorName,Content,Attachments\r\n"));
        }
        assert.ok(f.saved.at(-1).handed.every(byte => byte === 0));
    }
});

test("cancels the export if visible attachment metadata changes while the confirmation is open", async t => {
    const attachment = { id: otherChannel, filename: "ancienne.pdf", size: 42 };
    const f = fixture(t, { choose(controls) {
        controls.insertMessage(1, "", { attachments: [{ ...attachment, filename: "nouvelle.pdf" }] });
        return 0;
    } });
    f.toggle("exportDmAttachmentInfo", true);
    f.controls.insertMessage(1, "", { attachments: [attachment] });
    await f.run({ options: { format: "json" } });
    assert.deepEqual(f.saved, []);
    assert.match(f.replies.at(-1), /cache a changé/);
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

test("exports an actual native DM without guildId from settings and Backpack without commands", async t => {
    let pick = 0;
    const f = fixture(t, { native: true, withCommands: false, omitGuild: true, pickFormat: () => pick });
    f.controls.insertMessage(1, "Bonjour du DM");
    assert.equal(f.command, undefined);
    assert.equal(f.schema.exportDmOpen.type, "button");
    f.schema.exportDmOpen.onPress();
    await setImmediate();
    assert.deepEqual(f.selections[0].options, ["Texte", "JSON", "CSV", "Markdown", "HTML sans contenu distant"]);
    assert.equal(f.saved[0].filename, "midnightcord-dm-2026-12-11.txt");
    assert.doesNotMatch(f.opened[0].text, /Bonjour du DM/);
    assert.match(f.toasts.at(-1), /enregistré/);
    pick = 4;
    f.module.buttons[0].onPress();
    await setImmediate();
    const saved = f.saved.at(-1);
    assert.match(saved.filename, /\.html$/);
    assert.match(saved.copied.toString(), /Bonjour du DM/);
    assert.ok(saved.handed.every(byte => byte === 0));
    assert.deepEqual(f.replies, []);
});

test("cancelled and stale native format selectors read no messages and serialize concurrent exports", async t => {
    let resume;
    const f = fixture(t, { native: true, omitGuild: true, pickFormat() {
        return new Promise(resolve => { resume = resolve; });
    } });
    f.controls.insertMessage(1, "Texte privé");
    const start = () => f.schema.exportDmOpen.onPress();
    start();
    start();
    await f.run();
    assert.equal(f.selections.length, 1);
    assert.deepEqual(f.queries, []);
    assert.match(f.replies.at(-1), /déjà en cours/);
    resume(-1);
    await setImmediate();
    assert.equal(f.opened.length, 0);

    for (const move of [
        () => { f.controls.place.channelId = otherChannel; },
        () => { f.toggle("exportDmEnabled", false); f.toggle("exportDmEnabled", true); }
    ]) {
        start();
        move();
        resume(0);
        await setImmediate();
        f.controls.place.channelId = channel;
    }
    assert.equal(f.selections.length, 3);
    assert.deepEqual(f.queries, []);
    assert.deepEqual(f.opened, []);
    assert.deepEqual(f.saved, []);
});

test("the optional toolbar control has a verified DM scope and unregisters on disable or unload", async t => {
    const f = fixture(t, { native: true });
    f.controls.insertMessage(1, "DM sélectionné");
    assert.equal(f.schema.exportDmHeaderButton.default, false);
    f.module.refresh();
    assert.deepEqual(f.headers, []);
    f.toggle("exportDmHeaderButton", true);
    assert.equal(f.headers.length, 1);

    f.controls.place.guildId = guild;
    f.headers[0].onPress();
    assert.deepEqual(f.selections, []);
    assert.deepEqual(f.queries, []);
    assert.match(f.toasts.at(-1), /Ouvre la conversation privée/);

    delete f.controls.place.guildId;
    f.headers[0].onPress();
    await setImmediate();
    assert.equal(f.saved.length, 1);

    f.toggle("exportDmEnabled", false);
    assert.equal(f.headersRemoved(), 1);
    assert.deepEqual(f.module.buttons, []);
    f.headers[0].onPress();
    assert.equal(f.selections.length, 1);

    f.toggle("exportDmEnabled", true);
    assert.equal(f.headers.length, 2);
    f.controls.unload();
    f.headers[1].onPress();
    assert.equal(f.headersRemoved(), 2);
    assert.equal(f.selections.length, 1);
});
