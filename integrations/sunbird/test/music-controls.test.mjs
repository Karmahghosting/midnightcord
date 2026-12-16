/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerCloudSettingsImport } from "../cloud-settings-import.mts";
import { registerMusicControls } from "../music-controls.mts";

const account = "123456789012345678";
const other = "223456789012345678";
const spotify = "Spotify.exe";
const tidal = "TIDAL.exe";
const hash = "a".repeat(64);
const library = { url: "https://port-fixture.invalid/Midnightcord-Media-x64.dll", sha256: hash };

function fixture(defaults, {
    choice = 0, pending, providedLibrary = library, omit, loadResult, lyrics, seek, seekInput = true, presentation
} = {}) {
    let identity = account;
    let switchAccount, unload, schema;
    let ticket = 0;
    let playing = true;
    let revision = "0123456789abcdef";
    let positionMs = 20_000;
    const jobs = new Map();
    const settings = {};
    const calls = { loads: [], requests: [], cancels: [], notices: [], panels: [], choosers: [], lyrics: [], lyricPages: [], waiters: [] };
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
                    : request.kind === "control" || request.kind === "seek" ? { applied: true }
                    : { source: request.source, title: "Test", artist: "Artiste", album: "Album",
                        playing, revision, positionMs, durationMs: 60_000,
                        seek: seek && { revision: revision.split("").reverse().join(""), ...seek },
                        play: true, pause: true, previous: true, restart: true, next: true };
                if (request.kind === "control") playing = request.action === "play";
                if (request.kind === "seek") positionMs = request.positionMs;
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
            ...((lyrics || seek) && {
                async showSheet() { return 0; },
                openRevocablePage(spec) {
                    const page = { spec, revoked: false };
                    calls.lyricPages.push(page);
                    return { revoke() { page.revoked = true; spec.onClose?.(); } };
                }
            }),
            ...(seek && seekInput && { supportsRevocablePageInput: true, supportsRevocablePageOnClose: true }),
            toast(text) { calls.notices.push(text); }
        },
        settings: { define(spec) {
            schema = spec;
            for (const [key, value] of Object.entries(spec)) settings[key] = value.default;
            return settings;
        } },
        sleep(ms) { return new Promise(resolve => calls.waiters.push({ ms, resolve })); },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    if (omit) delete host.ui[omit];
    const module = registerMusicControls(host, providedLibrary, defaults, undefined, presentation);
    return {
        module, calls, schema, settings,
        setRevision(value) { revision = value; },
        setSeek(value) { seek = value; },
        set(key, state) { settings[key] = state; schema[key].onChange?.(); },
        switch(id) { identity = id; switchAccount(id); },
        unload() { unload(); }
    };
}

test("publishes the verified player's controls to Dynamic Island and restores the separate panel without another transport read", async () => {
    const offered = [];
    let useIsland = true;
    const f = fixture({ enabled: true }, { presentation: {
        presentsSpotify() { return true; },
        presentPlayback(next) {
            offered.push(next);
            return useIsland && next?.service === "Spotify";
        }
    } });
    f.module.buttons[0].onPress();
    await setImmediate();
    assert.equal(f.calls.panels.length, 0);
    assert.equal(offered.at(-1).service, "Spotify");
    assert.equal(offered.at(-1).account, account);
    assert.equal(offered.at(-1).playing, true);
    assert.equal(offered.at(-1).panel.title, "Test");
    const initialRequestCount = f.calls.requests.length;
    useIsland = false;
    f.module.refreshPresentation();
    assert.equal(f.calls.panels[0].options.title, "Test");
    assert.equal(f.calls.requests.length, initialRequestCount);
    const pause = offered.at(-1).panel.buttons.find(button => button.label === "Pause");
    f.switch(other);
    assert.equal(f.calls.panels[0].removed, true);
    assert.equal(offered.at(-1), undefined);
    pause.onPress();
    assert.equal(f.calls.requests.length, initialRequestCount);
});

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

