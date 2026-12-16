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

test("native settings list only verified installed Rust modules and use the native settings action", () => {
    const { host, calls } = createHost();
    const active = "Midnightcord-CopyEmojiMarkdown";
    const inactive = "Midnightcord-MessageReminders";
    const unavailable = "Midnightcord-Signature";
    const inherited = "Midnightcord-SilentTyping";
    const states = Object.assign(Object.create({ [inherited]: "enabled" }), {
        [active]: "enabled", [inactive]: "disabled", [unavailable]: "unsupported", "Midnightcord-Stranger": "enabled"
    });
    let catalogue;
    let snapshots = 0;
    host.ui.supportsRevocablePageOnClose = true;
    host.ui.supportsRevocablePageInput = true;
    host.ui.companionPluginStates = () => { snapshots++; return states; };
    host.ui.openRevocablePage = spec => {
        calls.pages.push(spec);
        return { revoke() {} };
    };
    registerBackpack(host, [], undefined, () => undefined, {
        companionModules: [active, inactive, inactive, unavailable, inherited, "Midnightcord-../Unknown"],
        connect(open) { catalogue = open; }
    });
    const last = () => calls.pages.at(-1).sections;
    const buttons = () => last().flatMap(section => section.buttons ?? []);
    calls.composer[0].onPress();
    assert.equal(snapshots, 0);
    catalogue();
    assert.equal(snapshots, 1);
    assert.deepEqual(last().filter(section => section.type === "text").map(section => section.title), [
        "CopyEmojiMarkdown · Rust", "MessageReminders · Rust", "Signature · Rust"
    ]);
    assert.equal(last().find(section => section.title === "Signature · Rust").text, "Incompatible avec ce client");
    assert.deepEqual(buttons().filter(button => button.companionPlugin), [
        { label: "Ouvrir les réglages", companionPlugin: active },
        { label: "Ouvrir les réglages", companionPlugin: inactive }
    ]);
    buttons().find(button => button.label === "Désactivés").onPress();
    assert.equal(snapshots, 2);
    assert.deepEqual(buttons().flatMap(button => button.companionPlugin ?? []), [inactive]);
});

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

test("the native composer chevron follows Backpack and its tooltip displays the current number of packed buttons", () => {
    const { host } = createHost();
    const panels = [];
    let updateCount;
    let composer;
    let subscriptions = 0;
    let onAccountSwitch;
    host.ui.supportsRevocablePageOnClose = true;
    host.ui.addComposerButton = options => {
        composer = { ...options };
        return Object.assign(() => { composer = undefined; }, { update: patch => Object.assign(composer, patch) });
    };
    host.ui.openRevocablePage = options => {
        const panel = { options, revoked: false, revoke() { this.revoked = true; options.onClose(); } };
        panels.push(panel);
        return panel;
    };
    host.onAccountSwitch = callback => { onAccountSwitch = callback; };
    const dispose = registerBackpack(host, [{ title: "Signature" }], undefined, () => undefined, {
        subscribePackedCount(callback) {
            subscriptions++;
            updateCount = callback;
            callback(0);
            return () => { subscriptions--; };
        }
    });

    const closedIcon = composer.icon;
    updateCount(2);
    assert.equal(composer.label, "Backpack (2)");
    composer.onPress();
    assert.notEqual(composer.icon, closedIcon);
    const old = panels.at(-1);
    press(old.options, "Modules de Midnightcord");
    const newest = panels.at(-1);
    assert.equal(old.revoked, true);
    old.options.onClose();
    assert.notEqual(composer.icon, closedIcon);
    composer.onPress();
    assert.equal(newest.revoked, true);
    assert.equal(composer.icon, closedIcon);

    composer.onPress();
    panels.at(-1).options.onClose();
    assert.equal(composer.icon, closedIcon);
    composer.onPress();
    onAccountSwitch(null);
    updateCount(0);
    assert.equal(panels.at(-1).revoked, true);
    assert.equal(composer.icon, closedIcon);
    assert.equal(composer.label, "Backpack");
    dispose();
    assert.equal(subscriptions, 0);
});

