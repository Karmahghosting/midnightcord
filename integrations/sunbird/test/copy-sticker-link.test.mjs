/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerMessageInspection } from "../message-inspection.mts";

const owner = "123456789012345678";
const secondOwner = "223456789012345678";
const channel = "323456789012345678";
const guild = "423456789012345678";
const message = "523456789012345678";
const sticker = "623456789012345678";
const secondSticker = "723456789012345678";

function row(format = 1, id = sticker) {
    return { id, format_type: format, name: "Essai", url: "https://example.test/untrusted" };
}

function selection(fields = {}, context = {}) {
    return {
        currentUserId: owner, channelId: channel, messageId: message,
        message: { id: message, channel_id: channel, guild_id: guild, type: 0, flags: 0, sticker_items: [row()], ...fields },
        ...context
    };
}

function fixture({ choose = () => -1, canOpen = true } = {}) {
    let active = { currentUserId: owner, channelId: channel, guildId: guild };
    let schema, removed = 0, enabled = false;
    const actions = new Map();
    const accountListeners = [], cleanup = [];
    const copies = [], notices = [], opened = [], choices = [];
    const host = {
        settings: {
            define(value) {
                schema = value;
                return { get copyStickerLinksEnabled() { return enabled; } };
            }
        },
        ui: {
            currentPlace: () => active,
            addMessageAction(value) {
                actions.set(value.label, value);
                return () => { removed++; };
            },
            async choose(options) { choices.push(options); return choose(); },
            copy: value => copies.push(value),
            ...(canOpen && { openUrl: value => opened.push(value) }),
            toast: value => notices.push(value)
        },
        onAccountSwitch(fn) { accountListeners.push(fn); },
        onUnload(fn) { cleanup.push(fn); },
        fetch() { assert.fail("Copying a sticker must not request the network"); },
        messages: { onStickerPick() { assert.fail("Copying a sticker must leave the native send action alone"); } }
    };
    return {
        host, copies, notices, opened, choices,
        get schema() { return schema; },
        get action() { return actions.get("Copier le lien du sticker"); },
        get open() { return actions.get("Ouvrir le lien du sticker"); },
        get multi() { return actions.get("Liens des stickers"); },
        get removed() { return removed; },
        register(options = host) { return registerMessageInspection(options); },
        setPlace(value) { active = value; },
        toggle(value) { enabled = value; schema.copyStickerLinksEnabled.onChange(); },
        switchTo(id) { active = { ...active, currentUserId: id }; accountListeners.forEach(listener => listener(id)); },
        unload() { cleanup.forEach(listener => listener()); }
    };
}

test("direct sticker copy is an opt-in native menu action with no picker interception", () => {
    const f = fixture();
    f.register({ ...f.host, ui: { ...f.host.ui, currentPlace: undefined } });
    assert.equal(f.action, undefined);
    f.register({ ...f.host, onAccountSwitch: undefined });
    assert.equal(f.action, undefined);
    assert.equal(f.register()[0].enabledSetting, "copyStickerLinksEnabled");
    assert.equal(f.schema.copyStickerLinksEnabled.default, false);
    assert.equal(f.action.label, "Copier le lien du sticker");
    const ctx = selection();
    assert.equal(f.action.visible(ctx), false);
    f.action.onPress(ctx);
    assert.deepEqual(f.copies, []);
    f.toggle(true);
    assert.equal(f.action.visible(ctx), true);
    f.action.onPress(selection());
    f.action.onPress(selection());
    assert.deepEqual(f.copies, [`https://cdn.discordapp.com/stickers/${sticker}.png`]);
    assert.deepEqual(f.notices, ["Lien du sticker copié."]);
});

