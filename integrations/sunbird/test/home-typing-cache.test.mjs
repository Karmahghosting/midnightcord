/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const sql = readFileSync(new URL("../home-typing/src/private-channel.sql", import.meta.url), "utf8");
const account = "123456789012345679";
const channel = "323456789012345679";
const author = "423456789012345679";
const otherUser = "523456789012345679";
const guild = "623456789012345679";
const outsider = "823456789012345679";
const privateKey = "00000000000000000000:" + channel.padStart(20, "0");
const guildKey = guild.padStart(20, "0") + ":" + channel.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v BLOB NOT NULL)");
    db.exec("CREATE TABLE channels (k TEXT PRIMARY KEY, v BLOB NOT NULL)");
    db.prepare("INSERT INTO meta VALUES (?, ?)").run("me", Buffer.from(JSON.stringify({ id: account })));
    const write = db.prepare("INSERT OR REPLACE INTO channels VALUES (?, ?)");
    const query = db.prepare(sql);
    query.setReturnArrays(true);
    return {
        saved: { id: channel, type: 1, recipients: [{ id: author }] },
        channel(value, key = privateKey) { write.run(key, Buffer.from(JSON.stringify(value))); },
        prove(id = channel, actor = author, owner = account) {
            return query.all({ "?1": owner, "?2": id, "?3": actor });
        }
    };
}

test("Accueil only lights for a recipient of the verified account's exact DM", t => {
    const cache = fixture(t);
    cache.channel(cache.saved, guildKey);
    assert.deepEqual(cache.prove(), []);
    cache.channel(cache.saved);
    assert.deepEqual(cache.prove(), [[1]]);
    assert.deepEqual(cache.prove(channel, outsider), []);
    assert.deepEqual(cache.prove(channel, author, otherUser), []);
    assert.deepEqual(cache.prove(otherUser), []);
    assert.deepEqual(cache.prove(channel, account), []);
    cache.channel({ ...cache.saved, recipients: [{ id: author }, { id: otherUser }] });
    assert.deepEqual(cache.prove(), []);
    cache.channel({ ...cache.saved, type: 3, recipients: [{ id: author }, { id: otherUser }] });
    assert.deepEqual(cache.prove(channel, otherUser), [[1]]);
});

test("Accueil rejects unavailable, removed and untrusted conversations", t => {
    const cache = fixture(t);
    for (const patch of [
        { id: otherUser }, { guild_id: guild }, { type: 0 }, { type: "1" },
        { hidden: true }, { deleted: true }, { redacted: true }, { unavailable: true },
        { flags: 131072 }, { is_message_request: true }, { is_spam: true }, { nsfw: true },
        { recipients: [] }, { recipients: "invalid" }, { recipients: [author] },
    ]) {
        cache.channel({ ...cache.saved, ...patch });
        assert.deepEqual(cache.prove(), [], JSON.stringify(patch));
    }
});
