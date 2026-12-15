/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { SunbirdGifTeamsError } from "../gif-teams-client.mts";
import {
    createSunbirdNativeGifSharing, readSunbirdNativeGifRows, SunbirdNativeGifError, sunbirdNativeGifReader
} from "../gif-teams-native-favorites.mts";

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

test("unavailable scoped reads differ from a verified empty favorites list", async () => {
    let state = null;
    let selected = accountId;
    const calls = [];
    const reader = sunbirdNativeGifReader({
        foregroundUser: () => selected,
        async favoriteGifsForAccount(expected) {
            calls.push(expected);
            return state;
        },
        async favoriteGifs() { assert.fail("account-scoped reads must not fall back"); },
        async me() { assert.fail("the cached user must not authorize the read"); }
    });
    const read = () => readSunbirdNativeGifRows(reader, accountId, () => true, 1000);
    assert.equal(await read(), undefined);
    state = [];
    assert.deepEqual(await read(), { gifs: [], rowCount: 0, skipped: 0, duplicates: 0 });
    selected = otherAccountId;
    assert.equal(await read(), undefined);
    assert.deepEqual(calls, [accountId, accountId]);
});

function fixture(initialRows = [first], { recover = false } = {}) {
    let rows = initialRows;
    let activeAccount = accountId;
    let authorized = true;
    const revisions = new Map();
    const publications = new Map();
    const confirmations = [];
    const verified = [];
    let failedWrite, failedRead;
    let pendingSharingRead;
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
    }, async (id, gifs, revision, displayName, mode) => {
        const operation = { id, gifs, revision, displayName };
        attempts.push(operation);
        const currentRevision = revisions.get(id) ?? baseRevision;
        if (revision !== currentRevision) throw new SunbirdGifTeamsError("sharing_conflict");
        const failure = failedWrite;
        failedWrite = undefined;
        if (failure === "not-committed") throw new SunbirdGifTeamsError("unavailable");
        revisions.set(id, currentRevision + 1);
        writes.push(operation);
        publications.set(id, { teamId: id, mode: mode === "manual" && !gifs.length ? "off" : mode,
            revision: currentRevision + 1, gifs: structuredClone(gifs), skipped: 0 });
        if (failure === "committed") throw new SunbirdGifTeamsError("unavailable");
        return { count: gifs.length, revision: currentRevision + 1 };
    }, () => false, message => { reports.push(message); }, undefined, recover ? async id => {
        verified.push(id);
        if (failedRead) {
            failedRead = false;
            throw new SunbirdGifTeamsError("unavailable");
        }
        const pending = pendingSharingRead;
        if (pending) {
            pendingSharingRead = undefined;
            pending.started.resolve();
            await pending.release.promise;
        }
        return structuredClone(publications.get(id));
    } : undefined);

    function advance() {
        assert.equal(timers.length, 1, "poll waits for a single manual timer");
        timers.shift().resolve();
    }

    return {
        sharing, attempts, writes, reports, confirmations, verified, advance,
        get timerCount() { return timers.length; },
        get favoritesReads() { return favoritesReads; },
        setRows(next) { rows = next; },
        setActiveAccount(next) { activeAccount = next; },
        invalidate() { authorized = false; },
        changeRemoteRevision() { revisions.set(teamId, (revisions.get(teamId) ?? baseRevision) + 1); },
        failWrite(state) { failedWrite = state; },
        failRead() { failedRead = true; },
        editRemote(gifs) {
            const previous = publications.get(teamId);
            const revision = previous.revision + 1;
            publications.set(teamId, { ...previous, gifs, revision });
            revisions.set(teamId, revision);
        },
        pauseSharingRead() {
            const started = Promise.withResolvers(), release = Promise.withResolvers();
            pendingSharingRead = { started, release };
            return { started: started.promise, finish: release.resolve };
        },
        pauseNativeRead() {
            const started = Promise.withResolvers();
            const result = Promise.withResolvers();
            pendingRead = { started, result };
            return { started: started.promise, finish: result.resolve };
        },
        start(valid = () => true, select, id = teamId, folderId) {
            return sharing.start({
                accountId, teamId: id, folderId, displayName: publishedName, revision: baseRevision, select, valid: () => authorized,
                onConfirmed: ack => confirmations.push(ack)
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

test("detaching one folder stops only its automatic publications under that account", async t => {
    const tool = fixture();
    t.after(tool.close);
    const sibling = "M".repeat(22), automatic = "A".repeat(22);
    await tool.start(undefined, gifs => [...gifs], teamId, "f1");
    await tool.start(undefined, gifs => [...gifs], sibling, "f2");
    await tool.start(undefined, undefined, automatic);
    assert.deepEqual(tool.sharing.folderTeams(accountId, "f1"), [teamId]);
    assert.deepEqual(tool.sharing.folderTeams(otherAccountId, "f1"), []);
    tool.sharing.stopFolder(otherAccountId, "f1");
    assert.equal(tool.sharing.has(teamId), true);
    tool.sharing.stopFolder(accountId, "f1");
    assert.equal(tool.sharing.has(teamId), false);
    assert.deepEqual(tool.sharing.folderTeams(accountId, "f1"), []);
    tool.setRows([second]);
    await tool.tick();
    assert.deepEqual(tool.writes.map(write => write.id), [teamId, sibling, automatic, sibling, automatic]);
});

test("reconciles an exact committed lost ACK and advances revision without re-sending the collection", async () => {
    const tool = fixture([first], { recover: true });
    await tool.start();
    tool.setRows([first, second]);
    tool.failWrite("committed");
    await tool.tick();
    assert.equal(tool.sharing.has(teamId), true);
    assert.deepEqual(tool.confirmations.map(item => item.revision), [baseRevision + 1]);
    assert.equal(tool.attempts.length, 2);

    tool.failRead();
    await tool.tick();
    assert.equal(tool.attempts.length, 2);
    assert.deepEqual(tool.confirmations.map(item => item.revision), [baseRevision + 1]);
    await tool.tick();
    assert.deepEqual(tool.verified, [teamId, teamId]);
    assert.equal(tool.attempts.length, 2);
    assert.deepEqual(tool.confirmations.map(item => item.revision), [baseRevision + 1, baseRevision + 2]);

    tool.setRows([second]);
    await tool.tick();
    assert.equal(tool.attempts.at(-1).revision, baseRevision + 2);
    assert.equal(tool.reports.length, 0);
    await tool.close();
});

test("retries an uncommitted update only after verifying the original revision and payload", async () => {
    const tool = fixture([first], { recover: true });
    await tool.start();
    tool.setRows([second]);
    tool.failWrite("not-committed");
    await tool.tick();
    assert.equal(tool.attempts.length, 2);
    assert.equal(tool.writes.length, 1);
    await tool.tick();
    assert.deepEqual(tool.verified, [teamId]);
    assert.deepEqual(tool.attempts.map(item => item.revision), [baseRevision, baseRevision + 1, baseRevision + 1]);
    assert.deepEqual(tool.writes.at(-1).gifs, [second]);
    assert.deepEqual(tool.confirmations.map(item => item.revision), [baseRevision + 1, baseRevision + 2]);
    await tool.close();
});

test("does not adopt someone else’s content at the attempted revision or write after consent is withdrawn", async () => {
    for (const situation of ["conflict", "revoked"]) {
        const tool = fixture([first], { recover: true });
        await tool.start();
        tool.setRows([first, second]);
        tool.failWrite("not-committed");
        await tool.tick();
        if (situation === "conflict") {
            tool.editRemote([second]);
            await tool.tick();
            assert.match(tool.reports.at(-1), /modifié ailleurs/);
        } else {
            const read = tool.pauseSharingRead();
            tool.advance();
            await read.started;
            tool.invalidate();
            read.finish();
            await setImmediate();
            assert.deepEqual(tool.reports, []);
        }
        assert.equal(tool.sharing.has(teamId), false);
        assert.deepEqual(tool.confirmations.map(item => item.revision), [baseRevision + 1]);
        assert.equal(tool.attempts.length, 2);
        await tool.close();
    }
});

test("a confirmed empty tracked folder recovers as off, and remains linked to its next local edit", async () => {
    const tool = fixture([first], { recover: true });
    let keep = true;
    await tool.start(() => true, favorites => keep ? favorites.slice() : []);
    keep = false;
    tool.failWrite("committed");
    await tool.tick();
    assert.equal(tool.attempts.length, 2);
    assert.deepEqual(tool.writes.at(-1).gifs, []);
    await tool.tick();
    assert.deepEqual(tool.confirmations.map(item => item.revision), [baseRevision + 1, baseRevision + 2]);
    assert.equal(tool.attempts.length, 2);
    keep = true;
    await tool.tick();
    assert.deepEqual(tool.writes.at(-1).gifs, [first]);
    assert.equal(tool.writes.at(-1).revision, baseRevision + 2);
    await tool.close();
});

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
