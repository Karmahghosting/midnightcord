/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const sharedScope = readFileSync(new URL("../message-logger-native/src/scope.sql", import.meta.url), "utf8");
const query = readFileSync(new URL("../ignore-calls/src/cache.sql", import.meta.url), "utf8")
    .replace("/* PRIVATE_SCOPE */", sharedScope.replaceAll("?2", "input_rooms.id").replaceAll("?3", "''"));
const owner = "123456789012345671";
const peer = "123456789012345672";
const otherPeer = "123456789012345673";
const stranger = "123456789012345677";
const personal = "133456789012345671";
const group = "133456789012345672";
const server = "133456789012345673";
const guild = "143456789012345671";

const key = (room, serverId = "") => serverId.padStart(20, "0") + ":" + room.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT, v TEXT); CREATE TABLE channels(k TEXT, v TEXT)");
    const addMeta = db.prepare("INSERT INTO meta VALUES (?, ?)");
    const addRow = db.prepare("INSERT INTO channels VALUES (?, ?)");
    const existing = (id, fields, serverId) => addRow.run(key(id, serverId), JSON.stringify({ id, ...fields }));
    addMeta.run("me", JSON.stringify({ id: owner }));
    existing(personal, { type: 1, recipients: [{ id: peer }] });
    existing(group, { type: 3, owner_id: owner, recipients: [{ id: peer }, { id: otherPeer }] });
    existing(server, { type: 0, guild_id: guild }, guild);
    const lookup = (account, ids, member = "") =>
        db.prepare(query).all({ 1: account, 2: JSON.stringify(ids), 3: member }).map(row => row.id);
    return { lookup, existing, addMeta };
}

test("the native witness identifies only private conversations for its cache owner", t => {
    const f = fixture(t);
    assert.deepEqual(f.lookup(owner, [personal, group, server, stranger]), [personal, group]);
    assert.deepEqual(f.lookup(peer, [personal, group]), []);
    assert.deepEqual(f.lookup(owner, [personal, group], otherPeer), [group]);
    assert.deepEqual(f.lookup(owner, [personal, group], stranger), []);
    f.addMeta.run("me", JSON.stringify({ id: owner }));
    assert.deepEqual(f.lookup(owner, [personal, group]), []);
});

test("hidden, malformed and ambiguous rooms do not qualify for suppression", t => {
    const f = fixture(t);
    const hidden = "133456789012345675";
    const duplicatePeer = "133456789012345676";
    const wrongOwner = "133456789012345677";
    f.existing(hidden, { type: 3, hidden: true, recipients: [{ id: peer }] });
    f.existing(duplicatePeer, { type: 3, recipients: [{ id: peer }, { id: peer }] });
    f.existing(wrongOwner, { type: 3, owner_id: stranger, recipients: [{ id: peer }] });
    assert.deepEqual(f.lookup(owner, [hidden, duplicatePeer, wrongOwner, "not-an-id"]), []);
    f.existing(personal, { type: 0, guild_id: guild }, guild);
    assert.deepEqual(f.lookup(owner, [personal, group]), [group]);
});
