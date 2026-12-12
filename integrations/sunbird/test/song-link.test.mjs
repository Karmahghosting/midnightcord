/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerSongLink } from "../song-link.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const guild = "323456789012345678";
const otherGuild = "423456789012345678";
const channel = "523456789012345678";
const otherChannel = "623456789012345678";
const id = "723456789012345678";
const otherMessage = "823456789012345678";
const spotifyId = "4cOdK2wGLETKBW3PvgPWqT";
const youtubeId = "dQw4w9WgXcQ";
const appleId = "1051394215";
const spotify = `https://open.spotify.com/track/${spotifyId}`;
const youtube = `https://music.youtube.com/watch?v=${youtubeId}`;
const apple = `https://music.apple.com/us/album/hello/1051394208?i=${appleId}`;
const tidal = "https://listen.tidal.com/track/491206012";
const deezer = "https://www.deezer.com/fr/track/781592622";

function fixture({ enabled = true, omit } = {}) {
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const settings = { songLinkEnabled: enabled };
    const pages = [];
    const urls = [];
    const toasts = [];
    const handlers = {};
    let unregister, menu, schema, switchAccount, cleanup, openError;
    const host = {
        settings: { define(spec) {
            schema = spec.songLinkEnabled;
            settings.songLinkEnabled = schema.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(action) {
                menu = action;
                return () => { unregister = true; };
            },
            supportsRevocablePageOnClose: true,
            openRevocablePage(options) {
                const page = { ...options, revoked: false, revoke() { this.revoked = true; this.onClose(); } };
                pages.push(page);
                return page;
            },
            openUrl(url) { if (openError) throw openError; urls.push(url); },
            toast: value => toasts.push(value)
        },
        fetch() { assert.fail("SongLink must not connect to a resolver through the plugin"); },
        gateway: { messageUpdate: "messageUpdate", messageDelete: "messageDelete", messageDeleteBulk: "messageDeleteBulk" },
        on(name, run) { handlers[name] = run; },
        onAccountSwitch(change) { switchAccount = change; },
        onUnload(unload) { cleanup = unload; }
    };
    if (omit) delete host.ui[omit];
    const module = registerSongLink(host, { enabled });
    return {
        module, pages, urls, toasts, handlers, place,
        get schema() { return schema; },
        get menu() { return menu; },
        get removed() { return unregister; },
        failOpen() { openError = true; },
        toggle(value) { settings.songLinkEnabled = value; schema.onChange(); },
        switchTo(value) { place.currentUserId = value; switchAccount(value); },
        unload() { cleanup(); }
    };
}

function context(content, overrides = {}) {
    return {
        messageId: id, currentUserId: account, channelId: channel, guildId: guild,
        message: { id, channel_id: channel, guild_id: guild, type: 0, content, ...overrides }
    };
}

function buttons(page) { return page.sections.find(section => section.type === "buttons").buttons; }

test("uses a Settings switch and requires the explicit native action before opening Songlink", () => {
    const f = fixture({ enabled: false });
    const ctx = context(spotify + "?si=tracking");
    assert.equal(f.module.title, "SongLink");
    assert.equal(f.schema.default, false);
    assert.equal(f.menu.visible(ctx), false);
    f.menu.onPress(ctx);
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.urls, []);

    f.toggle(true);
    assert.equal(f.menu.visible(ctx), true);
    assert.deepEqual(f.pages, []);
    f.menu.onPress(ctx);
    const page = f.pages[0];
    assert.match(page.sections[0].text, /ouvre Songlink dans le navigateur/u);
    assert.deepEqual(f.urls, []);
    const [confirm] = buttons(page);
    assert.match(confirm.label, /Songlink · Spotify/u);
    confirm.onPress();
    assert.deepEqual(f.urls, [`https://song.link/s/${spotifyId}`]);
    assert.equal(page.revoked, true);
    confirm.onPress();
    assert.equal(f.urls.length, 1);
});

test("supports exact Spotify, Apple Music, YouTube Music, Tidal and Deezer track formats", () => {
    const f = fixture();
    const examples = [
        [spotify + "?si=tracker#random", "s/" + spotifyId],
        [`(https://play.spotify.com/intl-fr/track/${spotifyId}?utm_campaign=private)`, "s/" + spotifyId],
        [`<${youtube}&si=tracking&t=99>`, "y/" + youtubeId],
        [apple + "&campaign=private", "i/" + appleId],
        [`https://music.apple.com/fr/song/hello/${appleId}?at=secret`, "i/" + appleId],
        ["https://itunes.apple.com/us/album/hello/1051394208?i=" + appleId, "i/" + appleId],
        [tidal + "?u=account", "t/491206012"],
        ["https://tidal.com/browse/track/491206012/", "t/491206012"],
        [deezer + "?share=private", "d/781592622"]
    ];
    for (const [source, path] of examples) {
        const ctx = context("Un morceau " + source);
        assert.equal(f.menu.visible(ctx), true);
        f.menu.onPress(ctx);
        buttons(f.pages.at(-1))[0].onPress();
        assert.equal(f.urls.at(-1), "https://song.link/" + path);
    }
    assert.equal(f.urls.length, examples.length);
});

