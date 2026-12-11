/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerBackpack } from "../backpack.mjs";
import { registerUnitConverter } from "../unit-converter.mjs";

function createHost() {
    const calls = { actions: [], composer: [], pages: [], sheets: [] };
    const values = {};
    const controller = { selection: -1 };
    const host = {
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
                return {
                    get unitConverterEnabled() { return values.unitConverterEnabled; },
                    get unitConverterUnits() { return values.unitConverterUnits; },
                    set unitConverterUnits(value) { values.unitConverterUnits = value; }
                };
            }
        },
        ui: {
            addComposerButton(options) {
                calls.composer.push(options);
                return () => { calls.composer.splice(calls.composer.indexOf(options), 1); };
            },
            addMessageAction(options) { calls.actions.push(options); },
            openPage(options) { calls.pages.push(options); },
            async showSheet(options) {
                calls.sheets.push(options);
                return controller.selection;
            }
        }
    };
    return { host, calls, values, controller };
}

test("the composer button opens a native Backpack page and only runs explicit tool actions", async () => {
    const { host, calls, controller, values } = createHost();
    const converter = registerUnitConverter(host);
    const remove = registerBackpack(host, [converter]);

    assert.equal(calls.composer[0].label, "Backpack");
    assert.match(calls.composer[0].icon, /^<svg/);
    assert.equal(calls.pages.length, 0);
    assert.equal(calls.sheets.length, 0);

    calls.composer[0].onPress();
    assert.equal(calls.pages[0].title, "Midnightcord Backpack");
    const [description, configuration] = calls.pages[0].sections;
    assert.equal(description.title, converter.title);
    assert.equal(description.text, converter.description);
    assert.equal(calls.sheets.length, 0);

    controller.selection = 1;
    await configuration.buttons[0].onPress();
    assert.match(calls.sheets[0].text, /Active le convertisseur/);
    assert.equal(values.unitConverterEnabled, false);
    assert.equal(values.unitConverterUnits, "metric");

    controller.selection = -1;
    await configuration.buttons[0].onPress();
    assert.equal(values.unitConverterUnits, "metric");
    remove();
    assert.equal(calls.composer.length, 0);
});

test("conversion awaits an enabled action on a cached message and reads the current setting", async () => {
    const { host, calls, values } = createHost();
    registerUnitConverter(host, { enabled: true, myUnits: "metric" });
    const [action] = calls.actions;
    const message = { content: "Il fait 32°F." };

    assert.equal(action.visible({}), false);
    assert.equal(action.visible({ message: { content: "  " } }), false);
    assert.equal(action.visible({ message }), true);
    assert.equal(calls.sheets.length, 0);
    await action.onPress({ message });
    assert.match(calls.sheets[0].text, /0\.00°C/);
    assert.equal(message.content, "Il fait 32°F.");

    values.unitConverterUnits = "imperial";
    await action.onPress({ message: { content: "Il fait 0°C." } });
    assert.match(calls.sheets[1].text, /32\.00°F/);

    await action.onPress({ message: { content: "Il fait beau." } });
    assert.match(calls.sheets[2].text, /Aucune unité/);
    values.unitConverterEnabled = false;
    await action.onPress({ message });
    assert.equal(calls.sheets.length, 3);
});

test("settings only migrate a complete valid pair of classic values", () => {
    for (const defaults of [{ enabled: true }, { myUnits: "metric" }, { enabled: false, myUnits: "unknown" }]) {
        const { host, values } = createHost();
        registerUnitConverter(host, defaults);
        assert.deepEqual(values, { unitConverterEnabled: false, unitConverterUnits: "imperial" });
    }

    const { host, values } = createHost();
    registerUnitConverter(host, { enabled: false, myUnits: "metric" });
    assert.deepEqual(values, { unitConverterEnabled: false, unitConverterUnits: "metric" });
});
