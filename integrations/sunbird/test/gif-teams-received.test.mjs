/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { getReceivedGifMembers } from "../gif-teams-received.mts";

const viewerId = "V".repeat(24);

function member(character, fields = {}) {
    return Object.freeze({
        id: character.repeat(24),
        displayName: `Membre ${character}`,
        role: "member",
        mode: "auto",
        gifCount: 1,
        updatedAt: "2026-12-11T12:00:00.000Z",
        ...fields
    });
}

function team(members) {
    return Object.freeze({
        id: "T".repeat(22), name: "Fixture", role: "owner", mode: "auto", sharingRevision: 1,
        ownerId: viewerId, memberCount: members.length, gifCount: members.reduce((count, entry) => count + entry.gifCount, 0),
        updatedAt: "2026-12-11T13:00:00.000Z", members: Object.freeze(members)
    });
}

test("ranks other members with a current nonempty shared collection", () => {
    const self = member("V", { role: "owner", gifCount: 1000 });
    const older = member("B", { gifCount: 800, updatedAt: "2026-12-11T11:00:00.000Z" });
    const latest = member("Z", { mode: "manual", updatedAt: "2026-12-11T13:00:00.000Z" });
    const empty = member("A", { gifCount: 0 });
    const muted = member("M", { mode: "off", gifCount: 7 });
    const source = team([self, older, empty, muted, latest]);

    assert.deepEqual(getReceivedGifMembers(source, viewerId), [latest, older]);
    assert.deepEqual(source.members, [self, older, empty, muted, latest]);
});

test("ties are ordered by opaque ID, and a malformed collection timestamp ranks last", () => {
    const upper = member("Z");
    const lower = member("a");
    const malformed = member("A", { updatedAt: "2026-02-31T12:00:00.000Z" });
    const duplicate = member("a", { displayName: "Ancienne collection", updatedAt: "2026-12-10T12:00:00.000Z" });
    const source = team([lower, member("V"), malformed, duplicate, upper]);
    assert.deepEqual(getReceivedGifMembers(source, viewerId), [upper, lower, malformed]);
});

test("does not infer the recipient from absent, invalid or mismatched identity", () => {
    const source = team([member("V"), member("A")]);
    for (const identity of [undefined, null, "invalid", "X".repeat(24)]) {
        assert.deepEqual(getReceivedGifMembers(source, identity), []);
    }
});
