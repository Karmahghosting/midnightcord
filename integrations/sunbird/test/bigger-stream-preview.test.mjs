/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerBiggerStreamPreview } from "../bigger-stream-preview.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const guild = "323456789012345678";
const channel = "423456789012345678";
const otherChannel = "523456789012345678";
const owner = "623456789012345678";
const otherOwner = "723456789012345678";
const otherGuild = "823456789012345678";
const hash = "b1C21D21aa110032";
const key = `guild:${guild}:${channel}:${owner}`;
const initialPlace = { currentUserId: account, channelId: channel, guildId: guild };
const roomContext = { ...initialPlace, target: "channel", id: channel };
const context = { target: "user", id: owner, userId: owner, currentUserId: account };
const voice = (id, room = channel, server = guild, selfStream = true) => ({
    user_id: id, channel_id: room, ...(server === null ? {} : { guild_id: server }), self_stream: selfStream
});
const urlFor = (stream = key, suffix = hash + ".png") => `https://cdn.discordapp.com/streams/${stream}/${suffix}`;
const reply = (url = urlFor(), status = 200) => ({ status, ok: status === 200, text: () => JSON.stringify({ url }) });
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(defaults, place = { ...initialPlace }) {
    let menu, roomMenu, settingsSpec, switchAccount, unload, read = () => reply();
    let removed = 0, time = 10;
    const calls = [], notices = [], pages = [], events = {};
    const settings = {};
    const host = {
        settings: { define(spec) {
            settingsSpec = spec;
            settings.biggerStreamPreviewEnabled = spec.biggerStreamPreviewEnabled.default;
            return settings;
        } },
        discord: { async getForForeground(...args) { calls.push(args); return read(); } },
        gateway: { ready: "ready", voiceStateUpdate: "voice", voiceStateUpdateBatch: "batch" },
        ui: {
            currentPlace: () => ({ ...place }),
            supportsPageImages: true,
            supportsRevocablePageOnClose: true,
            addMenuAction(spec) {
                if (spec.target === "channel") roomMenu = spec;
                else menu = spec;
                return () => { removed++; };
            },
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; } };
            },
            toast: text => notices.push(text)
        },
        on(event, handler) { events[event] = handler; },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerBiggerStreamPreview(host, defaults, () => time);
    return {
        host, module, menu, roomMenu, calls, notices, pages, place, events,
        get removed() { return removed; },
        enable(value) {
            settings.biggerStreamPreviewEnabled = value;
            settingsSpec.biggerStreamPreviewEnabled.onChange();
        },
        handle(handler) { read = handler; },
        switched(id) { place.currentUserId = id; switchAccount(id); },
        setTime(value) { time = value; },
        observeRoom() { events.voice(voice(account)); events.voice(voice(owner)); },
        press() { menu.visible(context); menu.onPress(context); },
        unload() { unload(); }
    };
}

test("the opt-in native user action uses the exact verified account and joined visible room", async () => {
    const f = fixture();
    assert.equal(f.module.title, "BiggerStreamPreview");
    assert.equal(f.menu.target, "user");
    f.observeRoom();
    f.menu.onPress(context);
    assert.deepEqual(f.calls, []);
    f.enable(true);
    f.events.voice(voice(owner));
    f.events.voice(voice(account, otherChannel));
    f.events.voice(voice(owner, channel, otherGuild));
    assert.equal(f.menu.visible(context), false);
    f.events.voice(voice(account));
    f.events.voice(voice(owner, otherChannel));
    f.events.voice(voice(owner, channel, otherGuild));
    assert.equal(f.menu.visible(context), false);
    f.events.voice(voice(owner));
    assert.equal(f.menu.visible(context), true);
    assert.equal(f.menu.visible({ ...context, id: account, userId: account }), false);
    assert.equal(f.menu.visible({ ...context, target: "channel" }), false);
    assert.equal(f.menu.visible({ ...context, userId: otherOwner }), false);
    assert.equal(f.menu.visible({ ...context, currentUserId: otherAccount }), false);
    assert.deepEqual(f.calls, []);
    const url = `https://media.discordapp.net/streams/${key.replaceAll(":", "%3A")}/${hash}.webp`;
    f.handle(() => reply(url));
    f.press();
    f.press();
    await flush();
    assert.deepEqual(f.calls, [[account, `/streams/${key}/preview`]]);
    assert.deepEqual(f.pages[0].sections, [{ type: "image", url, width: 1280, height: 720 }]);
});

