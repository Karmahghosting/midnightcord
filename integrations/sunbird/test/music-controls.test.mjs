/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerMusicControls } from "../music-controls.mts";

const account = "123456789012345678";
const other = "223456789012345678";
const spotify = "Spotify.exe";
const tidal = "TIDAL.exe";
const hash = "a".repeat(64);
const library = { url: "https://port-fixture.invalid/Midnightcord-Media-x64.dll", sha256: hash };

function fixture(defaults, { choice = 0, pending, providedLibrary = library, omit, loadResult, lyrics } = {}) {
    let identity = account;
    let switchAccount, unload, schema;
    let ticket = 0;
    let playing = true;
    const jobs = new Map();
    const settings = {};
    const calls = { loads: [], requests: [], cancels: [], notices: [], panels: [], choosers: [], lyrics: [], lyricPages: [] };
    const host = {
        platform: "windows",
        ...(lyrics && { supportsFetchBytesUserAgent: true, async fetchBytes(url) {
            calls.lyrics.push(new URL(url));
            return { status: 200, body: new TextEncoder().encode(JSON.stringify({
                trackName: "Test", artistName: "Artiste", albumName: "Album", duration: 60,
                instrumental: false, syncedLyrics: "[00:18]Parole synchronisée"
            })) };
        } }),
        native: {
            async load(url, checksum) {
                calls.loads.push({ url, sha256: checksum });
                return loadResult ? await loadResult : 7;
            },
            call(id, operation, input) {
                assert.equal(id, 7);
                if (operation === "midnightcord_media_enqueue") {
                    const request = JSON.parse(input);
                    const id = String(++ticket);
                    calls.requests.push(request);
                    jobs.set(id, request);
                    return JSON.stringify({ id });
                }
                if (operation === "midnightcord_media_cancel") {
                    calls.cancels.push(input);
                    jobs.delete(input);
                    return JSON.stringify({ cancelled: true });
                }
                assert.equal(operation, "midnightcord_media_poll");
                const request = jobs.get(input);
                assert.ok(request);
                if (pending?.(request)) return JSON.stringify({ pending: true });
                jobs.delete(input);
                const value = request.kind === "sources" ? { sources: [spotify, tidal] }
                    : request.kind === "control" ? { applied: true }
                    : { source: request.source, title: "Test", artist: "Artiste", album: "Album",
                        playing, revision: "0123456789abcdef", positionMs: 20_000, durationMs: 60_000,
                        play: true, pause: true, previous: true, restart: true, next: true };
                if (request.kind === "control") playing = request.action === "play";
                return JSON.stringify({ value });
            }
        },
        ui: {
            currentPlace() { return { currentUserId: identity }; },
            addUserPanel(options) {
                const state = { options, removed: false };
                calls.panels.push(state);
                return Object.assign(() => { state.removed = true; }, { update(options) { state.options = options; } });
            },
            async choose(options) { calls.choosers.push(options); return choice; },
            ...(lyrics && {
                async showSheet() { return 0; },
                openRevocablePage(spec) {
                    const page = { spec, revoked: false };
                    calls.lyricPages.push(page);
                    return { revoke() { page.revoked = true; } };
                }
            }),
            toast(text) { calls.notices.push(text); }
        },
        settings: { define(spec) {
            schema = spec;
            for (const [key, value] of Object.entries(spec)) settings[key] = value.default;
            return settings;
        } },
        sleep() { return new Promise(() => {}); },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    if (omit) delete host.ui[omit];
    const module = registerMusicControls(host, providedLibrary, defaults);
    return {
        module, calls, settings,
        set(key, state) { settings[key] = state; schema[key].onChange?.(); },
        switch(id) { identity = id; switchAccount(id); },
        unload() { unload(); }
    };
}

test("opens only the selected reader and sends each native transport command on an explicit press", async () => {
    const f = fixture({ showSpotifyControls: true, showTidalControls: true }, { choice: 1 });
    assert.deepEqual(f.module.buttons, []);
    assert.deepEqual(f.calls.loads, []);
    f.set("musicControlsEnabled", true);
    assert.deepEqual(f.calls.requests, []);
    f.module.buttons[0].onPress();
    await setImmediate();
    assert.deepEqual(f.calls.loads, [library]);
    assert.deepEqual(f.calls.requests, [{ kind: "sources" }, { kind: "snapshot", source: tidal }]);
    const panel = f.calls.panels[0];
    assert.equal(panel.options.title, "Test");
    assert.equal(panel.options.subtitle, "Artiste · Album");
    assert.deepEqual(panel.options.progress, { value: 1 / 3, start: "0:20", end: "1:00" });
    const pause = panel.options.buttons.find(button => button.label === "Pause");
    pause.onPress();
    await setImmediate();
    assert.deepEqual(f.calls.requests.slice(2), [
        { kind: "control", source: tidal, action: "pause", revision: "0123456789abcdef" },
        { kind: "snapshot", source: tidal }
    ]);
    assert.ok(panel.options.buttons.some(button => button.label === "Lire"));
    f.unload();
    assert.equal(panel.removed, true);
    pause.onPress();
    assert.equal(f.calls.requests.length, 4);
});

test("cancelled foreground requests stop the queued worker and discard native panels", async () => {
    const f = fixture({ enabled: true, showSpotifyControls: true }, { pending: request => request.kind === "snapshot" });
    f.module.buttons[0].onPress();
    await setImmediate();
    assert.deepEqual(f.calls.requests, [{ kind: "sources" }, { kind: "snapshot", source: spotify }]);
    f.switch(other);
    assert.ok(f.calls.cancels.includes("2"));
    assert.deepEqual(f.calls.panels, []);
    assert.equal(f.module.buttons.length, 1);
});

test("a switch during the hashed library load cannot start Windows work", async () => {
    let loaded;
    const loadResult = new Promise(resolve => { loaded = resolve; });
    const f = fixture({ enabled: true }, { loadResult });
    f.module.buttons[0].onPress();
    f.switch(other);
    loaded(7);
    await setImmediate();
    assert.deepEqual(f.calls.requests, []);
    assert.deepEqual(f.calls.choosers, []);
});

test("retains the Classic player and previous-button options in the native renderer", async () => {
    const f = fixture({ enabled: true, showSpotifyControls: false, showTidalControls: true, previousButtonRestartsTrack: false });
    f.module.buttons[0].onPress();
    await setImmediate();
    assert.deepEqual(f.calls.choosers[0].options, ["TIDAL · TIDAL.exe"]);
    const panel = f.calls.panels[0];
    panel.options.buttons.find(button => button.label === "Précédent").onPress();
    await setImmediate();
    assert.deepEqual(f.calls.requests.at(-2), { kind: "control", source: tidal, action: "previous", revision: "0123456789abcdef" });
    f.set("musicControlsRestartPrevious", true);
    panel.options.buttons.find(button => button.label === "Précédent").onPress();
    await setImmediate();
    assert.deepEqual(f.calls.requests.at(-2), { kind: "control", source: tidal, action: "previousOrRestart", revision: "0123456789abcdef" });
});

test("an opted-in player renders the synchronized lyric in the native panel and revokes its page on account switch", async () => {
    const f = fixture({ enabled: true, showSpotifyControls: true, showSpotifyLyrics: true, lyricsPosition: "above" }, { lyrics: true });
    f.module.buttons[0].onPress();
    await setImmediate();
    assert.deepEqual(f.calls.lyrics, []);
    const panel = f.calls.panels[0];
    const button = panel.options.buttons.find(button => button.label === "Paroles");
    assert.ok(button);
    button.onPress();
    await setImmediate();
    assert.equal(f.calls.lyrics[0].searchParams.get("track_name"), "Test");
    assert.equal(panel.options.subtitle, "Parole synchronisée\nArtiste · Album");
    f.switch(other);
    assert.equal(panel.removed, true);
    assert.equal(f.calls.lyricPages[0].revoked, true);
    button.onPress();
    assert.equal(f.calls.lyrics.length, 1);
});

test("requires a native panel and an HTTPS pinned media library", () => {
    assert.equal(fixture({ enabled: true }, { omit: "addUserPanel" }).module, undefined);
    assert.equal(fixture({ enabled: true }, { providedLibrary: { ...library, url: library.url.replace("https", "http") } }).module, undefined);
    assert.equal(fixture({ enabled: true }, { providedLibrary: { ...library, url: library.url + "?token=ignored" } }).module, undefined);
});