test("the verified sticker format determines the canonical PNG, APNG, Lottie or GIF URL", () => {
    const f = fixture();
    f.register();
    f.toggle(true);
    for (const [format, origin, extension] of [
        [1, "cdn.discordapp.com", "png"],
        [2, "cdn.discordapp.com", "png"],
        [3, "cdn.discordapp.com", "json"],
        [4, "media.discordapp.net", "gif"]
    ]) {
        const ctx = selection({ sticker_items: [row(format)], stickers: [row(format)] });
        assert.equal(f.action.visible(ctx), true);
        f.action.onPress(ctx);
        assert.equal(f.copies.at(-1), `https://${origin}/stickers/${sticker}.${extension}`);
    }

    f.setPlace({ currentUserId: owner, channelId: channel });
    const dm = selection({ guild_id: undefined, sticker_items: undefined, stickers: [row(3)] });
    assert.equal(f.action.visible(dm), true);
    f.action.onPress(dm);
    assert.equal(f.copies.at(-1), `https://cdn.discordapp.com/stickers/${sticker}.json`);
});

test("copy is absent from ambiguous, malformed, hidden or foreign message contexts", () => {
    const f = fixture();
    f.register();
    f.toggle(true);
    for (const ctx of [
        selection({ sticker_items: [] }),
        selection({ sticker_items: [row(), row(1, secondSticker)] }),
        selection({ sticker_items: [row(), null] }),
        selection({ stickers: [row(1, secondSticker)] }),
        selection({ stickers: [row(2)] }),
        selection({ sticker_items: [], stickers: [row()] }),
        selection({ sticker_items: [row(5)] }),
        selection({ sticker_items: [row("4")] }),
        selection({ sticker_items: [row(4, sticker + "/escape")] }),
        selection({ sticker_items: [row(4, sticker + "\n")] }),
        selection({ flags: 1 << 6 }),
        selection({ flags: 1 << 14 }),
        selection({ flags: 1 << 15 }),
        selection({ deleted: true }),
        selection({ redacted: true }),
        selection({ deleted_at: "2026-12-13T04:00:00Z" }),
        selection({ guild_id: secondSticker }),
        selection({ channel_id: secondSticker }),
        selection({}, { messageId: secondSticker }),
        selection({}, { currentUserId: secondOwner }),
        selection({}, { channelId: undefined })
    ]) {
        assert.equal(f.action.visible(ctx), false);
        f.action.onPress(ctx);
    }
    assert.deepEqual(f.copies, []);
});

test("the action rechecks the exact displayed sticker and revokes older selections", () => {
    const f = fixture();
    f.register();
    f.toggle(true);
    const ctx = selection();
    assert.equal(f.action.visible(ctx), true);
    f.action.onPress(selection({ sticker_items: [row(1, secondSticker)] }));
    assert.equal(f.action.visible(ctx), true);
    f.action.onPress(selection({ sticker_items: [row(2)] }));
    assert.equal(f.action.visible(ctx), true);
    f.setPlace({ currentUserId: owner, channelId: secondSticker, guildId: guild });
    f.action.onPress(ctx);
    f.setPlace({ currentUserId: owner, channelId: channel, guildId: guild });
    assert.equal(f.action.visible(ctx), true);
    f.switchTo(secondOwner);
    f.switchTo(owner);
    f.action.onPress(ctx);
    assert.equal(f.action.visible(ctx), true);
    f.toggle(false);
    f.toggle(true);
    f.action.onPress(ctx);
    assert.equal(f.action.visible(ctx), true);
    f.unload();
    assert.equal(f.removed, 3);
    f.action.onPress(ctx);
    assert.equal(f.action.visible(ctx), false);
    assert.deepEqual(f.copies, []);
});

test("opens only the canonical CDN URL after pressing the single-sticker open action", () => {
    const f = fixture();
    f.register();
    f.toggle(true);
    const ctx = selection({ sticker_items: [row(4)] });
    f.open.onPress(ctx);
    assert.deepEqual(f.opened, []);
    assert.equal(f.open.visible(ctx), true);
    assert.equal(f.multi.visible(ctx), false);
    f.open.onPress(ctx);
    f.open.onPress(ctx);
    assert.deepEqual(f.opened, ["https://media.discordapp.net/stickers/" + sticker + ".gif"]);
    assert.deepEqual(f.copies, []);
});