test("the channel menu shows the sole stream only in the joined foreground channel", async () => {
    const f = fixture({ enabled: true });
    assert.equal(f.roomMenu.visible(roomContext), false);
    f.observeRoom();
    for (const mismatch of [{ currentUserId: otherAccount }, { guildId: otherGuild }, { channelId: otherChannel }, { id: otherChannel }]) {
        assert.equal(f.roomMenu.visible({ ...roomContext, ...mismatch }), false);
    }
    assert.equal(f.roomMenu.visible(roomContext), true);
    f.events.voice(voice(otherOwner));
    f.roomMenu.onPress(roomContext);
    assert.deepEqual(f.calls, []);
    f.events.voice(voice(otherOwner, null));
    assert.equal(f.roomMenu.visible(roomContext), true);
    f.roomMenu.onPress(roomContext);
    await flush();
    assert.deepEqual(f.calls, [[account, `/streams/${key}/preview`]]);
    assert.equal(f.pages.length, 1);
});

test("the room selector loads only the chosen stream and drops stale or cancelled selections", async () => {
    for (const scenario of ["selected", "cancelled", "stop", "account", "unload"]) {
        const f = fixture({ enabled: true });
        f.observeRoom();
        f.events.voice({ ...voice(otherOwner), member: { user: { id: otherOwner, username: "test_user" } } });
        assert.equal(f.roomMenu.visible(roomContext), false);
        const barrier = Promise.withResolvers();
        const otherKey = `guild:${guild}:${channel}:${otherOwner}`;
        let offered;
        f.host.ui.choose = ({ options }) => { offered = options; return barrier.promise; };
        f.handle(() => reply(urlFor(otherKey)));
        assert.equal(f.roomMenu.visible(roomContext), true);
        f.roomMenu.onPress(roomContext);
        assert.deepEqual(offered, ["Utilisateur " + owner, "@test_user"]);
        assert.deepEqual(f.calls, []);
        if (scenario === "stop") {
            f.events.voice(voice(otherOwner, channel, guild, false));
            f.events.voice(voice(otherOwner));
        }
        if (scenario === "account") f.switched(otherAccount);
        if (scenario === "unload") f.unload();
        barrier.resolve(scenario === "cancelled" ? -1 : 1);
        await flush();
        assert.deepEqual(f.calls, scenario === "selected" ? [[account, `/streams/${otherKey}/preview`]] : []);
        assert.equal(f.pages.length, f.calls.length);
    }
});

test("uses a call key only for a matching direct call and treats a bounded batch as one witnessed room", async () => {
    const f = fixture({ enabled: true }, { currentUserId: account, channelId: channel, guildId: null });
    const dmKey = `call:${channel}:${owner}`;
    f.events.batch({ voice_states: Array(129).fill(voice(account, channel, null)) });
    f.events.voice(voice(owner, channel, null));
    assert.equal(f.menu.visible(context), false);
    f.events.batch([voice(owner, channel, null), voice(account, channel, null)]);
    f.handle(() => reply(urlFor(dmKey, hash)));
    f.press();
    await flush();
    assert.deepEqual(f.calls, [[account, `/streams/${dmKey}/preview`]]);
    assert.equal(f.pages[0].sections[0].url, urlFor(dmKey, hash));
    f.events.voice(voice(account, null, null));
    assert.equal(f.pages[0].revoked, true);
    assert.equal(f.menu.visible(context), false);
});