test("packing-capable composeurs open a compact shelf and preserve native tools and catalogue pages", () => {
    const { host, calls } = createHost();
    const seen = [];
    let openSettings;
    host.ui.supportsRevocablePageOnClose = true;
    host.ui.openRevocablePage = options => {
        calls.pages.push(options);
        return { revoke() { options.onClose(); } };
    };
    const shortcuts = { title: "Shortcuts", buttons: [
        { packed: true, label: "Signature", icon: "res://ic_mana_plus", onPress: () => { seen.push("signature"); } },
        { backpackHome: true, label: "Ranger les boutons", onPress: () => { seen.push("rangement"); } }
    ] };
    const tool = { title: "QuickCSS", description: "Éditeur local", buttons: [
        { label: "Modifier le QuickCSS", onPress: () => { seen.push("quickcss"); } }
    ] };
    const internal = { title: "Journal", description: "Module sans outil de composeur" };
    registerBackpack(host, [shortcuts, tool, internal], undefined, () => true, {
        packedShortcuts: true,
        connect(open) { openSettings = open; }
    });

    const current = () => calls.pages.at(-1);
    calls.composer[0].onPress();
    const home = current();
    assert.deepEqual(home.sections.map(section => section.type), ["buttons", "buttons"]);
    assert.deepEqual(home.sections[0].buttons.map(({ label, icon }) => [label, icon]), [["Signature", "res://ic_mana_plus"]]);
    assert.deepEqual(home.sections[1].buttons.map(({ label }) => label), [
        "Ranger les boutons", "Tous les outils", "Modules de Midnightcord"
    ]);
    press(home, "Signature");
    press(home, "Ranger les boutons");
    press(home, "Tous les outils");
    assert.equal(current().title, "Tous les outils");
    assert.deepEqual(moduleNames(current()), ["QuickCSS"]);
    assert.deepEqual(current().sections.flatMap(section => section.buttons ?? []).map(({ label }) => label),
        ["Retour au Backpack", "Modifier le QuickCSS"]);
    press(home, "Signature");
    press(current(), "Modifier le QuickCSS");
    press(current(), "Retour au Backpack");
    press(current(), "Modules de Midnightcord");
    assert.deepEqual(moduleNames(current()), ["Journal", "QuickCSS", "Shortcuts"]);
    assert.equal(current().sections.flatMap(section => section.buttons ?? []).some(({ label }) => label.startsWith("Modifier")), false);
    assert.deepEqual(seen, ["signature", "rangement", "quickcss"]);

    openSettings();
    assert.deepEqual(moduleNames(current()), ["Journal", "QuickCSS", "Shortcuts"]);
    assert.equal(current().sections.flatMap(section => section.buttons ?? []).some(({ label }) => label === "Retour au Backpack"), false);
});

test("the compact Backpack uses an anchored panel only for a composer press", () => {
    const { host, calls } = createHost();
    const panels = [];
    let runs = 0;
    let onAccountSwitch;
    let openSettings;
    let refreshHome;
    let packedLabel = "Signature";
    let rejectAnchor = false;
    host.onAccountSwitch = callback => { onAccountSwitch = callback; };
    host.ui.supportsRevocablePageOnClose = host.ui.supportsComposerPanelAnchor = true;
    host.ui.openRevocablePage = options => {
        calls.pages.push(options);
        return { revoke() { options.onClose(); } };
    };
    host.ui.showFloatingPanel = options => {
        if (rejectAnchor) throw new Error("Missing composer layout");
        const panel = {
            options,
            close() { options.onClose(); },
            update(patch) { Object.assign(this.options, patch); return true; }
        };
        panels.push(panel);
        return panel;
    };
    const dispose = registerBackpack(host, [{
        title: "Signature",
        observeAccount(_context, refresh) { refreshHome = refresh; },
        get buttons() { return [{ packed: true, label: packedLabel, onPress() { runs++; } }]; }
    }], undefined, () => true, {
        packedShortcuts: true,
        connect(open) { openSettings = open; }
    });

    calls.composer[0].onPress();
    assert.equal(panels[0].options.anchor, "composer");
    assert.equal(calls.pages.length, 0);
    press(panels[0].options, "Signature");
    packedLabel = "Signer";
    refreshHome();
    assert.equal(panels.length, 1);
    assert.equal(panels[0].options.sections[0].buttons[0].label, "Signer");
    panels[0].options.onClose();
    press(panels[0].options, "Signer");
    assert.equal(runs, 1);
    calls.composer[0].onPress();
    onAccountSwitch(null);
    press(panels[1].options, "Signer");
    assert.equal(runs, 1);

    openSettings();
    assert.equal(calls.pages.at(-1).title, "Modules de Midnightcord");
    assert.equal(panels.length, 2);
    rejectAnchor = true;
    calls.composer[0].onPress();
    assert.equal(calls.pages.at(-1).title, "Midnightcord Backpack");
    press(calls.pages.at(-1), "Signer");
    assert.equal(runs, 2);
    dispose();
});

