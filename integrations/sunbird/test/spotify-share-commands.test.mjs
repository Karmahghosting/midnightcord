/*
 * Midnightcord port of SpotifyShareCommands.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerSpotifyShareCommands } from "../spotify-share-commands.mts";

const accountId = "123456789012345678", otherAccount = "234567890123456789";
const channelId = "345678901234567890", otherChannel = "456789012345678901";
const track = "A".repeat(22), album = "4".repeat(22), artist = "b".repeat(22);
const now = 1_800_000_000_000;
const activity = {
    name: "Spotify", type: 2, sync_id: track, details: "Titre de test",
    timestamps: { start: now - 1000, end: now + 1000 },
    metadata: { type: "track", album_id: album, artist_ids: [artist, "C".repeat(22)] }
};

function fixture({ enabled = true, insert = async () => true, without, commands, gateway = {
    presenceUpdate: "presence", ready: "ready", sessionsReplace: "sessions"
} } = {}) {
    const place = { currentUserId: accountId, channelId };
    const state = { foreground: accountId, now };
    const hooks = new Map(), composer = new Set(), pages = [], drafts = [], notices = [];
    let schema, unload, switchAccount;
    const host = {
        commands,
        gateway,
        hook(signal, handler) { hooks.set(signal, handler.after); },
        settings: { define(options) {
            schema = options;
            state.spotifyShareCommandsEnabled = schema.spotifyShareCommandsEnabled.default;
            return state;
        } },
        discord: { foregroundUser: () => state.foreground },
        ui: {
            currentPlace: () => ({ ...place }),
            supportsRevocablePageOnClose: true,
            supportsRevocablePageInput: true,
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { this.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            addComposerButton(options) { composer.add(options); return () => composer.delete(options); },
            insertComposerForForeground(options) {
                assert.equal(pages.at(-1)?.closed, true);
                drafts.push(options);
                return insert(options);
            },
            toast: message => notices.push(message)
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    if (without) delete host.ui[without];
    const module = registerSpotifyShareCommands(host, { enabled }, () => state.now);
    module?.refresh();
    return {
        module, schema, state, place, composer, pages, drafts, notices,
        open: () => schema.spotifyShareCommandsOpen.onPress(),
        buttons: () => pages.at(-1).sections.find(section => section.type === "buttons").buttons,
        setEnabled(value) { state.spotifyShareCommandsEnabled = value; schema.spotifyShareCommandsEnabled.onChange(); },
        switchTo(id) { place.currentUserId = state.foreground = id; switchAccount(id); },
        presence(activities = [activity], user = accountId, ok = true) { hooks.get("presence")({ user: { id: user }, activities }, ok); },
        ready(id, session_id, sessions) { hooks.get("ready")({ user: { id }, session_id, sessions }, true); },
        sessions(sessions) { hooks.get("sessions")(sessions, true); },
        unload() { unload(); }
    };
}

function commandHost() {
    const entries = new Map();
    return {
        entries,
        list: () => [...entries.values()],
        register(spec) {
            assert.ok(!entries.has(spec.name));
            entries.set(spec.name, spec);
            return () => entries.delete(spec.name);
        }
    };
}

test("settings install the three Classic shortcuts without replacing another command or sending twice", () => {
    const commands = commandHost();
    const f = fixture({ commands, enabled: false });
    assert.equal(commands.entries.size, 0);
    f.setEnabled(true);
    f.module.refresh();
    f.presence();
    for (const [kind, id] of Object.entries({ track, album, artist })) {
        const cmd = commands.entries.get(kind);
        assert.equal(cmd.execute("", f.place), "https://open.spotify.com/" + kind + "/" + id);
        assert.equal(cmd.execute("raw", { ...f.place, options: { message: " À écouter " } }),
            "À écouter https://open.spotify.com/" + kind + "/" + id);
    }
    assert.equal(f.drafts.length, 0);
    const stale = commands.entries.get("track");
    f.setEnabled(false);
    assert.equal(commands.entries.size, 0);
    commands.register({ name: "album" });
    f.setEnabled(true);
    f.presence();
    assert.equal(stale.execute("", f.place), undefined);
    f.unload();
    assert.deepEqual([...commands.entries.keys()], ["album"]);
});

test("shortcuts fail closed on stale accounts, channels, incomplete metadata and invalid text", () => {
    const commands = commandHost();
    const f = fixture({ commands });
    const execute = commands.entries.get("album").execute;
    f.presence([{ ...activity, metadata: undefined }]);
    assert.equal(execute("", f.place), undefined);
    f.presence();
    for (const ctx of [{}, { ...f.place, channelId: otherChannel }, { ...f.place, currentUserId: otherAccount },
        ...[null, 1, "a\nb", "a".repeat(1001)].map(message => ({ ...f.place, options: { message } }))])
        assert.equal(execute("", ctx), undefined);
    f.state.now += 2000;
    assert.equal(execute("", f.place), undefined);
    f.state.now = now;
    f.switchTo(otherAccount);
    assert.equal(execute("", f.place), undefined);
});

test("SpotifyShareCommands requires the native draft API, safe pages and a playback source, and ignores events until enabled", () => {
    assert.equal(fixture({ without: "insertComposerForForeground" }).schema, undefined);
    assert.equal(fixture({ without: "supportsRevocablePageOnClose" }).module, undefined);
    assert.equal(fixture({ gateway: { ready: "ready" } }).module, undefined);
    const f = fixture({ enabled: false });
    f.presence();
    f.open();
    assert.equal(f.composer.size, 0);
    f.setEnabled(true);
    f.module.refresh();
    assert.equal(f.composer.size, 1);
    f.open();
    assert.equal(f.pages.length, 0);
    f.presence();
    f.open();
    assert.equal(f.pages.length, 1);
    f.setEnabled(false);
    assert.equal(f.composer.size, 0);
    assert.equal(f.pages[0].closed, true);
});

test("SpotifyShareCommands inserts one canonical URL only on explicit song, album or first artist selection", () => {
    const f = fixture({ gateway: { presenceUpdate: "presence" } });
    f.presence();
    const [composer] = f.composer;
    assert.equal(composer.backpackId, "SpotifyShareCommands");
    composer.onPress({ ...f.place, channelId: otherChannel });
    assert.equal(f.pages.length, 0);
    for (const [index, open] of [f.open, f.module.buttons[0].onPress, () => composer.onPress(f.place)].entries()) {
        open();
        assert.equal(f.drafts.length, index);
        assert.deepEqual(f.buttons().map(button => button.label), ["Morceau", "Album", "Artiste"]);
        const press = f.buttons()[index].onPress;
        press();
        press();
    }
    assert.deepEqual(f.drafts, ["track/" + track, "album/" + album, "artist/" + artist]
        .map(path => ({ accountId, channelId, text: "https://open.spotify.com/" + path })));
});

test("optional text stays on its page and accompanies only the explicitly chosen link in the draft", () => {
    const f = fixture();
    f.presence();
    f.open();
    const input = f.pages[0].sections.find(section => section.type === "input");
    input.onSubmit("  ma découverte  ");
    assert.deepEqual(f.drafts, []);
    f.buttons()[1].onPress();
    assert.equal(f.drafts[0].text, "ma découverte https://open.spotify.com/album/" + album);
    f.open();
    input.onSubmit("ancien message");
    const current = f.pages[1].sections.find(section => section.type === "input");
    current.onSubmit("x".repeat(1001));
    current.onSubmit("x\ny");
    f.buttons()[0].onPress();
    assert.equal(f.drafts[1].text, "https://open.spotify.com/track/" + track);
    const legacy = fixture({ without: "supportsRevocablePageInput" });
    legacy.presence();
    legacy.open();
    assert.equal(legacy.pages[0].sections.some(section => section.type === "input"), false);
});

test("missing Spotify metadata uses only official typed label links and never propagates tracking parameters", () => {
    const f = fixture();
    const fallback = {
        ...activity, metadata: undefined, sync_id: undefined, details_url: "https://open.spotify.com/track/" + track + "?si=tracking",
        assets: { large_url: "https://open.spotify.com/intl-fr/album/" + album }, state_url: "https://open.spotify.com/artist/" + artist
    };
    f.presence([fallback]);
    f.open();
    assert.deepEqual(f.buttons().map(button => button.label), ["Morceau", "Album", "Artiste"]);
    f.buttons()[0].onPress();
    assert.equal(f.drafts[0].text, "https://open.spotify.com/track/" + track);
    f.presence([{ ...fallback, assets: { large_url: "https://evil.invalid/album/" + album }, state_url: fallback.details_url }]);
    f.open();
    assert.deepEqual(f.buttons().map(button => button.label), ["Morceau"]);
    for (const bad of [{ sync_id: null }, { details_url: fallback.details_url + "&redirect=bad" },
        { details_url: "https://open.spotify.com.test/track/" + track }]) {
        f.presence([{ ...fallback, ...bad }]);
        f.open();
    }
    assert.equal(f.pages.length, 2);
});

test("SpotifyShareCommands rejects non-self, expired, malformed and local activity, never sharing arbitrary URLs", () => {
    const f = fixture();
    f.presence([activity], otherAccount);
    f.open();
    f.presence([activity], accountId, false);
    f.open();
    for (const bad of [null, { type: 0 }, { name: "Music" }, { sync_id: null }, { sync_id: track + "\n" },
        { sync_id: "https://bad.invalid/" }, { metadata: { type: "episode" } }, { timestamps: null },
        { timestamps: { start: now - 100, end: now } }, { timestamps: { start: now + 1, end: now + 10 } }]) {
        f.presence([bad && { ...activity, ...bad }]);
        f.open();
    }
    assert.equal(f.pages.length, 0);
    f.presence([{ ...activity, metadata: { album_id: "https://bad.invalid/", artist_ids: ["", artist] } }]);
    f.open();
    assert.deepEqual(f.buttons().map(button => button.label), ["Morceau"]);
    f.presence([]);
    assert.equal(f.pages[0].closed, true);
    assert.deepEqual(f.drafts, []);
});

test("SpotifyShareCommands associates session updates with the signed-in foreground READY session only", () => {
    const f = fixture({ gateway: { ready: "ready", sessionsReplace: "sessions" } });
    const combined = { session_id: "all", activities: [activity] };
    f.ready(otherAccount, "other", [combined]);
    f.open();
    f.ready(accountId, "own", []);
    f.sessions([combined, { session_id: "other" }]);
    f.open();
    assert.equal(f.pages.length, 0);
    f.sessions([combined, { session_id: "own" }]);
    f.open();
    assert.equal(f.pages.length, 1);
    f.sessions([{ session_id: "all", activities: [] }, { session_id: "own", activities: [activity] }]);
    assert.equal(f.pages[0].closed, true);
    f.switchTo(otherAccount);
    f.sessions([combined, { session_id: "own" }]);
    f.open();
    assert.equal(f.pages.length, 1);
    f.ready(otherAccount, "other", [{ session_id: "other", activities: [activity] }]);
    f.open();
    f.buttons()[0].onPress();
    assert.equal(f.drafts[0].accountId, otherAccount);
});

test("SpotifyShareCommands rejects callbacks after navigation, account changes, playback changes or teardown", () => {
    for (const change of [
        f => { f.place.channelId = otherChannel; },
        f => { f.place.currentUserId = otherAccount; },
        f => { f.state.foreground = otherAccount; },
        f => { f.switchTo(otherAccount); f.switchTo(accountId); },
        f => { f.state.now += 1000; },
        f => f.presence([{ ...activity, sync_id: album }]),
        f => f.pages[0].onClose(),
        f => f.open(),
        f => { f.setEnabled(false); f.setEnabled(true); },
        f => f.unload()
    ]) {
        const f = fixture();
        f.presence();
        f.open();
        const press = f.buttons()[0].onPress;
        change(f);
        press();
        assert.deepEqual(f.drafts, []);
    }
});

test("SpotifyShareCommands reports draft refusal without retrying, and drops late errors on account switch", async () => {
    const f = fixture({ insert: async () => false });
    f.presence();
    f.open();
    f.buttons()[0].onPress();
    await setImmediate();
    assert.match(f.notices.at(-1), /brouillon/);
    assert.equal(f.drafts.length, 1);
    f.open();
    f.buttons()[0].onPress();
    f.switchTo(otherAccount);
    await setImmediate();
    assert.equal(f.notices.length, 1);
});