test("only opens first-party image paths matching the exact room and owner", async () => {
    const f = fixture({ enabled: true });
    f.observeRoom();
    for (const url of [
        urlFor().replace("cdn.discordapp.com", "cdn.discordapp.com.example.test"),
        urlFor().replace("cdn.discordapp.com", "person@cdn.discordapp.com"),
        urlFor().replace("https:", "http:"),
        urlFor().replace("https:", "HTTPS:"),
        urlFor(`guild:${guild}:${otherChannel}:${owner}`),
        urlFor(`guild:${guild}:${channel}:${otherOwner}`),
        urlFor(key + "%2fbranch"),
        urlFor(key, hash + ".svg"),
        urlFor() + "?token=hidden",
        urlFor() + "#fragment",
        urlFor() + "\n",
        `https://media.discordapp.net/stream-previews/${owner}.jpg`
    ]) {
        f.handle(() => reply(url));
        f.press();
        await flush();
    }
    assert.equal(f.pages.length, 0);
    assert.equal(f.notices.length, f.calls.length);
    for (const status of [403, 404, 429]) {
        f.handle(() => ({ status, ok: false, text() { assert.fail("unsuccessful body inspected"); } }));
        f.press();
        await flush();
    }
    f.handle(() => ({ status: 200, ok: true, text: () => "x".repeat(4_097) }));
    f.press();
    await flush();
    assert.equal(f.pages.length, 0);
});

test("invalidates pending reads across changes to the watched room, account, owner or plugin", async t => {
    for (const change of ["navigation", "leave/rejoin", "stop/restart", "switch", "ready", "expiry", "disable", "unload"]) {
        await t.test(change, async () => {
            const f = fixture({ enabled: true });
            f.observeRoom();
            const barrier = Promise.withResolvers();
            f.handle(() => barrier.promise);
            f.press();
            assert.equal(f.calls.length, 1);
            switch (change) {
                case "navigation": f.place.channelId = otherChannel; break;
                case "leave/rejoin": f.events.voice(voice(account, null)); f.observeRoom(); break;
                case "stop/restart": f.events.voice(voice(owner, channel, guild, false)); f.events.voice(voice(owner)); break;
                case "switch": f.switched(otherAccount); f.switched(account); f.observeRoom(); break;
                case "ready": f.events.ready({ user: { id: account } }); f.observeRoom(); break;
                case "expiry": f.setTime(30 * 60_000 + 11); break;
                case "disable": f.enable(false); break;
                case "unload": f.unload(); break;
            }
            barrier.resolve({ status: 200, ok: true, text() { assert.fail("stale response body read"); } });
            await flush();
            assert.deepEqual(f.pages, []);
            assert.deepEqual(f.notices, []);
        });
    }
});

test("only the current page can be dismissed and a stream stop revokes its preview", async () => {
    const f = fixture({ enabled: true });
    f.observeRoom();
    f.press();
    await flush();
    f.press();
    await flush();
    assert.equal(f.pages[0].revoked, true);
    f.pages[0].onClose();
    f.events.voice(voice(owner, channel, guild, false));
    assert.equal(f.pages[1].revoked, true);
    assert.equal(f.menu.visible(context), false);
    f.unload();
    f.unload();
    assert.equal(f.removed, 2);
});

test("a stale action cannot open a newly observed stream after a stop or account change", async () => {
    const f = fixture({ enabled: true });
    f.observeRoom();
    assert.equal(f.menu.visible(context), true);
    f.events.voice(voice(owner, channel, guild, false));
    f.events.voice(voice(owner));
    f.menu.onPress(context);
    assert.deepEqual(f.calls, []);
    assert.equal(f.menu.visible(context), true);
    f.switched(otherAccount);
    f.switched(account);
    f.observeRoom();
    f.menu.onPress(context);
    assert.deepEqual(f.calls, []);
    f.press();
    await flush();
    assert.equal(f.pages.length, 1);
});

test("requires the declared account reader, voice event and native revocable image surface", () => {
    const f = fixture();
    const settings = { define() { assert.fail("settings for unavailable native capability"); } };
    assert.equal(registerBiggerStreamPreview({ ...f.host, settings, discord: { get() {} } }), undefined);
    assert.equal(registerBiggerStreamPreview({ ...f.host, settings, gateway: {} }), undefined);
    assert.equal(registerBiggerStreamPreview({ ...f.host, settings, ui: { ...f.host.ui, supportsPageImages: false } }), undefined);
});
