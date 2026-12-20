/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { readSunbirdGifFolderExport } from "../gif-folder-import.mts";
import { createSunbirdGifTeamsClient, readSunbirdGifSelection } from "../gif-teams-client.mts";
import { exportSunbirdReceivedGifLinks } from "../gif-teams-received-export.mts";

const endpoint = "https://api.midnightcord.fr/v1/cloud/gif-teams";
const teamId = "T".repeat(22), viewerId = "V".repeat(24), memberId = "M".repeat(24), secondMemberId = "O".repeat(24);
const stamp = "2026-12-11T12:00:00.000Z";
const credential = "mct1." + "A".repeat(43);

function row(index, overrides = {}) {
    return {
        id: index.toString(16).padStart(43, "0"), memberId, displayName: "Un membre",
        url: `https://tenor.com/view/exemple-${index}`, src: `https://media.tenor.com/gif-${index}.webp`,
        title: "", width: 320, height: 240, format: 1, ...overrides
    };
}

function fixture(gifs) {
    const calls = [], reviews = [], copies = [];
    const state = {
        active: true,
        review: () => 0,
        afterPage: () => {},
        member: { id: memberId, displayName: "Équipe ☀", role: "member", mode: "manual", gifCount: gifs.length, updatedAt: stamp }
    };
    const client = createSunbirdGifTeamsClient(async (value, init) => {
        assert.ok(value.startsWith(endpoint + "/" + teamId));
        assert.equal(init.method, "GET");
        assert.equal(init.body, undefined);
        assert.ok(init.headers.Authorization === "Bearer " + credential);
        const path = value.slice(endpoint.length);
        calls.push(path);
        const reply = data => ({ status: 200, ok: true, text: () => JSON.stringify(data) });
        if (path === "/" + teamId) return reply({
            id: teamId, name: "Team", ownerId: viewerId, role: "owner", mode: "off", updatedAt: stamp,
            gifCount: state.member.gifCount + 1, memberCount: 3, sharingRevision: 0,
            members: [
                { id: viewerId, displayName: "Moi", role: "owner", mode: "off", gifCount: 0, updatedAt: stamp },
                state.member,
                { id: secondMemberId, displayName: "Autre", role: "member", mode: "manual", gifCount: 1, updatedAt: stamp }
            ]
        });
        const query = new URL(value).searchParams;
        const offset = Number(query.get("offset")), limit = Number(query.get("limit"));
        assert.equal(query.get("member"), memberId);
        assert.equal(limit, 100);
        const items = gifs.slice(offset, offset + limit);
        state.afterPage();
        return reply({ items, total: gifs.length, offset, nextOffset: offset + items.length < gifs.length ? offset + items.length : null });
    }, () => credential);
    const ui = {
        async showSheet(sheet) { reviews.push(sheet); return state.review(); },
        copy(text) { copies.push(text); }
    };
    const run = overrides => exportSunbirdReceivedGifLinks({
        client, teamId, viewerId, memberId, isCurrent: () => state.active, ui, ...overrides
    });
    const folder = () => run({ ui: { showSheet: ui.showSheet, copyFolder: ui.copy } });
    return { state, calls, reviews, copies, run, folder, save: save => run({ ui: { showSheet: ui.showSheet, save } }) };
}

test("copies one confirmed member’s bounded pages in the existing SaveFavoriteGIFs import format", async () => {
    const publicRows = Array.from({ length: 102 }, (_, index) => row(index));
    const duplicate = row(102, { url: publicRows[0].url });
    const nonPublic = row(103, { url: "https://cdn.discordapp.com/attachments/123/456/private.gif?ex=0&is=1&hm=hidden-fixture" });
    const result = fixture([...publicRows, duplicate, nonPublic]);
    result.state.review = () => {
        assert.deepEqual(result.copies, []);
        return 0;
    };
    assert.deepEqual(await result.run(), { count: 102, skipped: 2 });
    assert.deepEqual(result.calls, [
        "/" + teamId,
        `/${teamId}/gifs?offset=0&limit=100&member=${memberId}`,
        `/${teamId}/gifs?offset=100&limit=100&member=${memberId}`,
        "/" + teamId
    ]);
    assert.equal(result.reviews.length, 1);
    assert.match(result.reviews[0].text, /102 liens publics de « Équipe ☀ »/u);
    assert.match(result.reviews[0].text, /2 liens en double/);
    assert.ok(!result.reviews[0].text.includes("https://"));
    assert.deepEqual(result.copies, [publicRows.map(gif => gif.url).join("\n")]);
    assert.deepEqual(readSunbirdGifSelection({ data: Buffer.from(result.copies[0], "utf8") }), publicRows.map(gif => gif.url));
});

