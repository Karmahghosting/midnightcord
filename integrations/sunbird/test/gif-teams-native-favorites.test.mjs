/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { SunbirdGifTeamsError } from "../gif-teams-client.mts";
import { createSunbirdNativeGifSharing, SunbirdNativeGifError } from "../gif-teams-native-favorites.mts";

const accountId = "1290070000000000001";
const otherAccountId = "1290070000000000002";
const teamId = "T".repeat(22);
const publishedName = "Membre";
const baseRevision = 5;

const first = Object.freeze({
    url: "https://tenor.com/view/first", src: "https://media.tenor.com/first.mp4",
    width: 256, height: 128, format: 2
});
const second = Object.freeze({
    url: "https://i.imgur.com/second.gif", src: "https://i.imgur.com/second.gif",
    width: 110, height: 42, format: 1
});
const signed = Object.freeze({ url: "https://cdn.discordapp.com/attachments/42/43/demo.gif?ex=sample&is=sample&hm=sample" });
const ephemeral = Object.freeze({ url: "https://media.discordapp.net/ephemeral-attachments/42/43/demo.gif" });

function fixture(initialRows = [first]) {
    let rows = initialRows;
    let activeAccount = accountId;
    let authorized = true;
    const revisions = new Map();
    let favoritesReads = 0;
    let pendingRead;
    const timers = [];
    const attempts = [];
    const writes = [];
    const reports = [];

    const sharing = createSunbirdNativeGifSharing({
        async me() { return { id: activeAccount }; },
        async favoriteGifs() {
            favoritesReads++;
            if (!pendingRead) return rows;
            const read = pendingRead;
            pendingRead = undefined;
            read.started.resolve();
            return read.result.promise;
        }
    }, delay => {
        assert.equal(delay, 60_000);
        const timer = Promise.withResolvers();
        timers.push(timer);
        return timer.promise;
    }, async (id, gifs, revision, displayName) => {
        const operation = { id, gifs, revision, displayName };
        attempts.push(operation);
        const currentRevision = revisions.get(id) ?? baseRevision;
        if (revision !== currentRevision) throw new SunbirdGifTeamsError("sharing_conflict");
        revisions.set(id, currentRevision + 1);
        writes.push(operation);
        return { count: gifs.length, revision: currentRevision + 1 };
    }, () => false, message => { reports.push(message); });

    function advance() {
        assert.equal(timers.length, 1, "poll waits for a single manual timer");
        timers.shift().resolve();
    }

    return {
        sharing, attempts, writes, reports, advance,
        get timerCount() { return timers.length; },
        get favoritesReads() { return favoritesReads; },
        setRows(next) { rows = next; },
        setActiveAccount(next) { activeAccount = next; },
        invalidate() { authorized = false; },
        changeRemoteRevision() { revisions.set(teamId, (revisions.get(teamId) ?? baseRevision) + 1); },
        pauseNativeRead() {
            const started = Promise.withResolvers();
            const result = Promise.withResolvers();
            pendingRead = { started, result };
            return { started: started.promise, finish: result.resolve };
        },
        start(valid = () => true, select, id = teamId) {
            return sharing.start({
                accountId, teamId: id, displayName: publishedName, revision: baseRevision, select, valid: () => authorized
            }, valid);
        },
        async tick() {
            advance();
            await setImmediate();
        },
        async close() {
            sharing.clear();
            if (timers.length) {
                advance();
                await setImmediate();
            }
        }
    };
}

test("publishes sanitized native favorites and skips unchanged normalized polls", async () => {
    const publicPageWithPrivatePreview = { url: "https://tenor.com/view/public", src: signed.url, width: -1, height: 30 };
    const tool = fixture([
        { ...first, url: first.url + "#local-favorite", src: first.src + "#preview", extra: "unshared metadata" },
        signed, ephemeral, publicPageWithPrivatePreview, { ...first, width: 999 }
    ]);
    assert.equal(await tool.start(), 2);
    assert.equal(tool.sharing.has(teamId), true);
    assert.deepEqual(tool.writes, [{
        id: teamId, revision: baseRevision, displayName: publishedName,
        gifs: [first, { url: "https://tenor.com/view/public", src: "", width: 0, height: 30, format: 1 }]
    }]);

    tool.setRows([first, publicPageWithPrivatePreview, ephemeral]);
    await tool.tick();
    await tool.tick();
    assert.equal(tool.favoritesReads, 3);
    assert.equal(tool.attempts.length, 1);
    assert.deepEqual(tool.reports, []);
    await tool.close();
});

test("rejects account mismatches and invalidation during an initial native favorites read", async () => {
    const wrongIdentity = fixture();
    wrongIdentity.setActiveAccount(otherAccountId);
    assert.equal(await wrongIdentity.start(), undefined);
    assert.equal(wrongIdentity.favoritesReads, 0);
    assert.equal(wrongIdentity.timerCount, 0);
    assert.deepEqual(wrongIdentity.attempts, []);

    for (const reason of ["changed account", "cancelled operation", "revoked share"]) {
        const tool = fixture();
        const gate = tool.pauseNativeRead();
        let valid = true;
        const opening = tool.start(() => valid);
        await gate.started;
        if (reason === "changed account") tool.setActiveAccount(otherAccountId);
        if (reason === "cancelled operation") valid = false;
        if (reason === "revoked share") tool.invalidate();
        gate.finish([first]);
        assert.equal(await opening, undefined, reason);
        assert.deepEqual(tool.attempts, [], reason);
        assert.equal(tool.sharing.has(teamId), false);
        assert.equal(tool.timerCount, 0);
    }
});