test("a native submenu chooses a distinct sticker for clipboard or browser", async () => {
    let choice = 1;
    const f = fixture({ choose: () => choice });
    f.register();
    f.toggle(true);
    const first = { ...row(1), name: " Essai\u202e " };
    const second = { ...row(4, secondSticker), name: "password=Fixture-u7D3a9S6-v0Qf2" };
    const ctx = selection({ sticker_items: [first, second], stickers: [second, first] });
    assert.equal(f.action.visible(ctx), false);
    assert.equal(f.open.visible(ctx), false);
    assert.equal(f.multi.visible(ctx), true);
    assert.deepEqual(f.multi.children.map(child => child.label), ["Copier le lien", "Ouvrir le lien"]);
    f.multi.children[0].onPress(ctx);
    await setImmediate();
    assert.deepEqual(f.choices[0].options, ["Essai · " + sticker, "Sticker · " + secondSticker]);
    assert.deepEqual(f.copies, ["https://media.discordapp.net/stickers/" + secondSticker + ".gif"]);
    assert.deepEqual(f.opened, []);

    choice = 0;
    assert.equal(f.multi.visible(ctx), true);
    f.multi.children[1].onPress(ctx);
    await setImmediate();
    assert.deepEqual(f.opened, ["https://cdn.discordapp.com/stickers/" + sticker + ".png"]);

    const copyOnly = fixture({ canOpen: false, choose: () => -1 });
    copyOnly.register();
    copyOnly.toggle(true);
    assert.equal(copyOnly.open, undefined);
    assert.deepEqual(copyOnly.multi.children.map(child => child.label), ["Copier le lien"]);
    assert.equal(copyOnly.multi.visible(ctx), true);
    copyOnly.multi.children[0].onPress(ctx);
    await setImmediate();
    assert.deepEqual(copyOnly.copies, []);
});

test("a conflicting or oversized sticker list cannot produce partial native actions", () => {
    const f = fixture();
    f.register();
    f.toggle(true);
    for (const fields of [
        { sticker_items: [row(), row()] },
        { sticker_items: [row(), row(1, secondSticker)], stickers: [row()] },
        { sticker_items: [row(), row(1, secondSticker)], stickers: [row(), row(4, secondSticker)] },
        { sticker_items: [row(), null] },
        { sticker_items: Array.from({ length: 9 }, (_, i) => row(1, String(BigInt(sticker) + BigInt(i)))) },
        { sticker_items: [row(), row(1, secondSticker)], redacted: true }
    ]) {
        const ctx = selection(fields);
        assert.equal(f.action.visible(ctx), false);
        assert.equal(f.open.visible(ctx), false);
        assert.equal(f.multi.visible(ctx), false);
        f.multi.children[0].onPress(ctx);
    }
    assert.deepEqual(f.choices, []);
});

test("a pending native selector cannot act after a change of place, selection, account, setting or plugin lifetime", async () => {
    for (const invalidate of [
        f => f.setPlace({ currentUserId: owner, channelId: secondSticker, guildId: guild }),
        f => f.setPlace({ currentUserId: owner, channelId: channel, guildId: null }),
        (f, ctx) => { ctx.message.sticker_items[1].format_type = 3; },
        f => { f.switchTo(secondOwner); f.switchTo(owner); },
        f => { f.toggle(false); f.toggle(true); },
        f => f.unload()
    ]) {
        let reply;
        const f = fixture({ choose: () => new Promise(resolve => { reply = resolve; }) });
        f.register();
        f.toggle(true);
        const ctx = selection({ sticker_items: [row(), row(4, secondSticker)] });
        assert.equal(f.multi.visible(ctx), true);
        f.multi.children[1].onPress(ctx);
        invalidate(f, ctx);
        reply(1);
        await setImmediate();
        assert.deepEqual(f.opened, []);
        assert.deepEqual(f.copies, []);
    }
});
