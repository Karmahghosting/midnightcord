/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerShowMessageEmbeds } from "../show-message-embeds.mts";

const actor = "10000000000000001", guild = "10000000000000002", channel = "10000000000000003";
const message = "10000000000000004", other = "10000000000000005";
const issue = "https://github.com/acme/demo/issues/42";
const wiki = "https://fr.wikipedia.org/wiki/Caf%C3%A9_au_lait";
const pageUrl = "https://example.test/article";

function context(content = issue, overrides = {}) {
    return {
        currentUserId: actor, channelId: channel, guildId: guild, messageId: message,
        message: { id: message, guild_id: guild, channel_id: channel, type: 0, content, ...overrides }
    };
}

function fixture({ enabled = true, without } = {}) {
    const place = { currentUserId: actor, channelId: channel, guildId: guild };
    const state = { account: actor, removed: false, accessoryRemoved: false };
    const events = {}, pages = [], updates = [];
    let schema, menu, accessory, switchAccount, unload;
    const host = {
        settings: { define(spec) {
            schema = spec;
            state.showMessageEmbedsEnabled = spec.showMessageEmbedsEnabled.default;
            return state;
        } },
        discord: { foregroundUser: () => state.account },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(spec) { menu = spec; return () => { state.removed = true; }; },
            addMessageAccessory(spec) {
                accessory = spec;
                const remove = () => { state.accessoryRemoved = true; };
                if (without !== "update") remove.update = id => updates.push(id);
                return remove;
            },
            supportsRevocablePageOnClose: true,
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { this.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            }
        },
        gateway: { messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        on(name, fn) { events[name] = fn; },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    if (without) delete host.ui[without];
    const module = registerShowMessageEmbeds(host, { enabled });
    return {
        module, state, place, pages, menu, events, updates, accessory,
        show(ctx = context()) { menu.visible(ctx); menu.onPress(ctx); },
        press(index = 0) { pages.at(-1).sections.flatMap(row => row.buttons ?? [])[index].onPress(); },
        disable() { state.showMessageEmbedsEnabled = false; schema.showMessageEmbedsEnabled.onChange(); },
        switchTo(id) { place.currentUserId = state.account = id; switchAccount(id); },
        unload() { unload(); }
    };
}

test("selected links can be added and removed individually, with no network or other messages", () => {
    const f = fixture();
    const ctx = context("Texte privé <" + issue + "> " + wiki + " " + issue);
    const original = structuredClone(ctx);
    const { message: _, ...native } = ctx;
    assert.equal(f.accessory.shouldHydrate(native), false);
    f.show(ctx);
    assert.doesNotMatch(JSON.stringify(f.pages), /Texte privé|1000000000000000|https:/);
    assert.equal(f.accessory.render(ctx), null);
    f.press(1);
    f.press(0);
    assert.equal(f.accessory.shouldHydrate(native), true);
    assert.equal(f.accessory.shouldHydrate({ ...native, messageId: other }), false);
    assert.equal(f.accessory.render(ctx).text, "Wikipédia (FR) · Café au lait");
    assert.equal(f.accessory.render(context()), null);
    f.show(ctx);
    f.press(0);
    assert.equal(f.accessory.render(ctx).text, "GitHub · acme/demo · Ticket #42\nWikipédia (FR) · Café au lait");
    assert.equal(f.accessory.render({ ...ctx, message: { ...ctx.message, embed_links: [wiki] } }).text, "GitHub · acme/demo · Ticket #42");
    f.show(ctx);
    f.press(1);
    f.show(ctx);
    f.press(0);
    assert.equal(f.accessory.shouldHydrate(native), false);
    assert.equal(f.accessory.render(ctx), null);
    assert.deepEqual(f.updates, [message, message, message, message]);
    assert.deepEqual(ctx, original);
});

test("hidden metadata must match a literal URL and disappears if the native embed returns", () => {
    const f = fixture();
    const embeds = [{ url: pageUrl, title: "Article", description: "Résumé." }];
    assert.equal(f.menu.visible(context(pageUrl, { embeds })), false);
    assert.equal(f.menu.visible(context(pageUrl + "/other", { embeds, flags: 4 })), false);
    f.show(context(pageUrl, { embeds, flags: 4 }));
    f.press();
    assert.equal(f.accessory.render(context(pageUrl, { flags: 4 })).text, "example.test · Article\nRésumé.");
    assert.equal(f.accessory.render(context(pageUrl, { flags: 0 })), null);
    assert.equal(f.accessory.render(context(pageUrl, { flags: 4, deleted: true })), null);
    assert.equal(f.accessory.render(context(pageUrl, { flags: 4, channel_id: other })), null);
});

test("unsupported hosts, private URLs, spoofing, unsafe metadata, hidden posts and stale menus are ignored", () => {
    for (const without of ["addMessageAction", "openRevocablePage", "supportsRevocablePageOnClose", "update", "currentPlace"])
        assert.equal(fixture({ without }).module, undefined);
    assert.equal(fixture({ enabled: false }).menu.visible(context()), false);
    const f = fixture();
    for (const bad of [issue + "?token=private", issue + "#anchor", "https://evil@github.com/acme/demo",
        "https://github.com.fake.test/acme/demo", "[link](" + issue + ")", "||" + issue + "||", "`" + issue + "`",
        wiki + "%0a", wiki + "%xx", pageUrl, issue + " ".repeat(4001)]) assert.equal(f.menu.visible(context(bad)), false);
    for (const flags of [1 << 6, 1 << 14, 1 << 15, -1, "0"]) assert.equal(f.menu.visible(context(issue, { flags })), false);
    for (const title of ["\u202eSpoof", "||texte||", "@everyone", "https://example.test", "x".repeat(121)])
        assert.equal(f.menu.visible(context(pageUrl, { embeds: [{ url: pageUrl, title }], flags: 4 })), false);
    f.menu.visible(context());
    f.menu.onPress(context(wiki));
    f.state.account = other;
    f.show();
    assert.deepEqual(f.pages, []);
});

test("edit, deletion, account change, toggle and unload purge previews and stale controls", () => {
    for (const change of [
        f => f.events.update({ id: message, channel_id: channel }),
        f => f.events.delete({ id: message, channel_id: channel }),
        f => f.events.bulk({ ids: [message], channel_id: channel }),
        f => f.disable(), f => { f.switchTo(other); f.switchTo(actor); }, f => f.unload()
    ]) {
        const f = fixture();
        f.show();
        f.press();
        f.show();
        change(f);
        f.press();
        assert.equal(f.pages.at(-1).closed, true);
        assert.equal(f.accessory.shouldHydrate(context()), false);
        assert.equal(f.accessory.render(context()), null);
    }
    const f = fixture();
    f.show();
    f.place.channelId = other;
    f.press();
    f.place.channelId = channel;
    assert.equal(f.accessory.shouldHydrate(context()), false);
    f.unload();
    assert.equal(f.state.removed && f.state.accessoryRemoved, true);
});