test("composer actions close the Backpack when its verified account or channel changes before the host callback", () => {
    const { host, calls } = createHost();
    const owner = "123456789012345678";
    const otherOwner = "223456789012345678";
    const channel = "323456789012345678";
    const otherChannel = "423456789012345678";
    let activeOwner = owner;
    let place = { currentUserId: owner, channelId: channel };
    let runs = 0;
    const revoked = [];
    host.discord = { foregroundUser: () => activeOwner };
    host.ui.currentPlace = () => place;
    host.ui.supportsRevocablePageOnClose = true;
    host.ui.openRevocablePage = options => {
        calls.pages.push(options);
        return { revoke() { revoked.push(options); options.onClose(); } };
    };
    const dispose = registerBackpack(host, [{ title: "Test", buttons: [{ label: "Action", onPress() { runs++; } }] }]);
    const button = calls.composer[0];
    button.onPress({ ...place, channelId: otherChannel });
    assert.equal(calls.pages.length, 0);

    button.onPress(place);
    const first = calls.pages.at(-1);
    press(first, "Action");
    place = { currentUserId: owner, channelId: otherChannel };
    press(first, "Action");
    assert.equal(revoked.at(-1), first);
    button.onPress(place);
    const second = calls.pages.at(-1);
    activeOwner = otherOwner;
    press(second, "Action");
    assert.equal(revoked.at(-1), second);
    assert.equal(runs, 1);
    button.onPress(place);
    assert.equal(calls.pages.length, 2);

    place = { currentUserId: otherOwner, channelId: otherChannel };
    button.onPress(place);
    press(calls.pages.at(-1), "Action");
    assert.equal(runs, 2);
    dispose();
});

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

