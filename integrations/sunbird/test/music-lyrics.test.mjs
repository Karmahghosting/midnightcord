/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { createMusicLyrics, lyricIndex, readLrclibLyrics } from "../music-lyrics.mts";

const source = "Spotify.exe";
const tags = { title: "L'élan & la pluie", artist: "Artiste", album: "Album", durationMs: 125_500 };
const record = {
    trackName: tags.title, artistName: tags.artist, albumName: tags.album, duration: 125.5,
    instrumental: false, syncedLyrics: "[00:02.00][00:06.50]Début\n[00:04]Suite\n[00:08.001]♪\n[00:10.1]Fin",
    plainLyrics: "Début\nSuite\nFin"
};

function response(data = record, status = 200) {
    return { status, body: new TextEncoder().encode(JSON.stringify(data)) };
}

function fixture({ choice = 0, data = undefined, result, keepActive = true } = {}) {
    let now = 12_000;
    let active = keepActive;
    let table;
    let output = result ?? (() => response(data));
    const set = { enabled: true, delay: 0, showNote: true, showErrors: true };
    const seen = { requests: [], prompts: [], pages: [], toasts: [], changes: 0 };
    const player = createMusicLyrics({
        async fetchBytes(url, init) {
            seen.requests.push({ url: new URL(url), init });
            return output(url);
        },
        sleep() { return new Promise(() => {}); },
        open(spec) {
            const pane = { ...spec, closed: false, revoke() { this.closed = true; } };
            seen.pages.push(pane);
            return pane;
        },
        async ask(options) { seen.prompts.push(options); return choice; },
        notice(text) { seen.toasts.push(text); }
    }, () => set, () => { seen.changes++; }, "1.32.5", () => now);
    const session = {};
    function update(meta = {}) {
        table = { session, source, ...tags, positionMs: 1000, playbackRate: 1, sampledAt: now, current: () => active, ...meta };
        player.update(table);
    }
    update();
    return {
        player, seen, set, update,
        get track() { return table; },
        active(next) { active = next; },
        advance(ms) { now += ms; },
        response(next) { output = next; }
    };
}

test("parses LRC fractions, repeated timecodes and plain lyrics while checking exact metadata", () => {
    const lyrics = readLrclibLyrics(record, tags);
    assert.deepEqual(lyrics.timed, [
        { at: 2000, text: "Début" }, { at: 4000, text: "Suite" }, { at: 6500, text: "Début" },
        { at: 8001, text: "" }, { at: 10100, text: "Fin" }
    ]);
    assert.equal(lyricIndex(lyrics.timed, 1999, 0), -1);
    assert.equal(lyricIndex(lyrics.timed, 1750, 250), 0);
    assert.equal(lyricIndex(lyrics.timed, 4000, -250), 0);
    assert.equal(readLrclibLyrics({ ...record, duration: 123.49 }, tags), undefined);
    assert.equal(readLrclibLyrics({ ...record, artistName: "Autre artiste" }, tags), undefined);
    assert.equal(readLrclibLyrics({ ...record, albumName: "Autre album" }, tags), undefined);
    assert.deepEqual(readLrclibLyrics({ ...record, instrumental: true }, tags), { timed: [], plain: [], instrumental: true });
    assert.deepEqual(readLrclibLyrics({ ...record, syncedLyrics: null, plainLyrics: "Ligne\nLigne\u202e masquée" }, tags).plain, ["Ligne"]);
});

test("asks before a read, uses only approved track data and follows the synchronized playback position", async () => {
    const f = fixture();
    assert.deepEqual(f.seen.requests, []);
    f.player.button().onPress();
    await setImmediate();
    assert.equal(f.seen.prompts.length, 1);
    const { url, init } = f.seen.requests[0];
    assert.equal(url.origin + url.pathname, "https://lrclib.net/api/get");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        track_name: tags.title, artist_name: tags.artist, album_name: tags.album, duration: "126"
    });
    assert.deepEqual(init, { maxBytes: 320_000, userAgent: "Midnightcord/1.32.5 (https://midnightcord.fr)" });
    assert.match(f.seen.pages[0].sections[0].text, /0:02   Début/);
    assert.equal(f.player.line(), undefined);
    f.advance(1050);
    assert.equal(f.player.line(), "Début");
    f.advance(2000);
    assert.equal(f.player.line(), "Suite");
    f.update({ positionMs: 8001, playbackRate: 0 });
    f.advance(4000);
    assert.equal(f.player.line(), undefined);
    f.update({ title: "Autre" });
    assert.equal(f.seen.requests.length, 1);
    assert.equal(f.seen.pages[0].closed, true);
});

