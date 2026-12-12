/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerRealtimeTimestamps } from "../realtime-timestamps.mts";

const messageId = "123456789012345678";
const channelId = "234567890123456789";
const localTimestamp = (hours, minutes, seconds, milliseconds = 0) => new Date(2026, 6, 14, hours, minutes, seconds, milliseconds).toISOString();

function context(timestamp = localTimestamp(15, 34, 21, 123)) {
    return { messageId, message: { id: messageId, channel_id: channelId, timestamp } };
}

function fixture(preferences, ui = {}) {
    let schema, accessory, unload;
    let removed = 0;
    let updated = 0;
    const settings = {};
    const module = registerRealtimeTimestamps({
        settings: {
            define(definitions) {
                schema = definitions;
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        },
        ui: {
            ...ui,
            addMessageAccessory(options) {
                accessory = options;
                const remove = () => { removed++; };
                remove.update = () => { updated++; };
                return remove;
            }
        },
        onUnload(handler) { unload = handler; }
    }, preferences);
    return {
        module, schema, accessory, unload, counts: () => ({ removed, updated }),
        set(key, value) { settings[key] = value; schema[key].onChange(); }
    };
}

test("registers on the public header accessory and defaults to opt-in", () => {
    assert.equal(registerRealtimeTimestamps({ ui: {}, settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture();
    assert.equal(view.module.title, "Heure précise des messages");
    assert.equal(view.accessory.placement, "header");
    assert.equal(view.schema.realtimeTimestampsEnabled.default, false);
    assert.equal(view.schema.realtimeTimestampsFormat.options.length, 4);
    assert.equal(view.accessory.render(context()), null);
    view.set("realtimeTimestampsEnabled", true);
    assert.deepEqual(view.accessory.render(context()), { text: "15:34:21" });
    assert.deepEqual(view.counts(), { removed: 0, updated: 1 });
});

test("renders all four original local clock formats and handles noon and midnight", () => {
    const view = fixture({ enabled: true, format: "h:mm:ss.SSS A" });
    assert.deepEqual(view.accessory.render(context()), { text: "3:34:21.123 PM" });
    for (const [format, result] of [
        ["HH:mm:ss", "15:34:21"],
        ["HH:mm:ss.SSS", "15:34:21.123"],
        ["h:mm:ss A", "3:34:21 PM"],
        ["h:mm:ss.SSS A", "3:34:21.123 PM"],
        ["unknown", "15:34:21"]
    ]) {
        view.set("realtimeTimestampsFormat", format);
        assert.deepEqual(view.accessory.render(context()), { text: result });
    }
    view.set("realtimeTimestampsFormat", "h:mm:ss.SSS A");
    assert.deepEqual(view.accessory.render(context(localTimestamp(0, 3, 5, 6))), { text: "12:03:05.006 AM" });
    assert.deepEqual(view.accessory.render(context(localTimestamp(12, 3, 5, 6))), { text: "12:03:05.006 PM" });
});

test("truncates the cached fraction to milliseconds and accepts standard UTC offsets", () => {
    const view = fixture({ enabled: true, format: "HH:mm:ss.SSS" });
    const nanos = context(localTimestamp(15, 34, 21, 123).replace(".123Z", ".123456Z"));
    assert.deepEqual(view.accessory.render(nanos), { text: "15:34:21.123" });
    const equivalent = new Date("2026-12-11T12:15:25.123Z").toISOString();
    assert.deepEqual(view.accessory.render(context("2026-12-11T13:15:25.123456+01:00")),
        view.accessory.render(context(equivalent)));
});

test("skips missing or malformed cache rows and removes its accessory when unloaded", () => {
    const view = fixture({ enabled: true });
    const invalid = [
        { messageId },
        { ...context(), messageId: channelId },
        { ...context(), channelId: messageId },
        { ...context(), message: { ...context().message, channel_id: "bad" } },
        context("2026-02-31T12:00:00Z"),
        context("2026-11-11T12:00:00"),
        context("2026-11-11T12:00:00Z\n"),
        context("2026-11-11T12:00:00+25:00"),
        context("2014-12-11T12:00:00Z")
    ];
    for (const row of invalid) assert.equal(view.accessory.render(row), null);
    view.unload();
    view.set("realtimeTimestampsFormat", "HH:mm:ss.SSS");
    assert.equal(view.accessory.render(context()), null);
    assert.deepEqual(view.counts(), { removed: 1, updated: 0 });
});

test("omits the native desktop module when the SDK would place the accessory in the body", () => {
    const native = { isNativeDesktopMessageAccessory: true };
    assert.equal(fixture({ enabled: true }, native).module, undefined);
    const view = fixture({ enabled: true }, { ...native, supportsMessageAccessoryHeader: true });
    assert.deepEqual(view.accessory.render({ ...context(), channelId }), { text: "15:34:21" });
    const invalid = `${channelId}\n`;
    assert.equal(view.accessory.render({ ...context(), message: { ...context().message, channel_id: invalid } }), null);
});
