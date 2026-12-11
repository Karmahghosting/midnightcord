/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerBackpack } from "../backpack.mjs";
import { startMidnightcord } from "../index.mjs";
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

function press(page, label) {
    const buttons = page.sections.flatMap(section => section.buttons ?? []);
    const button = buttons.find(item => item.label === label);
    assert.ok(button, "Missing Backpack button: " + label);
    return button.onPress();
}

function moduleNames(page) {
    return page.sections.filter(({ type, title }) => type === "text" && title).map(({ title }) => title);
}

test("the native catalog sorts modules, refreshes live filters, and invalidates actions on an account change", () => {
    const { host, calls } = createHost();
    const switched = [];
    const closing = [];
    host.onAccountSwitch = callback => switched.push(callback);
    host.ui.openPage = page => {
        calls.pages.push(page);
        return { close() { closing.push(page); } };
    };
    let reopen;
    let toolsUsed = 0;
    const modules = [
        { title: "ZIP", description: "ZIP", observeAccount(_context, refresh) { reopen = refresh; } },
        { title: "Copier", description: "Copier", buttons: [{ label: "Copier un message", onPress: () => { toolsUsed++; } }] },
        { title: "Cloud", description: "Cloud" }
    ];
    const states = new Map([[modules[0], true], [modules[1], false]]);
    registerBackpack(host, modules, undefined, module => states.get(module));
    const show = () => calls.composer[0].onPress({ currentUserId: "123456789012345678" });
    const current = () => calls.pages.at(-1);
    show();
    assert.deepEqual(moduleNames(current()), ["ZIP", "Copier", "Cloud"]);
    press(current(), "Modules de Midnightcord");
    assert.deepEqual(moduleNames(current()), ["Cloud", "Copier", "ZIP"]);
    assert.equal(current().sections.find(({ title }) => title === "Cloud").text, "Cloud");
    assert.match(current().sections.find(({ title }) => title === "ZIP").text, /Activé$/);

    press(current(), "Trier");
    assert.equal(current().title, "Trier les modules");
    press(current(), "Nom Z–A");
    assert.deepEqual(moduleNames(current()), ["ZIP", "Copier", "Cloud"]);
    press(current(), "Désactivés");
    assert.deepEqual(moduleNames(current()), ["Copier"]);
    const outdated = current();
    states.set(modules[1], true);
    reopen();
    assert.deepEqual(moduleNames(current()), []);
    assert.match(current().sections.at(-1).text, /Aucun module/);
    press(outdated, "Copier un message");
    assert.equal(toolsUsed, 0);

    press(current(), "Activés");
    assert.deepEqual(moduleNames(current()), ["ZIP", "Copier"]);
    press(current(), "Trier");
    const oldSort = current();
    for (const callback of switched) callback("223456789012345678");
    assert.equal(closing.at(-1), oldSort);
    const pageCount = calls.pages.length;
    press(oldSort, "Activés d’abord");
    assert.equal(calls.pages.length, pageCount);

    show();
    assert.equal(current().title, "Midnightcord Backpack");
    press(current(), "Modules de Midnightcord");
    press(current(), "Trier");
    press(current(), "Activés d’abord");
    assert.deepEqual(moduleNames(current()), ["Copier", "ZIP", "Cloud"]);
    press(current(), "Retour au Backpack");
    assert.deepEqual(moduleNames(current()), ["ZIP", "Copier", "Cloud"]);
    assert.equal(calls.sheets.length, 0);
});

test("the running bundle binds catalog entries to each native setting, including compound registrations", () => {
    const { host, calls, values } = createHost();
    host.settings.define = schema => {
        for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
        return values;
    };
    host.ui.copy = () => {};
    host.ui.addMenuAction = () => {};
    host.ui.addProfileSection = () => {};
    host.messages = { onSend() {} };
    startMidnightcord(host, {
        UnitConverter: { enabled: true, myUnits: "metric" },
        CopyUserURLs: { enabled: true },
        ViewRaw: { enabled: true },
        TalkInReverse: { enabled: true }
    });
    const current = () => calls.pages.at(-1);
    const show = () => calls.composer.find(button => button.label === "Backpack").onPress();
    show();
    const rootModules = moduleNames(current());
    press(current(), "Modules de Midnightcord");
    assert.deepEqual(new Set(moduleNames(current())), new Set(rootModules));
    press(current(), "Activés");
    for (const name of ["Convertisseur d’unités", "Liens de profils", "Données des messages", "TalkInReverse"]) {
        assert.ok(moduleNames(current()).includes(name), "Expected live state for " + name);
    }
    assert.ok(!moduleNames(current()).includes("Mentions"));
    values.copyUserUrlsEnabled = false;
    values.copyUserMentionEnabled = true;
    press(current(), "Désactivés");
    assert.ok(moduleNames(current()).includes("Liens de profils"));
    assert.ok(!moduleNames(current()).includes("Mentions"));
    press(current(), "Activés");
    assert.ok(moduleNames(current()).includes("Mentions"));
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
