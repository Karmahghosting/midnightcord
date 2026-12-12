/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerCustomTimestamps } from "../custom-timestamps.mts";

const id = "1290070000000000001";
const channelId = "1290070000000000002";
const local = new Date(2026, 11, 12, 14, 5, 6, 789);

function fixture(preferences, ui = {}) {
    let accessory;
    let schema;
    let unload;
    let switchAccount;
    let removed = 0;
    let redraws = 0;
    let now = local.getTime();
    const timers = [];
    const settings = {};
    const module = registerCustomTimestamps({
        settings: {
            define(spec) {
                schema = spec;
                for (const [key, { default: value }] of Object.entries(spec)) settings[key] = value;
                return settings;
            }
        },
        ui: {
            ...ui,
            addMessageAccessory(registered) {
                accessory = registered;
                return Object.assign(() => { removed++; }, { update() { redraws++; } });
            }
        },
        sleep(ms) { return new Promise(resolve => timers.push({ ms, resolve })); },
        onAccountSwitch(callback) { switchAccount = callback; },
        onUnload(callback) { unload = callback; }
    }, preferences, () => now);
    return {
        module, accessory, switchAccount, unload, schema, timers,
        get removed() { return removed; },
        get redraws() { return redraws; },
        tick(ms) { now += ms; },
        set(key, value) { settings[key] = value; schema[key].onChange(); },
        render(timestamp = local.toISOString(), messageId = id, overrides = {}) {
            return accessory.render({ messageId, message: { id, timestamp, channel_id: channelId }, ...overrides });
        }
    };
}

test("adds an opt-in header with configurable date, time, zone, and literal text", () => {
    const tool = fixture({ formats: { cozyFormat: "[Le] DD/MM/YYYY [à] h:mm:ss.SSS A ZZ" } });
    assert.equal(registerCustomTimestamps({ ui: {} }), undefined);
    assert.equal(tool.module.title, "Horodatages personnalisés");
    assert.equal(tool.accessory.placement, "header");
    assert.equal(tool.render(), undefined);
    tool.set("customTimestampsEnabled", true);
    assert.match(tool.render().text, /^Le 12\/12\/2026 à 2:05:06\.789 PM [+-]\d{4}$/);
    tool.set("customTimestampsCozyFormat", "LLLL");
    assert.deepEqual(tool.render(), { text: "samedi 12 décembre 2026 14:05" });
    assert.equal(tool.redraws, 2);
    tool.switchAccount("next");
    assert.equal(tool.redraws, 3);
    tool.unload();
    assert.equal(tool.removed, 1);
    assert.equal(tool.render(), undefined);
});

test("chooses calendar presets by the local day independently from daylight or hour boundaries", () => {
    const tool = fixture({ enabled: true, formats: {
        cozyFormat: "[Envoi] [calendar]",
        sameDayFormat: "[jour] HH:mm",
        lastDayFormat: "[veille] HH:mm",
        lastWeekFormat: "[semaine] ddd",
        sameElseFormat: "[ancien] YYYY-MM-DD"
    } });
    assert.deepEqual(tool.render(), { text: "Envoi jour 14:05" });
    assert.deepEqual(tool.render(new Date(2026, 11, 11, 23, 58).toISOString()), { text: "Envoi veille 23:58" });
    assert.deepEqual(tool.render(new Date(2026, 11, 7, 23, 58).toISOString()), { text: "Envoi semaine lun." });
    assert.deepEqual(tool.render(new Date(2026, 11, 5, 23, 58).toISOString()), { text: "Envoi ancien 2026-12-05" });
});

test("uses native relative markup only for that preset and rejects invalid timestamps", () => {
    const tool = fixture({ enabled: true, formats: { cozyFormat: "[relative]" } });
    assert.deepEqual(tool.render(), { text: `<t:${Math.floor(local.getTime() / 1000)}:R>`, markup: true });
    for (const value of ["whatever", "2026-02-31T12:00:00Z", "2026-12-12T12:00:00Z\n", "2020-12-10", "2005-01-01T00:00:00Z"]) {
        assert.equal(tool.render(value), undefined);
    }
    assert.equal(tool.render(local.toISOString(), "1290070000000000002"), undefined);
    assert.equal(tool.render(local.toISOString(), id, { channelId: "1290070000000000003" }), undefined);
    tool.set("customTimestampsCozyFormat", "[<@account>] YYYY");
    assert.deepEqual(tool.render(), { text: "<@account> 2026" });
    tool.set("customTimestampsCozyFormat", "x".repeat(81));
    assert.deepEqual(tool.render(), { text: "Aujourd’hui à 14:05:06" });
});

test("uses plain relative text in the native desktop header and schedules one visible redraw per minute", async () => {
    const native = { isNativeDesktopMessageAccessory: true };
    const preferences = { enabled: true, formats: { cozyFormat: "[relative]" } };
    assert.equal(fixture(preferences, native).module, undefined);
    const tool = fixture(preferences, { ...native, supportsMessageAccessoryHeader: true });
    assert.equal(tool.accessory.placement, "header");
    assert.deepEqual(tool.render(), { text: "À l’instant" });
    assert.deepEqual(tool.render(new Date(local.getTime() + 2 * 60_000).toISOString()), { text: "Dans 2 minutes" });
    assert.deepEqual(tool.timers.map(timer => timer.ms), [60_000]);
    tool.tick(60_000);
    tool.timers.shift().resolve();
    await setImmediate();
    assert.equal(tool.redraws, 1);
    assert.equal(tool.timers.length, 0);
    assert.deepEqual(tool.render(), { text: "Il y a 1 minute" });
    tool.unload();
    tool.timers.shift().resolve();
    await setImmediate();
    assert.equal(tool.redraws, 1);
    assert.equal(tool.removed, 1);
});