test("a local folder retains only public GIF fields across pages and round-trips through GifCollections", async () => {
    const rows = Array.from({ length: 101 }, (_, index) => row(index, { src: `https://media.tenor.com/Abcd1234/lune-${index}.gif` }));
    const signed = "https://cdn.discordapp.com/attachments/123/456/private.gif?ex=0&is=1&hm=hidden-fixture";
    const result = fixture([...rows, row(101, { url: rows[0].url }), row(102, { url: signed }), row(103, { src: signed })]);
    result.state.review = () => {
        assert.deepEqual(result.copies, []);
        return 0;
    };
    assert.deepEqual(await result.folder(), { count: 102, skipped: 2 });
    assert.equal(result.calls.length, 4);
    assert.equal(result.calls.at(-1), "/" + teamId);
    assert.deepEqual(result.reviews[0].options, ["Copier le JSON", "Annuler"]);
    assert.match(result.reviews[0].text, /Équipe ☀.*102 GIF/u);
    assert.match(result.reviews[0].text, /dossier reste local.*favoris Discord restent inchangés/u);
    const [json] = result.copies;
    const gifs = [...rows, row(103, { src: "" })].map(({ url, src, width, height, format }) => ({ url, src, width, height, format }));
    assert.deepEqual(JSON.parse(json), { collections: [{ type: "Category", name: "gc:Teams GIF", gifs }] });
    assert.deepEqual(readSunbirdGifFolderExport(Buffer.from(json)).selectFolder(0).gifs, gifs);
});

test("the local folder refuses oversized JSON and rechecks publisher consent after confirmation", async () => {
    const large = fixture(Array.from({ length: 1000 }, (_, i) => row(i, { src: `https://media.tenor.com/${"a".repeat(1100)}/test.gif` })));
    await assert.rejects(large.folder(), /1 Mio/);
    assert.deepEqual(large.reviews, []);
    assert.deepEqual(large.copies, []);
    const revoked = fixture([row(0)]);
    revoked.state.review = () => { revoked.state.member.mode = "off"; return 0; };
    await assert.rejects(revoked.folder(), /collection a changé/);
    assert.deepEqual(revoked.copies, []);
});

test("cancel and stale views suppress clipboard data", async () => {
    for (const situation of ["cancel", "switch during review", "switch during page"]) {
        const result = fixture([row(0)]);
        result.state.review = () => {
            if (situation === "switch during review") result.state.active = false;
            return situation === "cancel" ? 1 : 0;
        };
        if (situation === "switch during page") result.state.afterPage = () => { result.state.active = false; };
        assert.equal(await result.run(), undefined);
        assert.deepEqual(result.copies, []);
        assert.equal(result.calls.length, 2);
        assert.equal(result.reviews.length, situation === "switch during page" ? 0 : 1);
    }
});

test("stale publisher state and rows from a different member cannot be copied", async () => {
    for (const change of [
        { mode: "off" },
        { updatedAt: "2026-12-11T12:00:01.000Z" },
        { gifCount: 2 },
        { displayName: "Quelqu’un d’autre" }
    ]) {
        const result = fixture([row(0)]);
        result.state.review = () => { Object.assign(result.state.member, change); return 0; };
        await assert.rejects(result.run(), /collection a changé/);
        assert.deepEqual(result.copies, []);
    }
    const wrongMember = fixture([row(0, { memberId: secondMemberId })]);
    await assert.rejects(wrongMember.run(), /réponse invalide/);
    assert.deepEqual(wrongMember.reviews, []);
    assert.deepEqual(wrongMember.copies, []);
});

test("respect the existing file import size without truncating, and reject self before requesting", async () => {
    const longRows = Array.from({ length: 1_000 }, (_, i) => row(i, { url: `https://tenor.com/view/${i}-${"a".repeat(310)}` }));
    const large = fixture(longRows);
    await assert.rejects(large.run(), /256 Kio/);
    assert.equal(large.calls.length, 11);
    assert.deepEqual(large.reviews, []);
    assert.deepEqual(large.copies, []);
    const self = fixture([row(0)]);
    await assert.rejects(self.run({ memberId: viewerId }), /collection reçue/);
    assert.deepEqual(self.calls, []);
});

test("previews and saves only public links in a bounded, reimportable native text file", async () => {
    const accepted = [row(0), row(1)];
    const result = fixture([...accepted, row(2, { url: accepted[0].url }),
        row(3, { url: "https://cdn.discordapp.com/attachments/123/456/private.gif?ex=0&is=1&hm=hidden-fixture" })]);
    let data;
    assert.deepEqual(await result.save(async file => {
        assert.deepEqual(result.reviews[0].options, ["Choisir où enregistrer", "Annuler"]);
        assert.match(result.reviews[0].text, /2 liens publics.*seront enregistrés/u);
        assert.equal(result.calls.at(-1), "/" + teamId);
        assert.equal(file.filename, "teams-gif.txt");
        data = file.data;
        assert.deepEqual(readSunbirdGifSelection(file), accepted.map(gif => gif.url));
        return "saved";
    }), { count: 2, skipped: 2 });
    assert.ok(data.every(byte => byte === 0));
    assert.deepEqual(result.copies, []);
});

test("the native save respects cancellation, stale shares, existing files and foreground change", async () => {
    const save = () => assert.fail("the stale collection must never reach the native save dialog");
    const cancelled = fixture([row(0)]);
    cancelled.state.review = () => 1;
    assert.equal(await cancelled.save(save), undefined);

    const changed = fixture([row(0)]);
    changed.state.review = () => { changed.state.member.mode = "off"; return 0; };
    await assert.rejects(changed.save(save), /collection a changé/u);

    const existing = fixture([row(0)]);
    let data;
    await assert.rejects(existing.save(async file => { data = file.data; return "exists"; }), /fichier existe déjà/u);
    assert.ok(data.every(byte => byte === 0));
    assert.equal(await existing.save(async () => "cancelled"), undefined);

    const switched = fixture([row(0)]);
    assert.equal(await switched.save(async () => { switched.state.active = false; return "saved"; }), undefined);
    assert.deepEqual(switched.copies, []);
});
