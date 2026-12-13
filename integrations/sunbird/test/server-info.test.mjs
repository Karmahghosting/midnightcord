/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const query = readFileSync(new URL("../server-info/src/profile.sql", import.meta.url), "utf8");
const ownerQuery = readFileSync(new URL("../server-info/src/owner.sql", import.meta.url), "utf8");
const account = "123456789012345679";
const owner = "223456789012345679";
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
        CREATE TABLE members (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;
        CREATE TABLE users (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;
    `);
    db.prepare("INSERT INTO meta VALUES (?, ?)").run("me", Buffer.from(JSON.stringify({ id: account })));
    const write = db.prepare("INSERT OR REPLACE INTO guilds VALUES (?, ?)");
    const read = db.prepare(query);
    read.setReturnArrays(true);
    const readOwner = db.prepare(ownerQuery);
    readOwner.setReturnArrays(true);
    const writeMember = db.prepare("INSERT OR REPLACE INTO members VALUES (?, ?)");
    const writeUser = db.prepare("INSERT OR REPLACE INTO users VALUES (?, ?)");
    return {
        write(key, data) { write.run(key, Buffer.from(JSON.stringify(data))); },
        profile(id = guild, user = account) { return read.get({ "?1": id.padStart(20, "0"), "?2": user, "?3": id }); },
        member(id, data) { writeMember.run(padded + ":" + id.padStart(20, "0"), Buffer.from(JSON.stringify(data))); },
        user(id, data) { writeUser.run(id.padStart(20, "0"), Buffer.from(JSON.stringify(data))); },
        owner(id = owner, user = account) { return readOwner.get({ "?1": padded, "?2": user, "?3": guild, "?4": id }); }
    };
}

test("uses the stock zero-padded cache key and prefers it to an older raw key", t => {
    const db = fixture(t);
    assert.notEqual(padded, guild);
    db.write(guild, { name: "Ancienne entrée" });
    db.write(padded, { properties: { name: "Aperture", icon, banner, verification_level: 3 } });
    assert.deepEqual(db.profile(), ["Aperture", null, null, null, 3, null, null, "2025-01-01", icon, banner, null, null, null]);
    assert.equal(db.profile(guild, "222456789012345679"), undefined);
    assert.equal(db.profile("998456789012345679"), undefined);
});

test("preserves old flat records and omits malformed or oversized assets", t => {
    const db = fixture(t);
    db.write(guild, { name: "Infos existantes", icon: { url: "https://example.com/image.png" }, banner: "a".repeat(3_200) });
    assert.deepEqual(db.profile()?.slice(0, 2), ["Infos existantes", null]);
    assert.deepEqual(db.profile()?.slice(8), [null, null, null, null, null]);
});

test("reads the selected guild's joined date, vanity code and validated cached role count", t => {
    const db = fixture(t);
    db.write(padded, {
        joined_at: "2025-01-03T00:01:02.345+02:00",
        properties: { name: "Aperture", vanity_url_code: "aperture-france" },
        roles: [{ id: guild, name: "@everyone" }, { id: "301234567890123456" }, { id: "401234567890123456" }]
    });
    assert.deepEqual(db.profile()?.slice(10), ["2025-01-02", "aperture-france", 2]);
    assert.equal(db.profile(guild, "222456789012345679"), undefined);

    db.write(padded, {
        properties: {
            name: "Aperture",
            joined_at: "2025-03-04T22:43:00Z",
            roles: { [guild]: { id: guild }, "301234567890123456": { id: "301234567890123456" } }
        }
    });
    assert.deepEqual(db.profile()?.slice(10), ["2025-03-04", null, 1]);

    db.write(padded, { name: "Aperture", roles: [{ id: guild }] });
    assert.deepEqual(db.profile()?.slice(10), [null, null, 0]);
});

test("omits incomplete, ambiguous or oversized roles and invalid joined dates", t => {
    const db = fixture(t);
    const invalidRoles = [
        "not an array",
        [{ id: "301234567890123456" }],
        [{ id: guild }, { id: guild }],
        [{ id: guild }, "invalid"],
        [{ id: guild }, { id: "01" }],
        [{ id: guild }, { id: "99999999999999999999" }],
        [{ id: guild }, ...Array.from({ length: 512 }, (_, index) => ({ id: String(index + 1) }))]
    ];
    for (const roles of invalidRoles) {
        db.write(padded, { name: "Aperture", joined_at: "2025-02-31T12:15:00Z", vanity_url_code: 3, roles });
        assert.deepEqual(db.profile()?.slice(10), [null, null, null]);
    }
    db.write(padded, { name: "Aperture", joined_at: "2025-02-28T12:15:00.123", vanity_url_code: "a".repeat(33) });
    assert.deepEqual(db.profile()?.slice(10), [null, null, null]);
});

test("projects only the verified owner's nickname, names and avatar hashes", t => {
    const db = fixture(t);
    db.write(padded, { properties: { id: guild, name: "Aperture", owner_id: owner } });
    db.user(owner, { id: owner, global_name: "Propriétaire global", username: "proprietaire", avatar: icon, email: "private" });
    db.member(owner, { user_id: owner, nick: "Propriétaire du labo", avatar: banner, guild_id: guild });
    assert.equal(db.owner(), undefined);
    db.member(account, { user_id: account });
    assert.deepEqual(db.owner(), ["Propriétaire du labo", "Propriétaire global", "proprietaire", banner, icon]);
    assert.equal(db.owner(account), undefined);
    assert.equal(db.owner(owner, owner), undefined);
    db.member(owner, { user_id: owner, guild_id: account, nick: "Autre serveur", avatar: banner });
    assert.deepEqual(db.owner(), [null, "Propriétaire global", "proprietaire", null, icon]);
    db.user(owner, { id: account, global_name: "Autre utilisateur", avatar: icon });
    assert.deepEqual(db.owner(), [null, null, null, null, null]);
});

test("suppresses owner enrichment on an unavailable guild or conflicting cache identity", t => {
    const db = fixture(t);
    db.user(owner, { id: owner, global_name: "Propriétaire global", avatar: icon });
    db.member(account, { user_id: account });
    for (const patch of [{ unavailable: true }, { owner_id: account }, { id: account }, { deleted: true }]) {
        db.write(padded, { properties: { id: guild, owner_id: owner }, ...patch });
        assert.equal(db.owner(), undefined);
    }
    db.write(guild, { id: guild, owner_id: owner });
    db.write(padded, { properties: { id: guild, owner_id: account } });
    assert.equal(db.owner(), undefined);
    db.write(padded, { id: guild, owner_id: owner });
    db.member(account, { user_id: "8" + account.padStart(20, "0") });
    assert.equal(db.owner(), undefined);
});
