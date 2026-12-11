/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../gif-teams-client.mts", import.meta.url))],
    bundle: true, write: false, format: "esm", platform: "neutral"
});
const { createSunbirdGifTeamsClient, SunbirdGifTeamsError } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);

const endpoint = "https://api.midnightcord.fr/v1/cloud/gif-teams";
const credential = `mc1.${"A".repeat(43)}`;
const teamId = "B".repeat(22);
const ownerId = "C".repeat(24);
const otherId = "D".repeat(24);
const updatedAt = "2026-12-11T12:00:00.000Z";
const displayName = "L".repeat(80);
const summary = { id: teamId, name: "Amis", role: "member", memberCount: 2, gifCount: 2, updatedAt, mode: "off", sharingRevision: 0 };
const members = [
    { id: ownerId, displayName, role: "owner", mode: "manual", gifCount: 2, updatedAt },
    { id: otherId, displayName: "Autre membre", role: "member", mode: "off", gifCount: 0, updatedAt }
];
const image = {
    id: "E".repeat(43), url: "https://tenor.com/view/exemple-123", src: "https://gif.fxtwitter.com/tweet_video/example.webp",
    title: "", width: 320, height: 240, format: 1, memberId: ownerId, displayName
};

function response(data, status = 200) {
    return { status, ok: status === 200, text: () => JSON.stringify(data) };
}

function fixture(fetch, initialCredential = credential) {
    const calls = [];
    let active = initialCredential;
    const client = createSunbirdGifTeamsClient(async (url, init) => {
        calls.push({ url, init });
        return fetch(url, init);
    }, () => active);
    return { client, calls, setCredential(value) { active = value; } };
}

function errorCode(code) {
    return error => error instanceof SunbirdGifTeamsError && error.code === code
        && !error.message.includes(credential) && !error.message.includes("upstream-private");
}

test("own sharing reads one bounded immutable selection through only the existing sharing scope", async () => {
    const sharing = `mct4.${"H".repeat(43)}`;
    const raw = { mode: "manual", revision: 23, gifs: [
        { ...image, unrelated: "ignored" }, image,
        { ...image, url: "https://cdn.discordapp.com/attachments/123/456/private.gif?ex=0123&is=4567&hm=secret-fixture" }
    ] };
    const { client, calls, setCredential } = fixture(() => response(raw), sharing);
    const saved = await client.getOwnSharing(teamId);
    assert.deepEqual(saved, {
        teamId, mode: "manual", revision: 23, skipped: 2,
        gifs: [{ url: image.url, src: image.src, format: image.format, width: image.width, height: image.height }]
    });
    assert.ok(Object.isFrozen(saved) && Object.isFrozen(saved.gifs) && Object.isFrozen(saved.gifs[0]));
    assert.deepEqual(calls, [{
        url: `${endpoint}/${teamId}/sharing`,
        init: { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${sharing}`, "X-Midnightcord-Client": "gif-teams-v1" } }
    }]);
    for (const scope of [1, 2, 3]) {
        setCredential(`mct${scope}.${"H".repeat(43)}`);
        await assert.rejects(client.getOwnSharing(teamId), errorCode("sharing_required"));
    }
    await assert.rejects(client.getOwnSharing("../sharing"), errorCode("invalid_request"));
    assert.equal(calls.length, 1);
});

test("own sharing rejects inconsistent disabled state and oversized source arrays", async () => {
    for (const raw of [
        { mode: "off", revision: 8, gifs: [image] },
        { mode: "manual", revision: 8, gifs: Array(1_001).fill(image) },
        { mode: "manual", revision: -1, gifs: [] }
    ]) {
        const { client } = fixture(() => response(raw), `mct4.${"H".repeat(43)}`);
        await assert.rejects(client.getOwnSharing(teamId), errorCode("invalid_response"));
    }
});

test("uses the fixed Midnightcord endpoint with only scoped headers and a GET", async () => {
    const data = { viewerId: otherId, limits: { maxTeams: 10, maxMembers: 25, maxGifs: 1000 }, teams: [summary] };
    const { client, calls } = fixture(() => response({ ...data, unknown: "not needed" }));
    assert.deepEqual(await client.listTeams(), data);
    assert.deepEqual(calls, [{
        url: endpoint,
        init: { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${credential}`, "X-Midnightcord-Client": "gif-teams-v1" } }
    }]);
});

test("accepts actual detail shapes and rejects an answer for a different team", async () => {
    const detail = { ...summary, ownerId, members };
    const { client, calls } = fixture(() => response(detail));
    assert.deepEqual(await client.getTeam(teamId), detail);
    assert.equal(calls[0].url, `${endpoint}/${teamId}`);
    const wrong = fixture(() => response({ ...detail, id: "F".repeat(22) }));
    await assert.rejects(wrong.client.getTeam(teamId), errorCode("invalid_response"));
});

