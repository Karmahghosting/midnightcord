/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerOpenInApp } from "../open-in-app.mts";
import preferencesModule from "../preferences.ts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const guild = "323456789012345678";
const channel = "423456789012345678";
const otherChannel = "523456789012345678";
const id = "623456789012345678";
const otherMessage = "723456789012345678";
const asset = "1A2b3C4d5E6f7G8h9I0jKl";
const track = "https://open.spotify.com/track/" + asset;
const album = "https://open.spotify.com/album/" + asset;

function fixture(options = {}) {
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const opens = [], choices = [], notices = [];
    const listeners = new Map();
    const settings = {};
    let schema, menu, accountSwitch, cleanup, removed, failOpen;
    let choose = () => Promise.resolve(0);
    const host = {
        settings: { define(spec) {
            schema = spec;
            for (const [key, schema] of Object.entries(spec)) settings[key] = schema.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(action) { menu = action; return () => { removed = true; }; },
            choose(options) { choices.push(options); return choose(); },
            openSpotifyResource(kind, id) {
                if (failOpen) throw new Error("Unable to start Spotify");
                opens.push([kind, id]);
            },
            openUrl() { assert.fail("OpenInApp must use only the Spotify handoff"); },
            toast: value => notices.push(value)
        },
        fetch() { assert.fail("OpenInApp must not fetch a URL or resolve redirects"); },
        gateway: { messageUpdate: "messageUpdate", messageDelete: "messageDelete", messageDeleteBulk: "messageDeleteBulk" },
        on(name, listener) { listeners.set(name, listener); },
        onAccountSwitch(fn) { accountSwitch = fn; },
        onUnload(fn) { cleanup = fn; }
    };
    if (options.omit) delete host.ui[options.omit];
    const module = registerOpenInApp(host, options.preferences);
    return {
        module, place, opens, choices, notices, settings,
        get schema() { return schema; },
        get menu() { return menu; },
        get removed() { return removed; },
        set(key, value) { settings[key] = value; schema[key].onChange(); },
        onChoose(fn) { choose = fn; },
        emit(name, change) { listeners.get(name)(change); },
        switch(value) { place.currentUserId = value; accountSwitch(value); },
        close() { cleanup(); },
        failOpen() { failOpen = true; }
    };
}

function context(content, overrides = {}) {
    return {
        currentUserId: account, channelId: channel, guildId: guild, messageId: id,
        message: { id, channel_id: channel, guild_id: guild, type: 0, content, ...overrides }
    };
}

function press(f, ctx) {
    assert.equal(f.menu.visible(ctx), true);
    f.menu.onPress(ctx);
}

test("uses a disabled-by-default native setting and hands off only the typed Spotify resource after a menu click", () => {
    const f = fixture();
    const ctx = context("écoute <https://open.spotify.com/intl-fr/track/" + asset + "?si=tracking#private>.");
    assert.equal(f.module.title, "OpenInApp");
    assert.equal(f.schema.openInAppEnabled.default, false);
    assert.equal(f.menu.visible(ctx), false);
    f.menu.onPress(ctx);
    assert.deepEqual(f.opens, []);
    f.set("openInAppEnabled", true);
    assert.equal(f.menu.visible(ctx), true);
    assert.deepEqual(f.opens, []);
    f.menu.onPress(ctx);
    f.menu.onPress(ctx);
    assert.deepEqual(f.opens, [["track", asset]]);
    assert.deepEqual(f.choices, []);
});

test("supports the six exact Spotify resource kinds and leaves other providers outside this port", () => {
    const f = fixture({ preferences: { enabled: true } });
    const kinds = ["track", "album", "artist", "playlist", "episode", "show"];
    for (const kind of kinds) press(f, context("(https://open.spotify.com/" + kind + "/" + asset + "),"));
    assert.deepEqual(f.opens, kinds.map(kind => [kind, asset]));
    for (const source of [
        "https://spotify.link/reference", "https://play.spotify.com/track/" + asset, "https://steamcommunity.com/id/demo",
        "https://open.spotify.com/user/" + asset, "https://open.spotify.com/prerelease/" + asset
    ]) assert.equal(f.menu.visible(context(source)), false);
});

test("accepts only canonical public Spotify links in visible unambiguous text", () => {
    const f = fixture({ preferences: { enabled: true } });
    for (const source of [
        "||" + track + "||", "｜｜" + track + "｜｜", "`" + track + "`", "```\n" + track + "\n```",
        "[somewhere else]( " + track + " )", "[somewhere else](" + track + ")", "    " + track, "\u202e " + track,
        "x".repeat(4_000) + " " + track, "http://open.spotify.com/track/" + asset,
        "https://open.spotify.com:443/track/" + asset, "https://open.spotify.com.align.test/track/" + asset,
        "https://open.spotify.com@outside.invalid/track/" + asset, "https://sub.open.spotify.com/track/" + asset,
        "https://open.spotify.com%2F/track/" + asset, "https://open.spotify.com/track/" + asset.slice(0, -1) + "_",
        "https://open.spotify.com/track/" + asset.slice(0, -1), track + "a", track + "/redirect",
        "spotify:track:" + asset, "https://open.spotify.com//track/" + asset
    ]) {
        const ctx = context(source);
        assert.equal(f.menu.visible(ctx), false, source);
        f.menu.onPress(ctx);
    }
    assert.deepEqual(f.opens, []);
});

test("rechecks the exact foreground account and message at click time and refuses deleted or hidden entries", () => {
    const f = fixture({ preferences: { enabled: true } });
    for (const ctx of [
        { ...context(track), currentUserId: null }, { ...context(track), currentUserId: otherAccount },
        { ...context(track), channelId: otherChannel }, { ...context(track), messageId: otherMessage },
        { ...context(track), message: null }, context(track, { guild_id: otherChannel }),
        context(track, { deleted: true }), context(track, { deleted_at: "hidden" }), context(track, { redacted: true }),
        context(track, { flags: 1 << 6 }), context(track, { flags: 1 << 13 }), context(track, { type: 21 })
    ]) assert.equal(f.menu.visible(ctx), false);
    assert.equal(f.menu.visible(context(track)), true);
    f.menu.onPress(context(album));
    assert.deepEqual(f.opens, []);
    assert.equal(f.menu.visible(context(track)), true);
    f.emit("messageDelete", { id, channel_id: channel });
    f.menu.onPress(context(track));
    assert.deepEqual(f.opens, []);

    const dm = { ...context(track, { guild_id: undefined, type: 19 }), guildId: undefined };
    f.place.guildId = null;
    press(f, dm);
    assert.deepEqual(f.opens, [["track", asset]]);
});

test("deduplicates equivalent links and requires a picker click to open the selected resource", async () => {
    const f = fixture({ preferences: { enabled: true } });
    let resolve;
    f.onChoose(() => new Promise(done => { resolve = done; }));
    const playlist = track.replace("/track/", "/playlist/");
    press(f, context([track, track + "?si=one", album, playlist].join("\n")));
    assert.equal(f.choices.length, 1);
    assert.deepEqual(f.choices[0].options, ["Morceau", "Album", "Playlist"].map(label => label + " · " + asset));
    assert.deepEqual(f.opens, []);
    f.emit("messageDelete", { id: otherMessage, channel_id: channel });
    resolve(1);
    await setImmediate();
    assert.deepEqual(f.opens, [["album", asset]]);
    f.onChoose(() => -1);
    press(f, context(track + " " + album));
    await setImmediate();
    assert.equal(f.opens.length, 1);
});

test("drops stale pending picker choices on a matching change, account or channel switch, disabled setting or unload", async () => {
    for (const interrupt of [
        f => f.emit("messageUpdate", { id, channel_id: channel }),
        f => f.emit("messageDeleteBulk", { ids: [otherMessage, id], channel_id: channel }),
        f => { f.switch(otherAccount); f.switch(account); },
        f => { f.place.channelId = otherChannel; },
        f => { f.set("openInAppSpotify", false); f.set("openInAppSpotify", true); },
        f => f.close()
    ]) {
        const f = fixture({ preferences: { enabled: true } });
        let resolve;
        f.onChoose(() => new Promise(done => { resolve = done; }));
        press(f, context(track + " " + album));
        interrupt(f);
        resolve(1);
        await setImmediate();
        assert.deepEqual(f.opens, []);
    }
});

test("uses no fallback on older hosts and preserves Classic's independent Spotify preference", () => {
    const unsupported = fixture({ omit: "openSpotifyResource", preferences: { enabled: true } });
    assert.equal(unsupported.module, undefined);
    assert.equal(unsupported.schema, undefined);
    assert.equal(unsupported.menu, undefined);
    const preferences = preferencesModule.readSunbirdPreferencesFromObject({ plugins: {
        OpenInApp: { enabled: true, spotify: false, steam: true }
    } });
    assert.deepEqual(preferences.OpenInApp, { enabled: true, spotify: false });
    const f = fixture({ preferences: preferences.OpenInApp });
    assert.equal(f.menu.visible(context(track)), false);
    f.set("openInAppSpotify", true);
    f.failOpen();
    press(f, context(track));
    assert.deepEqual(f.opens, []);
    assert.deepEqual(f.notices, ["Impossible d’ouvrir ce lien dans Spotify."]);
    f.close();
    assert.equal(f.removed, true);
});
