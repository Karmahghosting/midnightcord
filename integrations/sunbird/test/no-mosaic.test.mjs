/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerNoMosaic } from "../no-mosaic.mts";
import { registerFixImagesQuality } from "../fix-images-quality.mts";

const actor = "10000000000000001", channel = "10000000000000002", message = "10000000000000003";
const author = "10000000000000004", other = "10000000000000005";
const attachment = index => {
    const id = String(10_000_000_000_000_100n + BigInt(index));
    const filename = `photo-${index}.jpg`;
    return {
        id, filename, content_type: "image/jpeg", width: 900, height: 1800, size: 34567,
        url: `https://cdn.discordapp.com/attachments/${channel}/${id}/${filename}`
    };
};

function context(count) {
    return {
        currentUserId: actor, channelId: channel, guildId: null, messageId: message,
        message: { id: message, channel_id: channel, author: { id: author }, type: 0,
            attachments: Array.from({ length: count }, (_, n) => attachment(n)) }
    };
}

function fixture({ enabled = true, count = 5, both = false } = {}) {
    const input = context(count);
    const state = { account: actor, channel, data: structuredClone(input.message) };
    const schema = {}, actions = [], pages = [], reads = [], signals = new Map(), switches = [], cleanups = [], notices = [], hooks = [];
    const host = {
        settings: { define(spec) {
            Object.assign(schema, spec);
            for (const [key, config] of Object.entries(spec)) state[key] = config.default;
            return state;
        } },
        discord: {
            foregroundUser: () => state.account,
            getForForeground: async (...args) => {
                reads.push(args);
                return { ok: true, status: 200, text: () => JSON.stringify(state.data) };
            }
        },
        ui: {
            currentPlace: () => ({ currentUserId: state.account, channelId: state.channel, guildId: null }),
            supportsRevocablePageOnClose: true, supportsPageImages: true,
            addMessageAction(spec) { actions.push(spec); return () => { spec.removed = true; }; },
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { this.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            toast: text => notices.push(text)
        },
        gateway: { messageCreate: "create", messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        hook(signal, handler) { assert.equal(signal, "create"); hooks.push(handler); },
        on(name, callback) { signals.set(name, [...(signals.get(name) ?? []), callback]); },
        onAccountSwitch(fn) { switches.push(fn); },
        onUnload(fn) { cleanups.push(fn); }
    };
    registerNoMosaic(host, { enabled });
    if (both) registerFixImagesQuality(host, { enabled: true });
    const page = () => pages.at(-1);
    return {
        input, state, actions, pages, reads, notices, page, hooks,
        enable() { state.noMosaicEnabled = true; schema.noMosaicEnabled.onChange(); },
        images: () => page().sections.filter(row => row.type === "image"),
        buttons: () => page().sections.flatMap(row => row.buttons ?? []),
        open() { assert.equal(actions[0].visible(input), true); actions[0].onPress(input); return setImmediate(); },
        disable() { state.noMosaicEnabled = false; schema.noMosaicEnabled.onChange(); },
        switchTo(id) { state.account = id; switches.forEach(fn => fn(id)); },
        changed() { signals.get("update").forEach(fn => fn({ id: message, channel_id: channel })); },
        unload() { cleanups.forEach(fn => fn()); }
    };
}

function gallery() {
    return {
        type: 12, id: 2, items: [
            { media: { url: "attachment://first.png" }, spoiler: true, description: "Première photo" },
            { media: { url: "attachment://second.png" } }
        ]
    };
}

test("native Components V2 galleries split into single rows without changing item data or interactive IDs", () => {
    const f = fixture({ enabled: false });
    assert.equal(f.hooks.length, 0);
    f.enable();
    const control = { type: 1, id: 3, components: [{ type: 2, id: 4, custom_id: "ok" }] };
    const group = { type: 17, id: 1, spoiler: true, components: [gallery(), control] };
    const event = { ...f.input.message, flags: 1 << 15, components: [group, { ...gallery(), id: 6 }] };
    const original = structuredClone(event);
    const updated = f.hooks[0].before(event);
    assert.deepEqual(event, original);
    const [container, third, fourth] = updated.components;
    assert.equal(container.spoiler, true);
    const [first, second, button] = container.components;
    assert.deepEqual(button, control);
    assert.deepEqual([first, second, third, fourth].map(item => item.id), [2, 5, 6, 7]);
    assert.deepEqual([...first.items, ...second.items], gallery().items);
    assert.deepEqual([...third.items, ...fourth.items], gallery().items);
    assert.equal(f.hooks[0].before(updated), undefined);
    assert.deepEqual(f.reads, []);
    f.disable();
    assert.equal(f.hooks[0].before(event), undefined);
    f.enable();
    assert.equal(f.hooks.length, 1);
    f.unload();
    assert.equal(f.hooks[0].before(event), undefined);
});

test("the incoming gallery hook leaves other contexts and ambiguous or oversized payloads untouched", () => {
    const f = fixture();
    const event = { ...f.input.message, flags: 1 << 15, components: [gallery()] };
    const many = [gallery(), ...Array.from({ length: 39 }, () => ({ type: 10, content: "intact" }))];
    for (const change of [
        { channel_id: other }, { guild_id: other }, { author: { id: actor } }, { type: 4 }, { deleted: true },
        { flags: 0 }, { flags: (1 << 15) | 64 }, { components: many }, { components: [gallery(), gallery()] },
        { components: [{ ...gallery(), items: [null, null] }] }, { components: [{ type: 1, components: [gallery()] }] },
        { components: [{ ...gallery(), items: Array(11).fill(gallery().items[0]) }] }
    ]) assert.equal(f.hooks[0].before({ ...event, ...change }), undefined);
});

test("NoMosaic needs at least two visible verified images, no reads until pressed and an independent toggle", () => {
    const f = fixture({ both: true });
    assert.equal(f.actions.length, 2);
    assert.equal(f.actions[0].visible(context(1)), false);
    assert.equal(f.actions[1].visible(context(1)), true);
    for (const bad of [{ is_spoiler: true }, { flags: 1 << 3 }, { url: "https://example.test/a.jpg" }, { content_type: "video/mp4" }]) {
        const input = context(2);
        Object.assign(input.message.attachments[1], bad);
        assert.equal(f.actions[0].visible(input), false);
    }
    assert.equal(f.actions[0].visible(f.input), true);
    f.disable();
    assert.equal(f.actions[0].visible(f.input), false);
    assert.equal(f.actions[1].visible(context(1)), true);
    assert.equal(fixture({ enabled: false }).actions[0].visible(f.input), false);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.pages, []);
});

test("column layout preserves order and proportions and paginates without loading the rest", async () => {
    const f = fixture();
    await f.open();
    assert.deepEqual(f.reads, [[actor, `/channels/${channel}/messages/${message}`]]);
    assert.deepEqual(f.images().map(image => image.url), [attachment(0).url, attachment(1).url]);
    assert.ok(f.images().every(image => image.width === 640 && image.height === 1280));
    const first = f.page();
    const next = f.buttons()[0].onPress;
    next();
    await setImmediate();
    assert.equal(first.closed, true);
    assert.deepEqual(f.images().map(image => image.url), [attachment(2).url, attachment(3).url]);
    next();
    assert.equal(f.reads.length, 2);
    f.buttons()[1].onPress();
    await setImmediate();
    assert.equal(f.images().length, 1);
    assert.equal(f.images()[0].url, attachment(4).url);
    assert.match(f.images()[0].title, /^5\/5/);
    f.buttons()[0].onPress();
    await setImmediate();
    assert.equal(f.images()[0].url, attachment(2).url);
});

test("newly hidden files and reordered results cannot be revealed through gallery navigation", async () => {
    for (const mutate of [rows => { rows[2].is_spoiler = true; }, rows => rows.reverse(), rows => { rows[3].size++; }]) {
        const f = fixture();
        await f.open();
        mutate(f.state.data.attachments);
        f.buttons()[0].onPress();
        await setImmediate();
        assert.equal(f.pages.length, 1);
        assert.equal(f.page().closed, true);
        assert.equal(f.notices.length, 1);
        assert.doesNotMatch(f.notices[0], /https|photo-/);
    }
});

test("account, message, close, disable and unload boundaries invalidate old controls", async () => {
    for (const invalidate of [f => f.disable(), f => f.changed(), f => f.switchTo(other), f => f.unload(), f => f.page().revoke()]) {
        const f = fixture();
        await f.open();
        const next = f.buttons()[0].onPress;
        invalidate(f);
        next();
        await setImmediate();
        assert.equal(f.reads.length, 1);
        assert.equal(f.pages.length, 1);
        assert.equal(f.page().closed, true);
    }
    const f = fixture();
    await f.open();
    f.state.channel = other;
    f.buttons()[0].onPress();
    assert.equal(f.reads.length, 1);
    f.unload();
    assert.equal(f.actions[0].removed, true);
});
