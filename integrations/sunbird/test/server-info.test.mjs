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
    const write = db.prepare("INSERT OR REPLACE INTO guilds VALUES (?, ?)");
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
