/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerFixImagesQuality } from "../fix-images-quality.mts";
import { withMenuPlace } from "../message-menu-place.mts";

const actor = "10000000000000001", guild = "10000000000000002", channel = "10000000000000003";
const message = "10000000000000004", author = "10000000000000005", id = "10000000000000006", next = "10000000000000007";
const path = `/channels/${channel}/messages/${message}`;
const signature = "ex=60a6de55&is=60a6dd55&hm=" + "a".repeat(64);

function attachment(attachmentId = id, overrides = {}) {
    return {
        id: attachmentId, filename: "image.png", width: 4000, height: 2000, content_type: "image/png", size: 90000,
        url: `https://media.discordapp.net/attachments/${channel}/${attachmentId}/image.png?width=320&height=160&format=webp&${signature}`,
        ...overrides
    };
}
function context(files = [attachment()]) {
    return {
        currentUserId: actor, channelId: channel, guildId: guild, messageId: message,
        message: { id: message, guild_id: guild, channel_id: channel, author: { id: author }, type: 0, attachments: files }
    };
}

function fixture({ enabled = true, without, originalImagesInChat = false } = {}) {
    const place = { currentUserId: actor, channelId: channel, guildId: guild };
    const state = { foreground: actor, removed: false, choose: async () => 0, response: async () => context().message };
    const reads = [], notices = [], pages = [], events = {}, choices = [];
    let schema, action, unload, switchAccount;
    const host = {
        settings: { define(spec) {
            schema = spec;
            state.fixImagesQualityEnabled = spec.fixImagesQualityEnabled.default;
            state.fixImagesQualityChat = spec.fixImagesQualityChat?.default;
            return state;
        } },
        gateway: { messageCreate: "create", messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        hook(signal, handler) { assert.equal(events[signal], undefined); events[signal] = handler.before; },
        on(name, action) { events[name] = action; },
        discord: {
            foregroundUser: () => state.foreground,
            async getForForeground(...args) {
                reads.push(args);
                const result = await state.response();
                return { ok: true, status: 200, text: () => JSON.stringify(result) };
            }
        },
        ui: {
            supportsPageImages: true, supportsRevocablePageOnClose: true,
            currentPlace: () => ({ ...place }),
            addMessageAction(spec) { action = spec; return () => { state.removed = true; }; },
            choose(spec) { choices.push(spec); return state.choose(); },
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { this.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            toast: text => notices.push(text)
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    if (without) delete host.ui[without];
    const module = registerFixImagesQuality(withMenuPlace(host), { enabled, originalImagesInChat });
    return {
        module, state, place, reads, notices, choices, pages, action, events,
        press(ctx = context()) { action.visible(ctx); action.onPress(ctx); },
        disable() { state.fixImagesQualityEnabled = false; schema.fixImagesQualityEnabled.onChange(); },
        chat(enabled) { state.fixImagesQualityChat = enabled; schema.fixImagesQualityChat.onChange(); },
        switchTo(account) { place.currentUserId = state.foreground = account; switchAccount(account); },
        unload() { unload(); }
    };
}

function originalFile(key = id, overrides = {}) {
    const proxy_url = attachment(key).url;
    return attachment(key, {
        proxy_url, url: `https://cdn.discordapp.com/attachments/${channel}/${key}/image.png?${signature}`,
        width: 1200, height: 900, ...overrides
    });
}

test("the chat option is independent and only reuses original URLs for small, bound images", () => {
    const f = fixture();
    assert.equal(f.events.create, undefined);
    f.chat(true);
    const input = Object.freeze(context([Object.freeze(originalFile()), Object.freeze(originalFile(next))]).message);
    const result = f.events.create(input);
    assert.deepEqual(result, { ...input, attachments: input.attachments.map(file => ({ ...file, proxy_url: file.url })) });
    assert.equal(input.attachments[0].proxy_url, attachment().url);
    assert.deepEqual(f.reads, []);
    f.chat(false);
    assert.equal(f.events.create(input), undefined);
    f.chat(true);
    f.disable();
    assert.equal(f.events.create(input), undefined);
});

test("source previews respect image, gallery, signature and visibility limits", () => {
    const f = fixture({ originalImagesInChat: true });
    for (const files of [
        [originalFile(id, { width: 3840, height: 2160 })],
        [originalFile(id, { width: 7680, height: 4320 })],
        [originalFile(id, { width: 1920, height: 1080 }), originalFile(next)],
        [originalFile(id, { size: 4194305 })],
        [originalFile(id, { is_spoiler: true })],
        [originalFile(id, { proxy_url: attachment(next).url })],
        [originalFile(id, { proxy_url: attachment().url.replace("a".repeat(64), "b".repeat(64)) })],
        [originalFile(id, { url: "https://example.invalid/anything" })],
        [originalFile(id, { content_type: "video/webm" })]
    ]) assert.equal(f.events.create(context(files).message), undefined);
    const input = context([originalFile()]).message;
    assert.equal(f.events.create({ ...input, hidden: true }), undefined);
    assert.equal(f.events.create({ ...input, deleted: true }), undefined);
    f.place.channelId = next;
    assert.equal(f.events.create(input), undefined);
    f.place.channelId = channel;
    f.state.foreground = next;
    assert.equal(f.events.create(input), undefined);
    f.state.foreground = actor;
    f.unload();
    assert.equal(f.events.create(input), undefined);
});

test("Windows message menus can omit the guild but cannot borrow a different place", async () => {
    const f = fixture();
    const ctx = context();
    delete ctx.guildId;
    Object.freeze(ctx);
    assert.equal(f.action.visible(ctx), true);
    f.place.channelId = next;
    f.action.onPress(ctx);
    assert.equal(f.action.visible(ctx), false);
    f.place.channelId = channel;
    assert.equal(f.action.visible({ ...ctx, currentUserId: next }), false);
    assert.equal(f.action.visible({ ...ctx, guildId: null }), false);
    f.place.guildId = next;
    assert.equal(f.action.visible(ctx), false);
    f.place.guildId = guild;
    f.press(ctx);
    await setImmediate();
    assert.equal(f.reads.length, 1);
    assert.equal(f.pages.length, 1);
    assert.equal("guildId" in ctx, false);
});

test("FixImagesQuality requires opt-in and a revocable native image page, never reads on menu display", () => {
    for (const without of ["currentPlace", "supportsPageImages", "supportsRevocablePageOnClose", "addMessageAction", "openRevocablePage"])
        assert.equal(fixture({ without }).module, undefined);
    const f = fixture();
    assert.equal(fixture({ enabled: false }).action.visible(context()), false);
    f.action.onPress(context());
    assert.equal(f.action.visible(context()), true);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.pages, []);
    f.action.onPress(context([attachment(next)]));
    assert.deepEqual(f.reads, []);
});

test("source page uses fresh signatures and exact CDN paths, scaling only the layout", async () => {
    const f = fixture();
    const fresh = signature.replace("a".repeat(64), "b".repeat(64));
    f.state.response = async () => context([attachment(id, { url: attachment().url.replace(signature, fresh) })]).message;
    f.press();
    await setImmediate();
    assert.deepEqual(f.reads, [[actor, path]]);
    assert.deepEqual(f.pages[0].sections, [{
        type: "image", title: "image.png · 4000 × 2000 px", width: 2048, height: 1024,
        url: `https://cdn.discordapp.com/attachments/${channel}/${id}/image.png?${fresh}`
    }]);
    assert.deepEqual(f.choices, []);
    assert.deepEqual(f.notices, []);
});

test("only the chosen attachment loads, cancellation reads nothing and menu choices contain no signatures", async () => {
    const ctx = context([attachment(), attachment(next, { width: 400, height: 800 })]);
    const f = fixture();
    f.state.response = async () => ctx.message;
    f.state.choose = async () => -1;
    f.press(ctx);
    await setImmediate();
    assert.deepEqual(f.reads, []);
    f.state.choose = async () => 1;
    f.press(ctx);
    await setImmediate();
    assert.equal(f.pages[0].sections.length, 1);
    assert.deepEqual([f.pages[0].sections[0].width, f.pages[0].sections[0].height], [400, 800]);
    assert.ok(f.pages[0].sections[0].url.includes(next));
    assert.doesNotMatch(JSON.stringify(f.choices), /https|hm=/);
    assert.equal(fixture({ without: "choose" }).action.visible(ctx), false);
});

test("spoilers, unrelated origins, forged paths and malformed or hidden records never get a source action", () => {
    const f = fixture();
    for (const bad of [
        { ephemeral: true }, { is_spoiler: true }, { is_thumbnail: true }, { flags: 1 << 3 }, { filename: "SPOILER_image.png" },
        { width: 0 }, { height: 10000 }, { size: 17 * 1024 * 1024 }, { content_type: "image/svg+xml" },
        { url: attachment().url.replace(channel, next) }, { url: attachment().url.replace(id, next) },
        { url: attachment().url.replace("image.png", "another.png") }, { url: attachment().url + "&ex=bad" },
        { url: attachment().url.replace("media.discordapp.net", "media.discordapp.net.example.org") }
    ]) assert.equal(f.action.visible(context([attachment(id, bad)])), false);
    for (const bad of [{ hidden: true }, { deleted: true }, { redacted: true }, { flags: 1 << 15 }, { channel_id: next }, { author: {} }]) {
        const ctx = context();
        Object.assign(ctx.message, bad);
        assert.equal(f.action.visible(ctx), false);
    }
    assert.equal(f.action.visible(context([attachment(), attachment()])), false);
    assert.deepEqual(f.reads, []);
});

test("fresh metadata or original author changes, errors and stale account reads never open a page", async () => {
    for (const change of [
        f => { f.state.response = async () => context([attachment(id, { size: 300 })]).message; },
        f => { f.state.response = async () => ({ ...context().message, author: { id: next } }); },
        f => { f.state.response = async () => { throw new Error(signature); }; },
        f => { f.state.response = async () => ({ ...context().message, attachments: [] }); }
    ]) {
        const f = fixture();
        change(f);
        f.press();
        await setImmediate();
        assert.deepEqual(f.pages, []);
        assert.doesNotMatch(JSON.stringify(f.notices), /hm=/);
    }
    for (const invalidate of [
        f => { f.place.channelId = next; }, f => { f.state.foreground = null; }, f => f.disable(),
        f => { f.switchTo(next); f.switchTo(actor); }, f => f.unload(),
        f => f.events.update({ id: message, channel_id: channel })
    ]) {
        const f = fixture();
        f.press();
        invalidate(f);
        await setImmediate();
        assert.deepEqual(f.pages, []);
    }
});

test("edits, deletes, account changes, settings and unload revoke native pages", async () => {
    for (const invalidate of [
        f => f.events.delete({ id: message, channel_id: channel }),
        f => f.events.bulk({ ids: [message], channel_id: channel }),
        f => f.events.update({ id: message, channel_id: channel }),
        f => f.disable(), f => f.switchTo(next), f => f.unload()
    ]) {
        const f = fixture();
        f.press();
        await setImmediate();
        f.events.update({ id: next, channel_id: channel });
        assert.equal(f.pages[0].closed, false);
        invalidate(f);
        assert.equal(f.pages[0].closed, true);
    }
});