test("restores only the Classic lyric delay steps and keeps the selected track and cached lyrics", async t => {
    t.mock.method(Date, "now", () => 1_800_000_000_000);
    const key = "musicControlsLyricsDelay";
    const f = fixture({ enabled: true, showSpotifyControls: true, showSpotifyLyrics: true, lyricDelay: -2500, lyricsPosition: "above" }, { lyrics: true });
    t.after(() => f.unload());
    const spec = f.schema[key];
    assert.deepEqual([spec.type, spec.default, spec.writable, spec.min, spec.max], ["number", -2500, true, -2500, 2500]);
    assert.equal(fixture({ lyricDelay: 249 }, { lyrics: true }).settings[key], 0);
    assert.equal(fixture({ lyricDelay: 250 }).schema[key], undefined);
    let local = f.settings[key];
    const writes = [], commands = new Map(), confirmations = [], copies = [];
    Object.defineProperty(f.settings, key, {
        get: () => local,
        set(value) {
            assert.ok(Number.isFinite(value) && value >= spec.min && value <= spec.max);
            writes.push(value);
            local = value;
        }
    });
    const cloud = registerCloudSettingsImport({
        commands: { register(command) { commands.set(command.name, command); } },
        ui: {
            copy(text) { copies.push(JSON.parse(text)); },
            showSheet(sheet) {
                const pending = Promise.withResolvers();
                confirmations.push({ sheet, approve: pending.resolve });
                return pending.promise;
            }
        },
        onAccountSwitch() {},
        onUnload() {}
    }, f.schema, f.settings);
    const restore = lyricDelay => commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, options: { fichier: { data: Buffer.from(JSON.stringify({ plugins: { MusicControls: { lyricDelay } } })) } },
        reply() {}
    });

    f.module.buttons[0].onPress();
    await setImmediate();
    const panel = f.calls.panels[0];
    assert.deepEqual(f.calls.lyrics, []);
    panel.options.buttons.find(button => button.label === "Paroles").onPress();
    await setImmediate();
    assert.equal(panel.options.subtitle, "Artiste · Album");
    const transportCount = f.calls.requests.length;
    const lyricPage = f.calls.lyricPages[0];

    for (const invalid of [-2501, 2501, -1750.5, 125, "-1750", Infinity, NaN]) await restore(invalid);
    assert.equal(confirmations.length, 0);
    assert.deepEqual(writes, []);
    assert.equal(local, -2500);

    const pending = restore(-1750);
    assert.equal(confirmations.length, 1);
    assert.match(confirmations[0].sheet.text, /-2500 → -1750/u);
    assert.equal(local, -2500);
    confirmations[0].approve(0);
    await pending;
    assert.deepEqual(writes, [-1750]);
    f.module.refreshPresentation();
    assert.equal(panel.options.subtitle, "Parole synchronisée\nArtiste · Album");
    assert.equal(f.settings.musicControlsLyricsPosition, "above");
    assert.equal(f.calls.requests.length, transportCount);
    assert.equal(f.calls.lyrics.length, 1);
    assert.equal(lyricPage.revoked, false);
    cloud.buttons[0].onPress();
    assert.equal(copies.at(-1).plugins.MusicControls.lyricDelay, -1750);
});

test("requires a native panel and an HTTPS pinned media library", () => {
    assert.equal(fixture({ enabled: true }, { omit: "addUserPanel" }).module, undefined);
    assert.equal(fixture({ enabled: true }, { providedLibrary: { ...library, url: library.url.replace("https", "http") } }).module, undefined);
    assert.equal(fixture({ enabled: true }, { providedLibrary: { ...library, url: library.url + "?token=ignored" } }).module, undefined);
});

