/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerTidalEmbeds } from "../tidal-embeds.mts";

const actor = "10000000000000001", guild = "10000000000000002", channel = "10000000000000003";
const message = "10000000000000004", other = "10000000000000005";
const track = "https://tidal.com/browse/track/12345?u=private_parameter";
const album = "https://listen.tidal.com/album/6789";

function context(content = track, overrides = {}) {
    return {
        currentUserId: actor, channelId: channel, guildId: guild, messageId: message,
        message: { id: message, guild_id: guild, channel_id: channel, type: 0, content, ...overrides }
    };
}

function fixture({ enabled = true, without } = {}) {
    const place = { currentUserId: actor, channelId: channel, guildId: guild };
    const state = { account: actor, removed: false, accessoryRemoved: false };
    const urls = [], events = {}, pages = [];
    let schema, menu, accessory, switchAccount, unload;
    const host = {
        settings: { define(spec) {
            schema = spec;
            state.tidalEmbedsEnabled = spec.tidalEmbedsEnabled.default;
            return state;
        } },
        discord: { foregroundUser: () => state.account },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(spec) { menu = spec; return () => { state.removed = true; }; },
            addMessageAccessory(spec) { accessory = spec; return () => { state.accessoryRemoved = true; }; },
            supportsRevocablePageOnClose: true,
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { this.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            openUrl(url) { urls.push(url); }
        },
        gateway: { messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        on(name, fn) { events[name] = fn; },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    if (without) delete host.ui[without];
    const module = registerTidalEmbeds(host, { enabled });
    return {
        module, state, place, urls, pages, menu, events,
        render: ctx => accessory.render(ctx),
        show(ctx = context()) { menu.visible(ctx); menu.onPress(ctx); },
        press(index = 0) { pages.at(-1).sections.flatMap(row => row.buttons ?? [])[index].onPress(); },
        disable() { state.tidalEmbedsEnabled = false; schema.tidalEmbedsEnabled.onChange(); },
        switchTo(id) { place.currentUserId = state.account = id; switchAccount(id); },
        unload() { unload(); }
    };
}

test("TidalEmbeds renders locally and transmits only a chosen public ID on explicit player press", () => {
    const f = fixture();
    const ctx = context("Texte privé " + [track, album, "https://www.tidal.com/track/12345"].join(" "), {
        embeds: [{ url: album, title: "L’album" }, { url: "https://tidal.com/track/12345", title: "La chanson" }]
    });
    assert.equal(f.render(ctx).text, "♫ TIDAL · Titre · La chanson · +1");
    f.show(ctx);
    assert.deepEqual(f.urls, []);
    assert.doesNotMatch(JSON.stringify(f.pages), /private_parameter|Texte privé|1000000000000000/);
    f.press(1);
    f.press(0);
    assert.deepEqual(f.urls, ["https://embed.tidal.com/albums/6789?disableAnalytics=true"]);
    f.show(ctx);
    f.press(0);
    assert.equal(f.urls[1], "https://embed.tidal.com/tracks/12345?disableAnalytics=true");
    assert.ok(f.pages.every(page => page.closed));
});

test("album track links target the track and neither hidden text nor hostile URLs can supply a destination", () => {
    const f = fixture();
    f.show(context("https://tidal.com/browse/album/234/track/9876?u=private_parameter"));
    f.press();
    assert.deepEqual(f.urls, ["https://embed.tidal.com/tracks/9876?disableAnalytics=true"]);
    for (const bad of [
        "https://tidal.com.fake.org/track/1", "https://tidal.com@fake.org/album/1", "https://tidal.com/track/0",
        "https://tidal.com/track/12345/extra", "https://tidal.com/album/a", "https://tidal.com/track/12%0a",
        "[écouter](" + track + ")", "||" + track + "||", "`" + track + "`", "<" + track + ">", "x".repeat(4001)
    ]) assert.equal(f.menu.visible(context(bad, { embeds: [{ url: track }] })), false);
    for (const flags of [1 << 2, 1 << 6, 1 << 14, 1 << 15, -1, "0"])
        assert.equal(f.render(context(track, { flags })), null);
    assert.equal(f.render(context(track, { redacted: true })), null);
    assert.equal(f.render(context(track, { guild_id: other })), null);
});

test("missing capabilities, disabled state, wrong owner and stale menu input prevent opening", () => {
    for (const without of ["addMessageAction", "openRevocablePage", "supportsRevocablePageOnClose", "openUrl", "currentPlace"])
        assert.equal(fixture({ without }).module, undefined);
    assert.equal(fixture({ enabled: false }).menu.visible(context()), false);
    const f = fixture();
    f.menu.onPress(context());
    f.menu.visible(context());
    f.menu.onPress(context(album));
    f.state.account = other;
    f.show();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.urls, []);
});

test("message changes and lifecycle events invalidate visible player buttons", () => {
    for (const change of [
        f => f.events.update({ id: message, channel_id: channel }),
        f => f.events.delete({ id: message, channel_id: channel }),
        f => f.events.bulk({ ids: [message], channel_id: channel }),
        f => f.disable(), f => f.pages[0].revoke(), f => { f.place.channelId = other; },
        f => { f.switchTo(other); f.switchTo(actor); }, f => f.unload()
    ]) {
        const f = fixture();
        f.show();
        change(f);
        f.press();
        assert.deepEqual(f.urls, []);
        assert.equal(f.pages[0].closed, true);
    }
    const f = fixture();
    f.unload();
    assert.equal(f.state.removed && f.state.accessoryRemoved, true);
});
