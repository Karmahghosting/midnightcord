/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerOwnUnsuppressEmbeds, registerUnsuppressEmbeds } from "../unsuppress-embeds.mts";

const account = "123456789012345678";
const channel = "223456789012345678";
const guild = "323456789012345678";
const id = "423456789012345678";
const other = "523456789012345678";
const target = "/channels/" + channel + "/messages/" + id;
const suppress = 1 << 2;
const quiet = 1 << 12;

function response(payload, status = 200) {
    return { status, ok: status >= 200 && status < 300, text: () => JSON.stringify(payload) };
}

function fixture({ get, patch, choose, enabled = true } = {}) {
    const calls = [];
    const toasts = [];
    const actions = new Map();
    const settings = { unsuppressEmbedsEnabled: enabled, unsuppressEmbedsModeration: false };
    const recent = { id, channel_id: channel, guild_id: guild, type: 0, author: { id: account }, embeds: [{}], flags: quiet };
    let place = { channelId: channel, guildId: guild, currentUserId: account };
    let schema, onSwitch, onUnload;
    registerUnsuppressEmbeds({
        settings: { define(spec) { schema = spec; return settings; } },
        discord: {
            async getForForeground(actor, path) {
                assert.equal(actor, account);
                calls.push(["GET", path]);
                return get ? get(path) : response(recent);
            },
            async patchForForeground(actor, path, body) {
                assert.equal(actor, account);
                calls.push(["PATCH", path, body]);
                return patch ? patch(path, body) : response(recent);
            }
        },
        ui: {
            currentPlace: () => place,
            addMessageAction(action) { actions.set(action.label, action); return () => actions.delete(action.label); },
            async choose(options) { calls.push(["CHOOSE", options]); return choose ? choose(options) : 0; },
            toast: text => toasts.push(text)
        },
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { onUnload = fn; }
    });
    const set = (key, value) => { settings[key] = value; schema[key].onChange(); };
    return {
        actions, calls, toasts, recent, schema, set,
        hide: actions.get("Masquer les aperçus"),
        show: actions.get("Réafficher les aperçus"),
        context(message = recent) { return { currentUserId: account, channelId: channel, guildId: guild, messageId: id, message }; },
        place(next) { place = { ...place, ...next }; },
        switch(id) { onSwitch(id); },
        unload() { onUnload(); }
    };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test("the own-message setting mounts the SDK action once and ignores results from an old registration", () => {
    const mounted = [];
    const toasts = [];
    const setting = { unsuppressEmbedsEnabled: false };
    let schema, unload;
    const module = registerOwnUnsuppressEmbeds({
        settings: { define(spec) { schema = spec; return setting; } },
        ui: {
            addOwnEmbedVisibilityActions(onResult) {
                const row = { onResult, removed: false };
                mounted.push(row);
                return () => { row.removed = true; };
            },
            toast: text => toasts.push(text)
        },
        onUnload(handler) { unload = handler; }
    });
    const enable = value => { setting.unsuppressEmbedsEnabled = value; schema.unsuppressEmbedsEnabled.onChange(); };
    assert.equal(module.title, "UnsuppressEmbeds");
    assert.equal(schema.unsuppressEmbedsModeration, undefined);
    assert.deepEqual(mounted, []);
    enable(true);
    module.refresh();
    assert.equal(mounted.length, 1);
    mounted[0].onResult("hidden");
    assert.deepEqual(toasts, ["Aperçus masqués."]);
    enable(false);
    assert.equal(mounted[0].removed, true);
    enable(true);
    assert.equal(mounted.length, 2);
    mounted[0].onResult("shown");
    mounted[1].onResult("unconfirmed");
    assert.deepEqual(toasts, ["Aperçus masqués.", "Discord n’a pas confirmé la modification des aperçus."]);
    unload();
    assert.equal(mounted[1].removed, true);
    mounted[1].onResult("shown");
    module.refresh();
    assert.equal(toasts.length, 2);
    assert.equal(mounted.length, 2);
});

test("the own-message setting is absent without the explicit SDK capability", () => {
    const host = {
        ui: {},
        onUnload() { assert.fail("This host has no native embed controls"); },
        settings: { define() { assert.fail("An unsupported setting must not be offered"); } }
    };
    assert.equal(registerOwnUnsuppressEmbeds(host), undefined);
});

test("an explicit click edits only the suppress bit and preserves unrelated flags and attachments", async () => {
    const f = fixture();
    f.recent.flags = quiet | 0x40000000;
    f.recent.attachments = [{ id: other, filename: "image.png" }];
    assert.equal(f.hide.visible(f.context()), true);
    assert.equal(f.show.visible(f.context()), false);
    assert.deepEqual(f.calls, []);
    f.hide.onPress(f.context());
    await tick();
    assert.deepEqual(f.calls, [["GET", target], ["PATCH", target, { flags: 0x40000000 | quiet | suppress }]]);
    assert.equal(f.toasts.at(-1), "Aperçus masqués.");

    f.recent.flags |= suppress;
    f.recent.embeds = [];
    f.show.onPress(f.context());
    await tick();
    assert.deepEqual(f.calls.slice(2), [["GET", target], ["PATCH", target, { flags: 0x40000000 | quiet }]]);
    assert.equal(f.toasts.at(-1), "Aperçus réaffichés.");
});

test("opt-in is scoped to the foreground account, channel and eligible message", () => {
    const f = fixture({ enabled: false });
    assert.equal(f.hide.visible(f.context()), false);
    f.hide.onPress(f.context());
    f.set("unsuppressEmbedsEnabled", true);
    assert.equal(f.hide.visible(f.context({ ...f.recent, embeds: [] })), false);
    assert.equal(f.hide.visible(f.context({ ...f.recent, embeds: [], message_snapshots: [{ message: { embeds: [{}] } }] })), true);
    for (const override of [{ currentUserId: other }, { guildId: other }, { channelId: other }, { messageId: other }]) {
        const subject = { ...f.context(), ...override };
        assert.equal(f.hide.visible(subject), false);
        f.hide.onPress(subject);
    }
    for (const flags of [1 << 6, 1 << 7, 1 << 13, 1 << 15, -1, 0x1_0000_0000, "4"]) {
        const subject = f.context({ ...f.recent, flags });
        assert.equal(f.hide.visible(subject), false);
        assert.equal(f.show.visible(subject), false);
    }
    f.switch(other);
    f.hide.onPress(f.context());
    assert.deepEqual(f.calls, []);
    f.unload();
    assert.equal(f.actions.size, 0);
});

test("moderation is opt-in, shows consent, and respects Discord permission errors", async () => {
    let choice = 1;
    const f = fixture({ choose: () => choice, patch: () => response({}, 403) });
    f.recent.author = { id: other };
    assert.equal(f.hide.visible(f.context()), false);
    f.set("unsuppressEmbedsModeration", true);
    assert.equal(f.hide.visible(f.context()), true);
    f.hide.onPress(f.context());
    await tick();
    assert.deepEqual(f.calls.map(([method]) => method), ["CHOOSE"]);
    assert.match(f.calls[0][1].message, /tout le salon/);

    choice = 0;
    f.hide.onPress(f.context());
    await tick();
    assert.deepEqual(f.calls.map(([method]) => method), ["CHOOSE", "CHOOSE", "GET", "PATCH"]);
    assert.match(f.toasts.at(-1), /Discord a refusé/);

    f.place({ guildId: null });
    assert.equal(f.hide.visible({ ...f.context(), guildId: null, message: { ...f.recent, guild_id: null } }), false);
});

test("stale authorization or changed keyboard navigation prevents a delayed write", async t => {
    for (const mode of ["channel", "switch", "disable", "unload"]) {
        await t.test(mode, async () => {
            const read = Promise.withResolvers();
            const f = fixture({ get: () => read.promise });
            f.hide.onPress(f.context());
            f.hide.onPress(f.context());
            assert.deepEqual(f.calls, [["GET", target]]);
            if (mode === "channel") f.place({ channelId: other });
            if (mode === "switch") { f.switch(other); f.switch(account); }
            if (mode === "disable") { f.set("unsuppressEmbedsEnabled", false); f.set("unsuppressEmbedsEnabled", true); }
            if (mode === "unload") f.unload();
            read.resolve(response(f.recent));
            await tick();
            assert.deepEqual(f.calls, [["GET", target]]);
        });
    }
});

test("server state is validated and a stale menu can never reverse the requested action", async () => {
    let payload;
    const f = fixture({ get: () => response(payload) });
    for (const override of [{ flags: quiet | suppress }, { id: other }, { channel_id: other }, { author: { id: other } }, { type: 6 }]) {
        payload = { ...f.recent, ...override };
        f.hide.onPress(f.context());
        await tick();
    }
    assert.deepEqual(f.calls.map(([method]) => method), ["GET", "GET", "GET", "GET", "GET"]);
    assert.equal(f.toasts.length, 5);
});