test("seeks the exact selected player after explicit native time entry", async () => {
    const f = fixture({ enabled: true, showSpotifyControls: true }, { seek: { firstMs: 2_500, lastMs: 55_990 } });
    f.module.buttons[0].onPress();
    await setImmediate();
    const panel = f.calls.panels[0];
    panel.options.buttons.find(button => button.label === "Aller à un instant…").onPress();
    const page = f.calls.lyricPages[0];
    assert.match(page.spec.sections[0].text, /De 0:03 à 0:55/);
    const input = page.spec.sections.find(section => section.type === "input");
    assert.equal(input.initial, "0:20");
    for (const bad of ["0:02", "0:56", "0:60", "1.5", "spotify:track:x"]) input.onSubmit(bad);
    assert.equal(f.calls.requests.length, 2);
    input.onSubmit("0:44");
    await setImmediate();
    assert.deepEqual(f.calls.requests.slice(2), [
        { kind: "seek", source: spotify, revision: "fedcba9876543210", positionMs: 44_000 },
        { kind: "snapshot", source: spotify }
    ]);
    assert.equal(panel.options.progress.start, "0:44");
    assert.equal(page.revoked, true);
    input.onSubmit("0:45");
    assert.equal(f.calls.requests.length, 4);
});

test("keeps the native seek page across normal samples and rechecks the seekable bounds", async () => {
    const f = fixture({ enabled: true, showSpotifyControls: true }, { seek: { firstMs: 0, lastMs: 55_000 } });
    f.module.buttons[0].onPress();
    await setImmediate();
    f.calls.panels[0].options.buttons.find(button => button.label === "Aller à un instant…").onPress();
    const page = f.calls.lyricPages[0];
    const input = page.spec.sections.find(section => section.type === "input");
    f.setSeek({ firstMs: 0, lastMs: 30_000 });
    f.calls.waiters.find(item => item.ms === 5_000).resolve();
    await setImmediate();
    assert.equal(page.revoked, false);
    input.onSubmit("0:44");
    assert.equal(f.calls.requests.filter(request => request.kind === "seek").length, 0);
    input.onSubmit("0:25");
    await setImmediate();
    assert.equal(f.calls.requests.find(request => request.kind === "seek")?.positionMs, 25_000);
});

test("revokes seek on a different track, account switch or UI dismissal", async () => {
    const f = fixture({ enabled: true, showSpotifyControls: true }, { seek: { firstMs: 0, lastMs: 59_000 } });
    f.module.buttons[0].onPress();
    await setImmediate();
    const panel = f.calls.panels[0];
    const open = () => panel.options.buttons.find(button => button.label === "Aller à un instant…").onPress();
    const input = page => page.spec.sections.find(section => section.type === "input");
    open();
    const first = f.calls.lyricPages[0];
    f.setRevision("fedcba9876543210");
    f.calls.waiters.find(item => item.ms === 5_000).resolve();
    await setImmediate();
    assert.equal(first.revoked, true);
    input(first).onSubmit("0:10");
    open();
    const secondPage = f.calls.lyricPages[1];
    secondPage.spec.onClose();
    input(secondPage).onSubmit("0:10");
    open();
    const third = f.calls.lyricPages[2];
    f.switch(other);
    assert.equal(third.revoked, true);
    input(third).onSubmit("0:10");
    assert.equal(f.calls.requests.filter(request => request.kind === "seek").length, 0);
});

test("keeps playback controls available with old SDKs, older DLLs and invalid seek capabilities", async () => {
    for (const options of [{}, { seek: { firstMs: 0, lastMs: 50_000 }, seekInput: false },
        { seek: { firstMs: 0, lastMs: 60_001 } }, { seek: { firstMs: 201, lastMs: 999 } }]) {
        const f = fixture({ enabled: true, showSpotifyControls: true }, options);
        f.module.buttons[0].onPress();
        await setImmediate();
        const buttons = f.calls.panels[0].options.buttons;
        assert.ok(buttons.some(button => button.label === "Pause"));
        assert.ok(!buttons.some(button => button.label === "Aller à un instant…"));
    }
});