test("session consent covers subsequent tracks, never a new account or player", async () => {
    const f = fixture({ choice: 1 });
    f.player.button().onPress();
    await setImmediate();
    assert.equal(f.player.hasConsent(), true);
    f.response(() => response({ ...record, trackName: "Suivante" }));
    f.update({ title: "Suivante" });
    await setImmediate();
    assert.equal(f.seen.requests.length, 2);
    assert.equal(f.seen.prompts.length, 1);
    assert.equal(f.seen.pages[0].closed, true);
    f.update({ session: {}, title: "Une autre session" });
    await setImmediate();
    assert.equal(f.player.hasConsent(), false);
    assert.equal(f.seen.requests.length, 2);
});

test("discards a late response and expired page callbacks after leaving the foreground", async () => {
    let resolve;
    const pending = new Promise(done => { resolve = done; });
    const f = fixture({ result: () => pending });
    f.player.button().onPress();
    await setImmediate();
    f.active(false);
    f.player.reset();
    resolve(response());
    await setImmediate();
    assert.equal(f.seen.pages.length, 0);
    assert.equal(f.player.line(), undefined);
    assert.equal(f.player.button(), undefined);
});

test("leaving and returning to the same song cannot revive a previous prompt or response", async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const f = fixture({ result: () => pending });
    f.player.button().onPress();
    await setImmediate();
    const previous = f.player.button();
    f.update({ title: "Suivante" });
    f.update();
    finish(response());
    await setImmediate();
    assert.equal(f.seen.pages.length, 0);
    previous.onPress();
    assert.equal(f.seen.prompts.length, 1);
    f.player.button().onPress();
    await setImmediate();
    assert.equal(f.seen.requests.length, 2);
    assert.equal(f.seen.pages.length, 1);
});

test("clears long instrumental gaps and uses the latest position to open timed lyrics", async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const f = fixture({ result: () => pending });
    f.player.button().onPress();
    await setImmediate();
    const lyrics = "[00:02]Introduction\n" + Array.from({ length: 28 }, (_, index) => {
        const second = index + 29;
        return "[00:" + second + "]Parole " + index;
    }).join("\n");
    f.update({ positionMs: 52_500, playbackRate: 0 });
    finish(response({ ...record, syncedLyrics: lyrics }));
    await setImmediate();
    assert.match(f.seen.pages[0].sections[0].text, /Parole 13/);
    f.update({ positionMs: 15_000, playbackRate: 0 });
    assert.equal(f.player.line(), undefined);
});

test("does not bypass provider rate limits or contact it when consent is declined", async () => {
    const declined = fixture({ choice: 2 });
    declined.player.button().onPress();
    await setImmediate();
    assert.equal(declined.seen.requests.length, 0);

    const throttle = fixture({ result: () => response(null, 429) });
    throttle.player.button().onPress();
    await setImmediate();
    assert.equal(throttle.seen.requests.length, 1);
    throttle.player.button().onPress();
    assert.equal(throttle.seen.requests.length, 1);
    throttle.advance(60_001);
    throttle.response(() => response(null, 404));
    throttle.player.button().onPress();
    await setImmediate();
    assert.equal(throttle.seen.requests.length, 2);
    assert.match(throttle.seen.pages.at(-1).sections[0].text, /Aucune parole/);
});

test("a previous page cannot change the lyrics after native pagination or a track change", async () => {
    const data = { ...record, syncedLyrics: null, plainLyrics: Array.from({ length: 42 }, (_, i) => "Ligne " + i).join("\n") };
    const f = fixture({ data });
    f.player.button().onPress();
    await setImmediate();
    const first = f.seen.pages[0];
    first.sections[1].buttons[0].onPress();
    const second = f.seen.pages[1];
    assert.equal(first.closed, true);
    assert.match(second.sections[0].text, /Ligne 14/);
    first.sections[1].buttons[0].onPress();
    assert.equal(f.seen.pages.length, 2);
    f.update({ title: "Autre" });
    assert.equal(second.closed, true);
    second.sections[1].buttons[0].onPress();
    assert.equal(f.seen.pages.length, 2);
});
