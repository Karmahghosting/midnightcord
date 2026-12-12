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

test("the settings catalog reuses filtering and sorting without observing accounts or executing Backpack tools", () => {
    const { host, calls } = createHost();
    let openSettings;
    let observations = 0;
    let toolRuns = 0;
    const tools = [
        { title: "ZIP", description: "Archiver", observeAccount() { observations++; } },
        { title: "Copier", description: "Copier du texte", get buttons() {
            toolRuns++;
            return [{ label: "Copier un message", onPress: assert.fail }];
        } },
        { title: "Cloud", description: "Stockage" }
    ];
    const states = new Map([[tools[0], true], [tools[1], false]]);
    const changes = [];
    registerBackpack(host, tools, undefined, module => states.get(module), {
        connect(open) { openSettings = open; },
        toggleFor(module) {
            if (module === tools[1]) return next => { changes.push(next); states.set(module, next); return true; };
        }
    });
    const current = () => calls.pages.at(-1);
    const labels = () => current().sections.flatMap(section => (section.buttons ?? []).map(({ label }) => label));
    openSettings();
    assert.equal(current().title, "Modules de Midnightcord");
    assert.deepEqual(moduleNames(current()), ["Cloud", "Copier", "ZIP"]);
    assert.equal(observations, 0);
    assert.equal(toolRuns, 0);
    assert.equal(labels().includes("Retour au Backpack"), false);
    assert.equal(labels().includes("Copier un message"), false);
    assert.equal(labels().includes("Activer Copier"), true);
    assert.equal(labels().includes("Désactiver ZIP"), false);
    assert.equal(labels().includes("Activer Cloud"), false);

    press(current(), "Trier");
    press(current(), "Nom Z–A");
    assert.deepEqual(moduleNames(current()), ["ZIP", "Copier", "Cloud"]);
    press(current(), "Désactivés");
    press(current(), "Activer Copier");
    assert.deepEqual(changes, [true]);
    assert.equal(labels().includes("Désactivés ✓"), true);
    assert.match(current().sections.at(-1).text, /Aucun module/);
    press(current(), "Tous");
    assert.deepEqual(moduleNames(current()), ["ZIP", "Copier", "Cloud"]);
    assert.equal(labels().includes("Désactiver Copier"), true);
    assert.equal(observations, 0);
    assert.equal(toolRuns, 0);

    calls.composer[0].onPress();
    press(current(), "Modules de Midnightcord");
    assert.equal(labels().includes("Désactiver Copier"), false);
    assert.equal(labels().includes("Copier un message"), true);
    assert.ok(observations > 0);
    assert.ok(toolRuns > 0);
});

test("settings catalog rejects stale or no-longer-applicable writes, revokes its page and preserves read-only fallback", () => {
    const { host, calls } = createHost();
    let openSettings;
    let switched;
    let state = true;
    let succeed = false;
    const writes = [];
    const revoked = [];
    const module = { title: "Journal" };
    host.onAccountSwitch = callback => { switched = callback; };
    host.ui.openRevocablePage = page => {
        calls.pages.push(page);
        return { revoke() { revoked.push(page); } };
    };
    const dispose = registerBackpack(host, [module], undefined, () => state, {
        connect(open) { openSettings = open; },
        toggleFor() { return next => { writes.push(next); if (succeed) state = next; return succeed; }; }
    });
    const current = () => calls.pages.at(-1);
    openSettings();
    const first = current();
    state = false;
    press(first, "Désactiver Journal");
    assert.deepEqual(writes, []);
    state = true;
    press(first, "Désactiver Journal");
    assert.deepEqual(writes, [false]);
    assert.equal(current(), first);
    succeed = true;
    press(first, "Désactiver Journal");
    assert.deepEqual(writes, [false, false]);
    assert.equal(revoked.at(-1), first);
    assert.notEqual(current(), first);
    press(first, "Désactiver Journal");
    assert.deepEqual(writes, [false, false]);

    const second = current();
    switched("223456789012345678");
    assert.equal(revoked.at(-1), second);
    press(second, "Activer Journal");
    assert.deepEqual(writes, [false, false]);
    dispose();
    const count = calls.pages.length;
    openSettings();
    assert.equal(calls.pages.length, count);
    assert.equal(calls.composer.length, 0);

    const older = createHost();
    let openOlder;
    registerBackpack(older.host, [module], undefined, () => true, { connect(open) { openOlder = open; } });
    openOlder();
    const readonly = older.calls.pages[0];
    assert.match(readonly.sections.find(section => section.title === "Journal").text, /Activé/);
    assert.equal(readonly.sections.flatMap(section => section.buttons ?? []).some(({ label }) => label === "Désactiver Journal"), false);
});

test("StealthMode leaves the settings catalog usable while hiding composer-owned pages", () => {
    const { host, calls } = createHost();
    let hidden = false;
    let watch;
    let unload;
    let openSettings;
    const closed = [];
    const setHidden = next => { hidden = next; watch?.(next); };
    const stealth = { isHidden: () => hidden,
        onVisibilityChange(callback) { watch = callback; return () => { watch = undefined; }; } };
    host.onUnload = callback => { unload = callback; };
    host.ui.openPage = spec => { calls.pages.push(spec); return { close() { closed.push(spec); } }; };
    registerBackpack(host, [{ title: "Mode discret" }], stealth, () => hidden, {
        connect(open) { openSettings = open; },
        toggleFor() { return next => { setHidden(next); return true; }; }
    });
    const current = () => calls.pages.at(-1);
    calls.composer[0].onPress();
    const composerPage = current();
    setHidden(true);
    assert.equal(closed.at(-1), composerPage);
    calls.composer[0].onPress();
    assert.equal(current(), composerPage);

    openSettings();
    assert.equal(current().title, "Modules de Midnightcord");
    press(current(), "Désactiver Mode discret");
    assert.equal(hidden, false);
    const settingsPage = current();
    press(settingsPage, "Activer Mode discret");
    assert.equal(hidden, true);
    assert.equal(closed.at(-1), settingsPage);
    assert.equal(current().title, "Modules de Midnightcord");
    assert.match(current().sections.find(section => section.title === "Mode discret").text, /Activé/);
    unload();
    assert.equal(closed.at(-1), current());
    assert.equal(watch, undefined);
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
