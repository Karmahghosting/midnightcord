/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerShowTimeoutDuration } from "../show-timeout-duration.mts";

const messageId = "1290070000000000001";
const start = Date.parse("2026-12-11T12:00:00.000Z");
const deadline = "2026-12-12T15:02:09.200100+02:00";

function context(communicationDisabledUntil = deadline) {
    return { messageId, message: { id: messageId, author: {}, member: { communication_disabled_until: communicationDisabledUntil } } };
}

function fixture(preferences, capabilities = { inline: true, menu: true }) {
    let accessory;
    let action;
    let accountSwitch;
    let unload;
    let schema;
    let time = start;
    let refreshes = 0;
    let removals = 0;
    const sheets = [];
    const settings = {};
    function remove() { removals++; }
    const module = registerShowTimeoutDuration({
        settings: {
            define(spec) {
                schema = spec;
                for (const [key, { default: value }] of Object.entries(spec)) settings[key] = value;
                return settings;
            }
        },
        ui: {
            ...(capabilities.nativeHeader !== undefined && {
                isNativeDesktopMessageAccessory: true, supportsMessageAccessoryHeader: capabilities.nativeHeader
            }),
            ...(capabilities.inline && {
                addMessageAccessory(options) {
                    accessory = options;
                    return Object.assign(remove, { update() { refreshes++; } });
                }
            }),
            ...(capabilities.menu && {
                addMessageAction(options) { action = options; return remove; },
                async showSheet(sheet) { sheets.push(sheet); return -1; }
            })
        },
        onAccountSwitch(callback) { accountSwitch = callback; },
        onUnload(callback) { unload = callback; }
    }, preferences, () => time);
    return {
        get refreshes() { return refreshes; },
        get removals() { return removals; },
        module, accessory, action, accountSwitch, unload, schema, sheets, settings,
        set(key, value) {
            settings[key] = value;
            schema[key].onChange();
        },
        setTime(value) { time = value; }
    };
}

test("adds an opt-in header with the timeout expiry from the selected cached message", () => {
    assert.equal(registerShowTimeoutDuration({ ui: {} }), undefined);
    const tool = fixture();
    assert.equal(tool.module.title, "Durée du timeout");
    assert.equal(tool.accessory.placement, "header");
    assert.equal(tool.accessory.render(context()), undefined);
    assert.equal(tool.action.visible(context()), false);
    tool.set("showTimeoutDurationEnabled", true);
    assert.equal(tool.refreshes, 1);
    assert.deepEqual(tool.accessory.render(context()), {
        text: `Fin du timeout enregistrée · <t:${Math.ceil(Date.parse(deadline) / 1_000)}:R>`,
        markup: true
    });
    tool.accountSwitch("next");
    assert.equal(tool.refreshes, 2);
    for (const invalid of [null, "2026-12-11T12:00:00Z", "2027-02-31T12:00:00Z", "2026-12-12", "2026-12-12T00:00:00Z\n"]) {
        assert.equal(tool.accessory.render(context(invalid)), undefined);
    }
    assert.equal(tool.accessory.render({ ...context(), messageId: "1290070000000000002" }), undefined);
    for (const actor of [{ author: { bot: true } }, { webhook_id: "1290070000000000002" }, { member: undefined }]) {
        const selected = context();
        assert.equal(tool.accessory.render({ ...selected, message: { ...selected.message, ...actor } }), undefined);
    }
    tool.unload();
    assert.equal(tool.removals, 2);
    assert.equal(tool.accessory.render(context()), undefined);
});

test("uses a local action for the imported tooltip preference and checks expiry again on press", () => {
    const tool = fixture({ enabled: true, displayStyle: "tooltip" });
    assert.equal(tool.accessory.render(context()), undefined);
    assert.equal(tool.action.visible(context()), true);
    assert.equal(tool.action.onPress(context()), undefined);
    assert.match(tool.sheets[0].text, /^Temps restant estimé · 1 j 1 h 2 min 10 s\nFin enregistrée le \d{2}\/\d{2}\/2026 à \d{2}:\d{2}:\d{2}\.$/);
    tool.setTime(Date.parse(deadline));
    assert.equal(tool.action.visible(context()), false);
    tool.action.onPress(context());
    assert.equal(tool.sheets.length, 1);
    tool.unload();
    tool.action.onPress(context("2027-01-01T10:00:00Z"));
    assert.equal(tool.sheets.length, 1);
});

test("offers only supported placements and gracefully adapts the migrated preference", () => {
    const inlineOnly = fixture({ enabled: true, displayStyle: "tooltip" }, { inline: true, menu: false });
    assert.deepEqual(inlineOnly.schema.showTimeoutDurationDisplayStyle.options.map(({ value }) => value), ["ssalggnikool"]);
    assert.ok(inlineOnly.accessory.render(context()));
    assert.equal(inlineOnly.action, undefined);
    const menuOnly = fixture({ enabled: true }, { inline: false, menu: true });
    assert.deepEqual(menuOnly.schema.showTimeoutDurationDisplayStyle.options.map(({ value }) => value), ["tooltip"]);
    assert.equal(menuOnly.accessory, undefined);
    assert.equal(menuOnly.action.visible(context()), true);
});

test("desktop headers use plain text and leave the message action intact if native headers are missing", () => {
    const native = fixture({ enabled: true }, { inline: true, menu: true, nativeHeader: true });
    const rendered = native.accessory.render(context());
    assert.match(rendered.text, /^Fin du timeout · \d{2}\/\d{2}\/2026 à \d{2}:\d{2}:\d{2}$/);
    assert.equal(rendered.markup, undefined);
    assert.equal(native.action.visible(context()), true);
    native.action.onPress(context());
    assert.match(native.sheets[0].text, /^Temps restant estimé · 1 j 1 h 2 min 10 s/);
    native.setTime(Date.parse(deadline));
    assert.equal(native.accessory.render(context()), undefined);
    assert.equal(native.action.visible(context()), false);
    native.unload();
    native.unload();
    assert.equal(native.removals, 2);

    const noHeader = fixture({ enabled: true }, { inline: true, menu: true, nativeHeader: false });
    assert.equal(noHeader.accessory, undefined);
    assert.deepEqual(noHeader.schema.showTimeoutDurationDisplayStyle.options.map(({ value }) => value), ["tooltip"]);
    assert.equal(noHeader.action.visible(context()), true);
});