test("uses bounded pages and respects optional member filters, including an empty page past the end", async () => {
    const { client, calls } = fixture(url => {
        if (url.includes("offset=0")) return response({ items: [image], total: 2, offset: 0, nextOffset: 1 });
        return response({ items: [], total: 2, offset: 25_000, nextOffset: null });
    });
    assert.deepEqual(await client.getSharedGifs(teamId, { memberId: ownerId, limit: 1 }), { items: [image], total: 2, offset: 0, nextOffset: 1 });
    assert.deepEqual(await client.getSharedGifs(teamId, { offset: 25_000, limit: 100 }), { items: [], total: 2, offset: 25_000, nextOffset: null });
    assert.deepEqual(calls.map(call => call.url), [
        `${endpoint}/${teamId}/gifs?offset=0&limit=1&member=${ownerId}`,
        `${endpoint}/${teamId}/gifs?offset=25000&limit=100`
    ]);
});

test("sends no request with invalid IDs, path or query separators, or out-of-range pagination", async () => {
    const { client, calls } = fixture(() => assert.fail("unexpected fetch"));
    for (const id of ["../account", "https://example.net", `${teamId}\n`, "A".repeat(23)]) {
        await assert.rejects(client.getTeam(id), errorCode("invalid_request"));
        await assert.rejects(client.getSharedGifs(id), errorCode("invalid_request"));
    }
    for (const options of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 25_001 }, { offset: 0.5 }, { offset: "0" }, { memberId: `${ownerId}&offset=500` }]) {
        await assert.rejects(client.getSharedGifs(teamId, options), errorCode("invalid_request"));
    }
    assert.equal(calls.length, 0);
});

test("requires an exact Teams bearer before calling the host", async () => {
    const { client, calls, setCredential } = fixture(() => assert.fail("unexpected fetch"));
    for (const value of [undefined, null, "Discord session example", "mc1.malformed", `${credential}\n`, `Bearer ${credential}`]) {
        setCredential(value);
        await assert.rejects(client.listTeams(), errorCode("credential_required"));
    }
    assert.equal(calls.length, 0);
});

test("also accepts the scoped native Teams bearer", async () => {
    const scoped = `mct1.${"H".repeat(43)}`;
    const { client, calls } = fixture(() => response({ viewerId: otherId, limits: { maxTeams: 10, maxMembers: 25, maxGifs: 1000 }, teams: [] }), scoped);
    await client.listTeams();
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${scoped}`);
});

test("drops a late reply if the credential was removed, before reading its body", async () => {
    let finish;
    const { client, setCredential } = fixture(() => new Promise(resolve => { finish = resolve; }));
    const pending = client.listTeams();
    setCredential(null);
    finish({ status: 200, ok: true, text: () => assert.fail("stale body read") });
    await assert.rejects(pending, errorCode("credential_changed"));
});

test("does not consume upstream error bodies or pass through transport and parser diagnostics", async () => {
    for (const [status, code] of [[401, "unauthorized"], [403, "unauthorized"], [404, "not_found"], [429, "rate_limited"], [302, "unavailable"], [503, "unavailable"]]) {
        const { client } = fixture(() => ({ status, ok: false, text: () => assert.fail("unexpected body read") }));
        await assert.rejects(client.listTeams(), errorCode(code));
    }
    const { client: rejected } = fixture(() => { throw Error(`upstream-private ${credential}`); });
    await assert.rejects(rejected.listTeams(), errorCode("unavailable"));
    for (const body of [credential, "X".repeat(1_048_577)]) {
        const { client } = fixture(() => ({ status: 200, ok: true, text: () => body }));
        await assert.rejects(client.listTeams(), errorCode("invalid_response"));
    }
});

test("rejects unsafe previews, mismatched members and pages that would never advance", async () => {
    for (const page of [
        { items: [{ ...image, src: "https://media.tenor.com@elsewhere.example/image.gif" }], total: 1, offset: 0, nextOffset: null },
        { items: [{ ...image, src: "https://media.tenor.com.evil.example.net/image.gif" }], total: 1, offset: 0, nextOffset: null },
        { items: [{ ...image, url: "https://127.0.0.1/image.gif" }], total: 1, offset: 0, nextOffset: null },
        { items: [{ ...image, memberId: otherId }], total: 1, offset: 0, nextOffset: null },
        { items: [], total: 2, offset: 0, nextOffset: 0 },
        { items: [], total: 0, offset: 1, nextOffset: null }
    ]) {
        const { client } = fixture(() => response(page));
        await assert.rejects(client.getSharedGifs(teamId, { memberId: ownerId }), errorCode("invalid_response"));
    }
});