test("deduplicates equivalent links and offers the first three tracks in message order", () => {
    const f = fixture();
    f.menu.onPress(context([spotify, spotify + "?si=again", youtube, apple, tidal, deezer].join("\n")));
    assert.deepEqual(buttons(f.pages[0]).map(button => button.label), [
        "Ouvrir Songlink · Spotify", "Ouvrir Songlink · YouTube Music", "Ouvrir Songlink · Apple Music"
    ]);
    buttons(f.pages[0])[1].onPress();
    assert.deepEqual(f.urls, [`https://song.link/y/${youtubeId}`]);
});

test("rejects masked or hidden links, unrecognized routes, spoofed hosts and ambiguous IDs", () => {
    const f = fixture();
    for (const source of [
        "[un autre lien](" + spotify + ")", "||" + spotify + "||", "｜｜" + spotify + "｜｜",
        "`" + spotify + "`", "```\n" + spotify + "\n```",
        "\u202e " + spotify, "x".repeat(4_000) + " " + spotify,
        spotify.replace("open.spotify.com", "open.spotify.com.example.org"),
        spotify.replace("open.spotify.com", "open.spotify.com@example.org"),
        spotify.replace("open.spotify.com", "open.spotify.com:443"),
        spotify.replace("open.spotify.com", "www.evil.example/@open.spotify.com"),
        spotify.replace("https", "http"), spotify.replace("/track/", "/playlist/"),
        spotify + "/redirect", "https://spotify.link/abcdefgh", "https://deezer.page.link/q",
        youtube + "&v=different11", youtube + "&%76=untrusted11", "https://music.youtube.com/playlist?list=" + youtubeId,
        apple.replace("?i=" + appleId, ""), apple + "&i=1100000000", apple.replace("?i=", "?%69=")
    ]) {
        const ctx = context(source);
        assert.equal(f.menu.visible(ctx), false, source);
        f.menu.onPress(ctx);
    }
    for (const message of [{ type: 21 }, { flags: 1 << 2 }, { flags: 1 << 6 }, { flags: 1 << 7 }, { flags: 1 << 14 }]) {
        const ctx = context(spotify, message);
        assert.equal(f.menu.visible(ctx), false);
        f.menu.onPress(ctx);
    }
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.urls, []);
});

test("requires context, message and foreground account and channel to agree", () => {
    const f = fixture();
    for (const ctx of [
        { ...context(spotify), currentUserId: otherAccount }, { ...context(spotify), channelId: otherChannel },
        { ...context(spotify), guildId: otherGuild }, { ...context(spotify), messageId: otherMessage },
        { ...context(spotify), message: undefined }, context(spotify, { guild_id: otherGuild })
    ]) {
        assert.equal(f.menu.visible(ctx), false);
        f.menu.onPress(ctx);
    }
    assert.deepEqual(f.pages, []);
    f.place.guildId = null;
    const dm = { ...context(spotify, { guild_id: undefined }), guildId: null };
    assert.equal(f.menu.visible(dm), true);
    f.menu.onPress(dm);
    buttons(f.pages[0])[0].onPress();
    assert.deepEqual(f.urls, [`https://song.link/s/${spotifyId}`]);
});

test("revokes detached pages after selection changes, cancellation, setting changes or unload", () => {
    for (const cancel of [
        (f, page) => page.onClose(),
        f => { f.place.channelId = otherChannel; },
        f => { f.switchTo(otherAccount); f.switchTo(account); },
        f => { f.toggle(false); f.toggle(true); },
        f => f.unload()
    ]) {
        const f = fixture();
        f.menu.onPress(context(spotify));
        const first = f.pages[0];
        cancel(f, first);
        buttons(first)[0].onPress();
        assert.deepEqual(f.urls, []);
    }

    const f = fixture();
    f.menu.onPress(context(spotify));
    f.menu.onPress(context(youtube));
    assert.equal(f.pages[0].revoked, true);
    buttons(f.pages[0])[0].onPress();
    assert.deepEqual(f.urls, []);
    f.unload();
    assert.equal(f.removed, true);
    assert.equal(f.pages[1].revoked, true);
});

test("revokes only when its message is edited or deleted in scope", () => {
    const f = fixture();
    f.menu.onPress(context(spotify));
    f.handlers.messageUpdate({ id, channel_id: otherChannel });
    f.handlers.messageDelete({ id: otherMessage, channel_id: channel });
    assert.equal(f.pages[0].revoked, false);
    f.handlers.messageUpdate({ id, channel_id: channel });
    assert.equal(f.pages[0].revoked, true);

    f.menu.onPress(context(spotify));
    f.handlers.messageDeleteBulk({ ids: [otherMessage, id], channel_id: channel, guild_id: guild });
    assert.equal(f.pages[1].revoked, true);
    for (const page of f.pages) buttons(page)[0].onPress();
    assert.deepEqual(f.urls, []);
});

test("requires the declared safe native surfaces and reports failure for a refused browser handoff", () => {
    for (const omit of ["openUrl", "addMessageAction", "currentPlace", "supportsRevocablePageOnClose"]) {
        const f = fixture({ omit });
        assert.equal(f.module, undefined);
        assert.equal(f.menu, undefined);
        assert.equal(f.schema, undefined);
    }
    const f = fixture();
    f.failOpen();
    f.menu.onPress(context(spotify));
    buttons(f.pages[0])[0].onPress();
    assert.deepEqual(f.urls, []);
    assert.deepEqual(f.toasts, ["Impossible d’ouvrir Songlink."]);
});
