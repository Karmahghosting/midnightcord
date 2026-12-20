/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { createGifOriginalMessage } from "../gif-teams-original-message.mts";
import { logCacheKey } from "../message-log-cache-scope.mts";

const account = "123456789012345678", guild = "223456789012345678", channel = "323456789012345678";
const author = "423456789012345678", other = "523456789012345678";
const mid = index => "623456789012345" + String(index).padStart(3, "0");
const url = "https://media.tenor.com/Abcd1234/lune.gif";
const gif = { url, src: "https://media.tenor.com/Xyz12345/preview.gif", id: other };
const destination = (server, id) => `discord://-/channels/${server ?? "@me"}/${channel}/${id}`;

function fixture(t, guildId = guild) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "guilds", "members", "messages", "relationships"]) {
        db.exec(`CREATE TABLE ${table}(k TEXT PRIMARY KEY, v BLOB) WITHOUT ROWID`);
    }
    const put = (table, key, value) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?,?)`).run(key, Buffer.from(JSON.stringify(value)));
    const message = (index, fields, key = logCacheKey(channel, mid(index))) => put("messages", key, {
        id: mid(index), type: 0, author: { id: author }, channel_id: channel, guild_id: guildId, content: url, ...fields
    });
    const room = fields => put("channels", logCacheKey(guildId ?? "0", channel), {
        id: channel, guild_id: guildId, type: guildId ? 0 : 1, permission_overwrites: [], ...fields
    });
    const permissions = bits => put("guilds", guild.padStart(20, "0"), {
        id: guild, owner_id: other, roles: [{ id: guild, permissions: String(bits) }]
    });
    put("meta", "me", { id: account });
    put("members", logCacheKey(guild, account), { user_id: account, roles: [] });
    permissions(1024 | 65536);
    room();
    const opened = [], reads = [], results = [];
    const place = { currentUserId: account, channelId: channel, guildId };
    const state = { active: true, foreground: account, afterRead: async () => {} };
    const host = {
        discord: { foregroundUser: () => state.foreground },
        ui: { currentPlace: () => ({ ...place }), openUrl: link => opened.push(link) },
        stores: { async sql(query, ...args) {
            assert.ok(!query.includes(url));
            reads.push(query);
            const rows = db.prepare(query).all(Object.fromEntries(args.map((value, i) => [i + 1, value])));
            results.push(rows);
            await state.afterRead(reads.length);
            return rows;
        } }
    };
    const open = createGifOriginalMessage(host, account, gif, () => state.active);
    assert.equal(typeof open, "function");
    return { put, message, permissions, room, state, place, host, open, reads, results, opened };
}

test("only a click finds an exact visible URL and rechecks the same message before navigation", async t => {
    const f = fixture(t);
    f.message(1);
    f.message(2, { type: 19, content: "private-message-text", embeds: [{ type: "gifv", url }] });
    f.message(3, { content: gif.src });
    assert.equal(f.reads.length, 0);
    assert.equal(await f.open(), "opened");
    assert.deepEqual(f.opened, [destination(guild, mid(2))]);
    assert.equal(f.reads.length, 3);
    assert.ok(!JSON.stringify(f.results).includes("private-message-text"));
    assert.ok(!JSON.stringify(f.results).includes(url));
});

test("normal guild messages and direct or group messages support attachments, video, image and plain URL", async t => {
    for (const [server, type, fields] of [
        [guild, 0, { content: `\n${url}  ` }],
        [null, 1, { attachments: [{ filename: "a.gif", url }] }],
        [null, 3, { embeds: [{ type: "video", video: { url } }] }],
        [guild, 0, { embeds: [{ type: "image", image: { url } }] }]
    ]) {
        const f = fixture(t, server);
        f.room({ type });
        f.message(1, { content: "", ...fields });
        assert.equal(await f.open(), "opened");
        assert.deepEqual(f.opened, [destination(server, mid(1))]);
    }
});

test("unrelated links, hidden or synthetic messages, mismatched keys and blocked authors cannot navigate", async t => {
    const f = fixture(t);
    for (const fields of [
        { content: url + "?x=1" }, { content: "prefix" + url }, { content: gif.src }, { content: `||${url}||` },
        { content: "", embeds: [{ type: "rich", url }] },
        { content: "", embeds: [{ type: "gifv", image: { proxy_url: url } }] },
        { content: "", attachments: [{ filename: "SPOILER_a.gif", url }] },
        { content: "", attachments: [{ url, ephemeral: true }] },
        { content: "", attachments: [{ proxy_url: url }] },
        { id: mid(3) }, { deleted: true }, { deleted_at: "today" }, { redacted: true }, { hidden: true },
        { unavailable: true }, { ephemeral: true }, { flags: 4 }, { flags: 64 }, { flags: 32768 }, { author: { id: "0" } },
        { type: 1 }, { channel_id: other }, { guild_id: other }, { extra: "x".repeat(262144) }
    ]) {
        f.message(1, fields);
        assert.equal(await f.open(), "missing");
    }
    f.message(1);
    f.put("relationships", author, { id: author, type: 2 });
    assert.equal(await f.open(), "missing");
    f.put("relationships", author, { id: author, type: 1, user_ignored: true });
    assert.equal(await f.open(), "missing");
    assert.deepEqual(f.opened, []);
});

test("the indexed search is limited to the last 100 messages before matching", async t => {
    const f = fixture(t);
    f.message(1);
    for (let i = 2; i <= 101; i++) f.message(i, { content: "other" });
    assert.equal(await f.open(), "missing");
    f.message(2);
    assert.equal(await f.open(), "opened");
    assert.deepEqual(f.opened, [destination(guild, mid(2))]);
});

test("cache ownership, membership, history and channel visibility are mandatory", async t => {
    for (const change of [
        f => f.put("meta", "me", { id: other }),
        f => f.put("members", logCacheKey(guild, account), { user_id: other, roles: [] }),
        f => f.permissions(1024), f => f.permissions(65536),
        f => f.room({ permission_overwrites: [{ id: account, type: 1, deny: "65536", allow: "0" }] }),
        f => f.room({ hidden: true }), f => f.room({ deleted: true }), f => f.room({ nsfw: true }),
        f => f.room({ id: other }), f => f.room({ guild_id: other }), f => f.room({ type: 12 })
    ]) {
        const f = fixture(t);
        f.message(1);
        change(f);
        assert.equal(await f.open(), "unavailable");
        assert.equal(f.reads.length, 1);
        assert.deepEqual(f.opened, []);
    }
    const f = fixture(t, null);
    f.room({ hidden: true });
    f.message(1);
    assert.equal(await f.open(), "unavailable");
    assert.deepEqual(f.opened, []);
});

test("switches, dismissal, data changes, revoked permissions and repeated clicks cannot open stale links", async t => {
    for (const change of [
        f => { f.place.currentUserId = other; }, f => { f.state.foreground = other; },
        f => { f.place.channelId = other; }, f => { f.place.guildId = null; }, f => { f.state.active = false; }
    ]) {
        const f = fixture(t);
        f.message(1);
        f.state.afterRead = pass => { if (pass === 3) change(f); };
        const first = f.open();
        assert.equal(await f.open(), "busy");
        assert.equal(await first, "stale");
        assert.deepEqual(f.opened, []);
    }
    for (const change of [f => f.message(1, { content: "edited" }), f => f.permissions(0)]) {
        const f = fixture(t);
        f.message(1);
        f.state.afterRead = pass => {
            if (pass !== 2) return;
            f.message(2);
            change(f);
        };
        assert.ok(["missing", "unavailable"].includes(await f.open()));
        assert.deepEqual(f.opened, []);
    }
});

test("missing capabilities, untrusted links and absent foreground identity hide the command", t => {
    const { host, state } = fixture(t);
    for (const candidate of ["javascript:alert(1)", url + "#fragment", "https://localhost/a.gif",
        "https://cdn.discordapp.com/attachments/1/2/a.gif?ex=1&hm=secret"]) {
        assert.equal(createGifOriginalMessage(host, account, { url: candidate }, () => true), undefined);
    }
    assert.equal(createGifOriginalMessage({ ...host, stores: undefined }, account, gif, () => true), undefined);
    state.foreground = null;
    assert.equal(createGifOriginalMessage(host, account, gif, () => true), undefined);
});

test("a missing cache, throwing page guard or invalid database result cannot supply a link", async t => {
    const f = fixture(t);
    const expired = createGifOriginalMessage(f.host, account, gif, () => { throw new Error("panel closed"); });
    assert.equal(await expired(), "stale");
    assert.equal(f.reads.length, 0);
    f.host.stores.sql = async () => { throw new Error("cache unavailable"); };
    assert.equal(await f.open(), "unavailable");
    const direct = fixture(t, null);
    direct.host.stores.sql = async () => [{ message: mid(1) + "/bogus" }];
    assert.equal(await direct.open(), "unavailable");
    assert.deepEqual(f.opened, []);
    assert.deepEqual(direct.opened, []);
});