test("a stopped publication cannot write a poll that was already reading native favorites", async () => {
    const tool = fixture();
    await tool.start();
    const gate = tool.pauseNativeRead();
    tool.advance();
    await gate.started;
    tool.sharing.stop(teamId);
    gate.finish([second]);
    await setImmediate();
    assert.deepEqual(tool.attempts.map(({ gifs }) => gifs), [[first]]);
    assert.equal(tool.sharing.has(teamId), false);
    assert.equal(tool.timerCount, 0);
});

test("writes an authoritative empty list and preserves the last share for a wholly unshareable list", async () => {
    const empty = fixture([]);
    assert.equal(await empty.start(), 0);
    assert.deepEqual(empty.writes.map(({ gifs }) => gifs), [[]]);
    assert.equal(empty.sharing.has(teamId), true);
    await empty.close();

    const rejected = fixture([signed, ephemeral]);
    await assert.rejects(rejected.start(), error => {
        assert.ok(error instanceof SunbirdNativeGifError);
        assert.match(error.message, /uniquement des liens non partageables/);
        return true;
    });
    assert.deepEqual(rejected.attempts, []);
    assert.equal(rejected.timerCount, 0);

    const tool = fixture();
    await tool.start();
    tool.setRows([signed, ephemeral]);
    await tool.tick();
    await tool.tick();
    assert.deepEqual(tool.attempts.map(({ gifs }) => gifs), [[first]]);
    assert.equal(tool.reports.length, 1);
    assert.match(tool.reports[0], /uniquement des liens non partageables/);
    assert.equal(tool.sharing.has(teamId), true);
    tool.setRows([]);
    await tool.tick();
    await tool.tick();
    assert.deepEqual(tool.writes.map(({ gifs, revision }) => [gifs, revision]), [
        [[first], baseRevision], [[], baseRevision + 1]
    ]);
    await tool.close();
});

test("uses each new sharing revision and stops on a conflicting concurrent change", async () => {
    const tool = fixture();
    await tool.start();
    tool.setRows([first, second]);
    await tool.tick();
    tool.setRows([second]);
    await tool.tick();
    assert.deepEqual(tool.writes.map(({ gifs, revision }) => [gifs, revision]), [
        [[first], baseRevision], [[first, second], baseRevision + 1], [[second], baseRevision + 2]
    ]);

    tool.changeRemoteRevision();
    tool.setRows([]);
    await tool.tick();
    assert.deepEqual(tool.attempts[3], { id: teamId, gifs: [], revision: baseRevision + 3, displayName: publishedName });
    assert.equal(tool.writes.length, 3);
    assert.equal(tool.sharing.has(teamId), false);
    assert.equal(tool.timerCount, 0);
    assert.deepEqual(tool.reports, ["Publication automatique arrêtée. Votre partage a été modifié ailleurs."]);
});

test("tracks a folder selection and stops that publication if the folder is deleted", async () => {
    const tool = fixture([first, second]);
    let selected = first.url;
    let removed = false;
    const select = rows => {
        if (removed) throw new SunbirdNativeGifError("Le dossier n’existe plus.");
        return rows.filter(gif => gif.url === selected);
    };
    assert.equal(await tool.start(undefined, select), 1);
    tool.setRows([second, first]);
    await tool.tick();
    assert.equal(tool.writes.length, 1);

    selected = second.url;
    await tool.tick();
    tool.setRows([first]);
    await tool.tick();
    assert.deepEqual(tool.writes.map(({ gifs, revision }) => [gifs, revision]), [
        [[first], baseRevision], [[second], baseRevision + 1], [[], baseRevision + 2]
    ]);

    removed = true;
    await tool.tick();
    assert.equal(tool.writes.length, 3);
    assert.equal(tool.sharing.has(teamId), false);
    assert.deepEqual(tool.reports, ["Le dossier n’existe plus."]);
    assert.equal(tool.timerCount, 0);
});

test("a folder stays usable with a large native collection while the unrelated whole-library share waits", async () => {
    const tool = fixture([first]);
    const folderTeam = "F".repeat(22);
    const select = rows => rows.filter(gif => gif.url === first.url || gif.url === second.url);
    await tool.start();
    await tool.start(undefined, select, folderTeam);
    const extra = Array.from({ length: 1_000 }, (_, index) => ({ url: `https://i.imgur.com/extra-${index}.gif` }));
    tool.setRows([first, second, ...extra]);
    await tool.tick();
    await tool.tick();
    assert.equal(tool.favoritesReads, 4, "one read per poll for the two teams");
    assert.deepEqual(tool.writes.slice(2), [{
        id: folderTeam, revision: baseRevision + 1, displayName: publishedName, gifs: [first, second]
    }]);
    assert.equal(tool.reports.length, 1);
    assert.match(tool.reports[0], /limite de 1 000 GIF/);
    assert.equal(tool.sharing.has(teamId), true);

    tool.setRows([first, second]);
    await tool.tick();
    assert.equal(tool.writes.at(-1).id, teamId);
    assert.equal(tool.writes.at(-1).revision, baseRevision + 1);
    await tool.close();
});

test("an empty folder cannot erase a previous share on activation", async () => {
    const tool = fixture([first]);
    await assert.rejects(tool.start(undefined, () => []), /aucun favori Discord partageable/);
    assert.equal(tool.writes.length, 0);
    assert.equal(tool.sharing.has(teamId), false);
});
