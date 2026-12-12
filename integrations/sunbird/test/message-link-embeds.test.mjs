/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerMessageLinkEmbeds } from "../message-link-embeds.mts";

const user = "123456789012345678";
const otherUser = "223456789012345678";
const guild = "323456789012345678";
const otherGuild = "423456789012345678";
const channel = "523456789012345678";
const otherChannel = "623456789012345678";
const source = "723456789012345678";
const first = "823456789012345678";
const second = "923456789012345678";
const third = "923456789012345679";
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");
const link = (id, location = guild, room = channel) => `https://discord.com/channels/${location}/${room}/${id}`;

function fixture(t, { enabled = true, nativeDesktop = false, nativeDeleted } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages"]) {
        db.exec(`CREATE TABLE ${table} (k TEXT NOT NULL PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID`);
    }
    const put = (table, id, value) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`)
        .run(id, Buffer.from(JSON.stringify(value)));
    put("meta", "me", { id: user });
    put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0 });

    const place = { currentUserId: user, guildId: guild, channelId: channel };
    const settings = { messageLinkEmbedsEnabled: enabled };
    const queries = [];
    const draws = [];
    const handlers = {};
    let accessory, switchAccount, unload, schema, pending;
    const host = {
        settings: { define(spec) {
            schema = spec;
            settings.messageLinkEmbedsEnabled = spec.messageLinkEmbedsEnabled.default;
            return settings;
        } },
        ui: {
            ...(nativeDesktop && { isNativeDesktopMessageAccessory: true }),
            ...(nativeDeleted && { wasNativeMessageDeleted(account, id) { return account === user && nativeDeleted.has(id); } }),
            currentPlace() { return { ...place }; },
            addMessageAccessory(spec) {
                accessory = spec;
                return Object.assign(() => { draws.push("removed"); }, { update(id) { draws.push(id); } });
            }
        },
        stores: { async sql(query, ...values) {
            queries.push(values);
            const args = Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value]));
            const rows = db.prepare(query).all(args);
            if (pending) await pending;
            return rows;
        } },
        gateway: { messageUpdate: "messageUpdate", messageDelete: "messageDelete", messageDeleteBulk: "messageDeleteBulk" },
        on(name, run) { handlers[name] = run; },
        onAccountSwitch(change) { switchAccount = change; },
        onUnload(cleanup) { unload = cleanup; }
    };
    const module = registerMessageLinkEmbeds(host, { enabled });
    return {
        module, host, place, queries, draws, handlers,
        get schema() { return schema; },
        get accessory() { return accessory; },
        toggle(value) { settings.messageLinkEmbedsEnabled = value; schema.messageLinkEmbedsEnabled.onChange(); },
        defer(promise) { pending = promise; },
        switchTo(value) { place.currentUserId = value; switchAccount(value); },
        unload() { unload(); },
        put,
        message(id, content, extra = {}) {
            const value = { id, channel_id: channel, guild_id: guild, type: 0, content, ...extra };
            put("messages", key(channel, id), value);
            return value;
        },
        render(message, context = {}) {
            return accessory.render({ ...place, message, messageId: message.id, ...context });
        }
    };
}

test("adds an opt-in plain accessible accessory and deduplicates same-channel links before reading", async t => {
    const f = fixture(t, { enabled: false });
    assert.equal(f.module.title, "MessageLinkEmbeds");
    assert.equal(f.accessory.placement, "content");
    assert.equal(f.schema.messageLinkEmbedsEnabled.default, false);
    f.message(first, "Message d’origine\navec deux lignes");
    f.message(second, "Autre message");
    f.message(third, "Hors limite");
    const old = link(first).replace("discord.com", "canary.discord.com");
    const message = f.message(source, `${link(first)} ${old} (${link(second)}) ${link(third)}`);
    assert.equal(await f.render(message), undefined);
    assert.deepEqual(f.queries, []);
    f.toggle(true);
    assert.deepEqual(await f.render(message), { text: "Message lié · Message d’origine avec deux lignes\nMessage lié · Autre message" });
    assert.equal(f.queries.length, 1);
    assert.deepEqual(JSON.parse(f.queries[0][4]).map(([id]) => id), [source, first, second]);
    f.unload();
    assert.equal(f.draws.at(-1), "removed");
    assert.equal(await f.render(message), undefined);
});

test("coalesces repeated native renders and refreshes the preview after a linked message changes", async t => {
    const f = fixture(t, { nativeDesktop: true });
    const message = f.message(source, link(first));
    f.message(first, "Message original");
    const initial = f.render(message);
    assert.equal(f.render(message), initial);
    assert.deepEqual(await initial, { text: "Message lié · Message original" });
    assert.deepEqual(f.render(message), { text: "Message lié · Message original" });
    assert.equal(f.queries.length, 1);

    f.message(first, "Message révisé");
    f.handlers.messageUpdate({ id: first, channel_id: channel }, true);
    assert.equal(f.draws.at(-1), source);
    assert.deepEqual(await f.render(message), { text: "Message lié · Message révisé" });
    assert.equal(f.queries.length, 2);
});

test("hides a deleted source or linked message before SQLite commits its deletion", async t => {
    const f = fixture(t, { nativeDesktop: true });
    const message = f.message(source, `${link(first)} ${link(second)}`);
    f.message(first, "Ancien contenu");
    f.message(second, "Autre message");
    assert.deepEqual(await f.render(message), { text: "Message lié · Ancien contenu\nMessage lié · Autre message" });

    f.handlers.messageDelete({ id: first, channel_id: channel, guild_id: guild });
    const repaint = f.render(message);
    f.message(first, "Ancien contenu", { deleted: true });
    assert.deepEqual(await repaint, { text: "Message lié · Autre message" });
    assert.deepEqual(JSON.parse(f.queries.at(-1)[4]).map(([id]) => id), [source, second]);

    f.handlers.messageDeleteBulk({ ids: [source, second], channel_id: channel });
    assert.equal(await f.render(message), undefined);
    assert.equal(f.queries.length, 2);
});

test("native tombstones override the short repaint memo and a response already in flight", async t => {
    const nativeDeleted = new Set();
    const f = fixture(t, { nativeDesktop: true, nativeDeleted });
    const message = f.message(source, `${link(first)} ${link(second)}`);
    f.message(first, "Ancien contenu");
    f.message(second, "Autre message");
    assert.deepEqual(await f.render(message), { text: "Message lié · Ancien contenu\nMessage lié · Autre message" });

    const barrier = Promise.withResolvers();
    f.defer(barrier.promise);
    nativeDeleted.add(first);
    const repaint = f.render(message);
    nativeDeleted.add(second);
    barrier.resolve();
    assert.equal(await repaint, undefined);
    assert.equal(await f.render(message), undefined);
    assert.deepEqual(JSON.parse(f.queries.at(-1)[4]).map(([id]) => id), [source, second]);
});

test("remembers a deletion in the previously viewed channel until its stale cache row disappears", async t => {
    const f = fixture(t);
    const message = f.message(source, link(first));
    f.message(first, "Ancien contenu");
    assert.ok(await f.render(message));
    f.place.channelId = otherChannel;
    f.handlers.messageDelete({ id: first, channel_id: channel, guild_id: guild });
    f.place.channelId = channel;
    assert.equal(await f.render(message), undefined);
    assert.equal(f.queries.length, 1);
});

test("does not read links hidden in spoilers, code or suppressed embeds, or links outside the open channel", async t => {
    const f = fixture(t);
    f.message(first, "Ne doit pas apparaître");
    for (const content of [
        "<" + link(first) + ">", "||" + link(first) + "||", "`" + link(first) + "`", link(first, otherGuild),
        link(first, guild, otherChannel), link(first, "@me"), link(source), link(first) + "?token=secret",
        "https://example.test/" + link(first), link(first) + ".bad", link(first) + "123", "x".repeat(4_001) + link(first)
    ]) assert.equal(await f.render(f.message(source, content)), undefined, content.slice(0, 100));
    for (const flags of [1 << 2, 1 << 6, 1 << 13, 1 << 15, -1]) {
        assert.equal(await f.render(f.message(source, link(first), { flags })), undefined);
    }
    assert.equal(await f.render(f.message(source, link(first)), { currentUserId: otherUser }), undefined);
    assert.equal(await f.render(f.message(source, link(first)), { channelId: otherChannel }), undefined);
    assert.deepEqual(f.queries, []);
});

test("verifies the live cache owner, source text and each linked message, without exposing restricted content", async t => {
    const f = fixture(t);
    const message = f.message(source, link(first));
    f.message(first, "Non visible");
    f.put("meta", "me", { id: otherUser });
    assert.equal(await f.render(message), undefined);
    f.put("meta", "me", { id: user });

    for (const restriction of [{ flags: 1 << 17 }, { nsfw: true }, { type: 3 }, { guild_id: otherGuild }]) {
        f.put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0, ...restriction });
        assert.equal(await f.render(message), undefined);
    }
    f.put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0 });
    for (const restriction of [
        { flags: 1 << 6 }, { deleted: true }, { deleted_at: "2026-01-01" }, { redacted: true },
        { channel_id: otherChannel }, { guild_id: otherGuild }, { webhook_id: otherUser }, { author: { system: true } }
    ]) {
        f.message(first, "Non visible", restriction);
        assert.equal(await f.render(message), undefined);
    }
    for (const text of [
        "mot ||secret||", "mot ｜｜secret｜｜", "password = 'fictionalOnly890Test'", "https://secrets.example.net/plans",
        "SC:nonpublic:SC", "𠮷".repeat(2_001), "texte\u202e"
    ]) {
        f.message(first, text);
        assert.equal(await f.render(message), undefined);
    }
    f.message(first, "Visible");
    f.message(source, "source modifiée");
    assert.equal(await f.render(message), undefined);
    f.message(source, link(first), { flags: 1 << 2 });
    assert.equal(await f.render(message), undefined, "a live cache suppression overrides a stale renderer context");
    f.message(source, link(first));
    assert.deepEqual(await f.render(message), { text: "Message lié · Visible" });
});

test("bounds a Unicode excerpt without splitting a surrogate pair and invalidates after a linked message changes", async t => {
    const f = fixture(t);
    const text = "a".repeat(278) + "💡" + " suite";
    f.message(first, text);
    const message = f.message(source, link(first));
    assert.deepEqual(await f.render(message), { text: "Message lié · " + "a".repeat(278) + "…" });
    f.message(first, "Nouveau contenu");
    f.handlers.messageUpdate({ id: first, channel_id: otherChannel, guild_id: guild });
    assert.deepEqual(f.draws, []);
    f.handlers.messageUpdate({ id: first, channel_id: channel, guild_id: guild });
    assert.deepEqual(f.draws, [source]);
    assert.deepEqual(await f.render(message), { text: "Message lié · Nouveau contenu" });
    f.message(first, "Nouveau contenu", { deleted: true });
    f.handlers.messageDeleteBulk({ ids: [first], channel_id: channel, guild_id: guild });
    assert.deepEqual(f.draws, [source, source]);
    assert.equal(await f.render(message), undefined);
});

test("drops in-flight results after an account switch, navigation, deletion or unload", async t => {
    for (const action of ["account", "channel", "delete", "unload"]) await t.test(action, async sub => {
        const f = fixture(sub);
        const barrier = Promise.withResolvers();
        f.defer(barrier.promise);
        f.message(first, "Ancien contenu");
        const pending = f.render(f.message(source, link(first)));
        assert.equal(f.queries.length, 1);
        if (action === "account") f.switchTo(otherUser);
        if (action === "channel") f.place.channelId = otherChannel;
        if (action === "delete") f.handlers.messageDelete({ id: first, channel_id: channel, guild_id: guild });
        if (action === "unload") f.unload();
        barrier.resolve();
        assert.equal(await pending, undefined);
    });
});
