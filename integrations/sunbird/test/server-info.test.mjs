/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const query = readFileSync(new URL("../server-info/src/profile.sql", import.meta.url), "utf8");
const account = "123456789012345679";
const guild = ((BigInt(Date.UTC(2025, 0, 1) - 1420070400000) << 22n) + 1n).toString();
const padded = guild.padStart(20, "0");
const icon = "0123456789abcdef0123456789abcdef";
const banner = "a_0123456789abcdef0123456789abcdef";

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(`
        CREATE TABLE guilds (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;
        CREATE TABLE meta (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;
    `);
    db.prepare("INSERT INTO meta VALUES (?, ?)").run("me", Buffer.from(JSON.stringify({ id: account })));
    const write = db.prepare("INSERT INTO guilds VALUES (?, ?)");
    const read = db.prepare(query);
    read.setReturnArrays(true);
    return {
        write(key, data) { write.run(key, Buffer.from(JSON.stringify(data))); },
        profile(id = guild, user = account) { return read.get({ "?1": id.padStart(20, "0"), "?2": user, "?3": id }); }
    };
}

test("uses the stock zero-padded cache key and prefers it to an older raw key", t => {
    const db = fixture(t);
    assert.notEqual(padded, guild);
    db.write(guild, { name: "Ancienne entrée" });
    db.write(padded, { properties: { name: "Aperture", icon, banner, verification_level: 3 } });
    assert.deepEqual(db.profile(), ["Aperture", null, null, null, 3, null, null, "2025-01-01", icon, banner]);
    assert.equal(db.profile(guild, "222456789012345679"), undefined);
    assert.equal(db.profile("998456789012345679"), undefined);
});

test("preserves old flat records and omits malformed or oversized assets", t => {
    const db = fixture(t);
    db.write(guild, { name: "Infos existantes", icon: { url: "https://example.com/image.png" }, banner: "a".repeat(3_200) });
    assert.deepEqual(db.profile()?.slice(0, 2), ["Infos existantes", null]);
    assert.deepEqual(db.profile()?.slice(8), [null, null]);
});