test("native module search narrows and paginates the same sorted catalogue without leaking stale controls", () => {
    const { host, calls } = createHost();
    const panels = [];
    const modules = Array.from({ length: 28 }, (_, index) => ({
        title: "Module " + String(index + 1).padStart(2, "0"),
        description: index === 4 || index === 27 ? "Téléchargement rapide des GIF" : "Outils généraux"
    }));
    const states = new Map([[modules[4], true], [modules[27], false]]);
    let openSettings, switchAccount;
    host.onAccountSwitch = callback => { switchAccount = callback; };
    host.ui.supportsRevocablePageOnClose = host.ui.supportsRevocablePageInput = true;
    host.ui.openRevocablePage = spec => {
        const panel = { spec, revoked: false };
        panels.push(panel);
        return { revoke() { panel.revoked = true; spec.onClose(); } };
    };
    registerBackpack(host, modules, undefined, item => states.get(item), {
        connect(open) { openSettings = open; },
        toggleFor: item => value => { states.set(item, value); return true; }
    });
    const page = () => panels.at(-1).spec;
    const input = () => page().sections.find(section => section.type === "input");
    const names = () => moduleNames(page());
    const click = label => press(page(), label);
    openSettings();
    assert.equal(names().length, 12);
    assert.deepEqual(names().slice(0, 2), ["Module 01", "Module 02"]);
    assert.equal(input().label, "Rechercher un module");
    click("Page suivante");
    assert.equal(names()[0], "Module 13");
    click("Page suivante");
    assert.deepEqual(names(), ["Module 25", "Module 26", "Module 27", "Module 28"]);
    click("Page précédente");
    const superseded = input();
    input().onSubmit("  TELECHARGEMENT gif   ");
    assert.deepEqual(names(), ["Module 05", "Module 28"]);
    assert.equal(input().initial, "TELECHARGEMENT gif");
    superseded.onSubmit("Outils");
    assert.deepEqual(names(), ["Module 05", "Module 28"]);
    input().onSubmit("x".repeat(97));
    input().onSubmit("abc\ndef");
    assert.deepEqual(names(), ["Module 05", "Module 28"]);

    click("Trier");
    click("Nom Z–A");
    assert.deepEqual(names(), ["Module 28", "Module 05"]);
    click("Désactivés");
    assert.deepEqual(names(), ["Module 28"]);
    click("Activer Module 28");
    assert.deepEqual(names(), []);
    assert.match(page().sections.at(-1).text, /recherche et aux filtres/);
    click("Activés");
    assert.deepEqual(names(), ["Module 28", "Module 05"]);
    click("Effacer la recherche");
    assert.equal(input().initial, "");
    click("Tous");
    input().onSubmit("module 28");
    assert.deepEqual(names(), ["Module 28"]);

    const prior = panels.at(-1);
    const outdatedInput = input();
    switchAccount("223456789012345678");
    assert.equal(prior.revoked, true);
    outdatedInput.onSubmit("Module 05");
    assert.equal(panels.at(-1), prior);
    openSettings();
    assert.equal(input().initial, "");
    assert.equal(names().length, 12);

    calls.composer[0].onPress();
    click("Modules de Midnightcord");
    input().onSubmit("rapide");
    assert.deepEqual(names(), ["Module 05", "Module 28"]);
    click("Retour au Backpack");
    assert.equal(page().title, "Midnightcord Backpack");
    assert.equal(input(), undefined);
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

test("the suite packs Signature from the native settings and runs it from Backpack with a minimal composer callback", async () => {
    const { host, calls, values } = createHost();
    const account = "123456789012345678";
    const channel = "223456789012345678";
    const otherAccount = "323456789012345678";
    const storage = new Map();
    const accountCallbacks = [];
    const unload = [];
    let activeAccount = account;
    let settings;
    let send;
    host.settings.define = schema => {
        settings = schema;
        for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
        return values;
    };
    host.messages = { onSend(transform) { send = transform; } };
    host.storage = { get: key => storage.get(key), set: (key, value) => storage.set(key, value) };
    host.onAccountSwitch = callback => accountCallbacks.push(callback);
    host.onUnload = callback => unload.push(callback);
    host.ui.copy = () => {};
    host.ui.addMessageAction = () => () => {};
    host.ui.choose = () => assert.fail("An individually packed button is directly available in Backpack");
    host.ui.supportsRevocablePageOnClose = true;
    host.ui.currentPlace = () => ({ channelId: channel, currentUserId: activeAccount });
    host.ui.openRevocablePage = options => {
        calls.pages.push(options);
        return { revoke() { options.onClose?.(); } };
    };
    host.ui.addComposerButton = options => {
        const button = { ...options };
        calls.composer.push(button);
        return Object.assign(() => { calls.composer.splice(calls.composer.indexOf(button), 1); }, { update: patch => Object.assign(button, patch) });
    };
    startMidnightcord(host, {
        Signature: { enabled: true, name: "Midnightcord" },
        TalkInReverse: { enabled: true }
    });

    const page = () => calls.pages.at(-1);
    const backpack = () => calls.composer.find(button => button.label.startsWith("Backpack"));
    const composerContext = { currentUserId: null, channelId: null, reply: () => assert.fail("Unexpected reply") };
    const sendContext = { currentUserId: account, channelId: channel };
    assert.ok(calls.composer.some(button => button.label === "Mettre la signature en pause"));
    assert.equal(send("Bonjour", sendContext), "Bonjour\n> Midnightcord");

    settings.compactModeManageComposerButtons.onPress();
    assert.equal(page().title, "Ranger les boutons du composeur");
    press(page(), "Ranger dans Backpack : Signature");
    assert.deepEqual(storage.get("midnightcord.backpack-buttons.v1:" + account), ["Signature"]);
    assert.equal(calls.composer.some(button => button.label === "Mettre la signature en pause"), false);
    assert.ok(calls.composer.some(button => button.label === "Activer l’écriture à l’envers"));
    assert.equal(backpack().label, "Backpack (1)");
    page().onClose();

    backpack().onPress(composerContext);
    await press(page(), "Mettre la signature en pause");
    assert.equal(send("Bonjour", sendContext), undefined);
    const oldPage = page();
    activeAccount = otherAccount;
    for (const callback of accountCallbacks) callback(otherAccount);
    await press(oldPage, "Reprendre la signature");
    assert.equal(backpack().label, "Backpack");
    assert.ok(calls.composer.some(button => button.label === "Mettre la signature en pause"));
    assert.equal(storage.has("midnightcord.backpack-buttons.v1:" + otherAccount), false);

    activeAccount = account;
    for (const callback of accountCallbacks) callback(account);
    assert.equal(backpack().label, "Backpack (1)");
    settings.compactModeManageComposerButtons.onPress();
    press(page(), "Remettre dans le composeur : Signature");
    assert.equal(backpack().label, "Backpack");
    assert.ok(calls.composer.some(button => button.label === "Mettre la signature en pause"));
    for (const callback of unload) callback();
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
