/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerYoutubePlayer } from "../youtube-player.mts";

const actor = "10000000000000001", guild = "10000000000000002", channel = "10000000000000003";
const message = "10000000000000004", other = "10000000000000005";
const id = "Ab_-0123456", second = "___xyz12345";
const home = "https://www.youtube.com/";
const watch = home + "watch?v=" + id;
const short = "https://youtu.be/" + id;

function context(content = short, overrides = {}) {
    return {
        currentUserId: actor, channelId: channel, guildId: guild, messageId: message,
        message: { id: message, guild_id: guild, channel_id: channel, type: 0, content, ...overrides }
    };
}

function fixture({ enabled = true, without, player } = {}) {
    const place = { currentUserId: actor, channelId: channel, guildId: guild };
    const state = { account: actor, button: undefined, menuRemoved: false };
    const urls = [], events = {}, pages = [], notices = [];
    let schema, menu, switchAccount, unload;
    const host = {
        settings: { define(spec) {
            schema = spec;
            state.youtubePlayerEnabled = spec.youtubePlayerEnabled.default;
            return state;
        } },
        discord: { foregroundUser: () => state.account },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(spec) { menu = spec; return () => { state.menuRemoved = true; }; },
            addServerListButton(spec) {
                assert.equal(state.button, undefined);
                state.button = spec;
                return () => { state.button = undefined; };
            },
            supportsRevocablePageOnClose: true,
            supportsRevocablePageInput: true,
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { this.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            toast(text) { notices.push(text); },
            openOfficialPlayer: player,
            openUrl(url) { urls.push(url); }
        },
        gateway: { messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        on(name, fn) { events[name] = fn; },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    if (without) delete host.ui[without];
    const module = registerYoutubePlayer(host, { enabled });
    module?.refresh();
    return {
        module, state, place, urls, pages, menu, events, notices,
        show(ctx = context()) { menu.visible(ctx); menu.onPress(ctx); },
        press(index = 0) { pages.at(-1).sections.flatMap(row => row.buttons ?? [])[index].onPress(); },
        submit(value) { pages.at(-1).sections.find(row => row.type === "input").onSubmit(value); },
        toggle(value) { state.youtubePlayerEnabled = value; schema.youtubePlayerEnabled.onChange(); },
        switchTo(value) { place.currentUserId = state.account = value; switchAccount(value); },
        unload() { unload(); }
    };
}

test("the private SDK player gets only the confirmed video ID and timestamp, without a browser URL", () => {
    const calls = [];
    const f = fixture({ without: "openUrl", player: async (...args) => { calls.push(args); return true; } });
    f.state.button.onPress();
    assert.equal(f.pages[0].sections.some(row => row.type === "buttons"), false);
    f.submit(short + "?t=1m12s&si=ignored");
    assert.deepEqual(calls, []);
    f.press();
    f.press();
    assert.deepEqual(calls, [[actor, "youtube", id, 72]]);
    f.show(context(short + "?start=82"));
    f.press(1);
    assert.deepEqual(calls[1], [actor, "youtube", id, 0]);
    assert.deepEqual(f.urls, []);
});

test("refusal, missing player processes and stale accounts cannot open a browser instead", async () => {
    for (const failed of [false, true]) {
        let calls = 0;
        const f = fixture({ player: async () => { calls++; if (failed) throw new Error(); return false; } });
        f.show();
        f.press();
        await Promise.resolve();
        assert.equal(f.notices.length, 1);
        f.show();
        f.switchTo(other);
        f.press();
        assert.equal(calls, 1);
        assert.deepEqual(f.urls, []);
    }
});

test("opt-in server button opens a native preview, browser opens on one explicit click only", () => {
    const f = fixture({ enabled: false });
    assert.equal(f.state.button, undefined);
    assert.equal(f.menu.visible(context()), false);
    f.toggle(true);
    f.module.refresh();
    f.state.button.onPress();
    f.submit(id);
    assert.equal(f.pages[0].closed, true);
    assert.deepEqual(f.urls, []);
    f.press();
    f.press();
    f.state.button.onPress();
    f.press();
    assert.deepEqual(f.urls, [watch, home]);
    f.toggle(false);
    assert.equal(f.state.button, undefined);
    f.toggle(true);
    f.unload();
    assert.equal(f.state.button, undefined);
    assert.equal(f.state.menuRemoved, true);
});

test("watch, shorts, embed and live links preserve only the chosen video and explicit timestamp", () => {
    for (const [url, seconds] of [
        [short + "?si=secret&t=1h02m03s", 3723], [watch + "&list=secret&t=42", 42],
        [home + "shorts/" + id + "#t=1m5s", 65], [home + "embed/" + id + "?start=16", 16],
        ["https://m.youtube.com/live/" + id, 0]
    ]) {
        const f = fixture();
        f.state.button.onPress();
        f.submit(url);
        assert.doesNotMatch(JSON.stringify(f.pages), /secret|1000000000000000/);
        assert.deepEqual(f.urls, []);
        f.press();
        assert.deepEqual(f.urls, [watch + (seconds ? "&t=" + seconds + "s" : "")]);
    }
    const f = fixture();
    f.show(context("Texte privé " + [short + "?t=90", watch + "&t=1m30s", home + "shorts/" + second].join(" ")));
    assert.doesNotMatch(JSON.stringify(f.pages), /Texte privé|1000000000000000/);
    assert.equal(f.pages[0].sections.filter(s => s.type === "buttons").length, 2);
    f.press(2);
    f.show(context(short + "?t=1m"));
    f.press(1);
    assert.deepEqual(f.urls, [home + "watch?v=" + second, watch]);
});

test("ambiguous or unsafe links and hidden messages cannot supply a player destination", () => {
    const f = fixture();
    f.state.button.onPress();
    const bad = [
        watch + "&v=" + second, watch + "&t=3#t=4", short + "?v=" + second, watch + "&t=-2",
        short + "#t=8m99s", watch + "&start=700000", short + "/more", short + "?t=5&start=3",
        "https://youtube.com@evil.test/watch?v=" + id, "https://youtu.be.evil.test/" + id, watch + "%0a", id + "\n",
        "http://youtu.be/" + id, "https://music.youtube.com/watch?v=" + id, "x".repeat(513)
    ];
    for (const value of bad) {
        f.submit(value);
        assert.equal(f.menu.visible(context(value)), false);
    }
    assert.equal(f.notices.length, bad.length);
    assert.deepEqual(f.urls, []);
    for (const content of [id, "`" + short + "`", "||" + short + "||", "<" + watch + ">", "[clip](" + watch + ")"])
        assert.equal(f.menu.visible(context(content, { embeds: [{ url: watch }] })), false);
    for (const overrides of [{ flags: 4 }, { flags: 64 }, { flags: -1 }, { channel_id: other }, { hidden: true }, { deleted: true }])
        assert.equal(f.menu.visible(context(watch, overrides)), false);
});

test("capability checks, stale selection and wrong foreground prevent showing message controls", () => {
    for (const without of ["addServerListButton", "openRevocablePage", "supportsRevocablePageInput",
        "supportsRevocablePageOnClose", "openUrl", "currentPlace"])
        assert.equal(fixture({ without }).module, undefined);
    const f = fixture();
    f.menu.onPress(context());
    f.menu.visible(context());
    f.menu.onPress(context(watch + "&t=90"));
    f.state.account = other;
    f.show();
    f.state.button.onPress();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.urls, []);
});

test("message changes or session changes cancel open player controls", () => {
    for (const change of [
        f => f.events.update({ id: message, channel_id: channel }),
        f => f.events.delete({ id: message, channel_id: channel }),
        f => f.events.bulk({ ids: [message], channel_id: channel }),
        f => f.toggle(false), f => f.pages[0].revoke(), f => { f.place.channelId = other; },
        f => { f.switchTo(other); f.switchTo(actor); }, f => f.unload()
    ]) {
        const f = fixture();
        f.show();
        change(f);
        f.press();
        assert.deepEqual(f.urls, []);
        assert.equal(f.pages[0].closed, true);
    }
});
