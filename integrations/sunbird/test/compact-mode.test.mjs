/*
 * Midnightcord port of the CompactMode plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerBackpack } from "../backpack.mjs";
import { registerCompactMode } from "../compact-mode.mts";

const current = { channelId: "123456789012345678", currentUserId: "234567890123456789", reply: text => text };
const minimalContext = { channelId: null, currentUserId: null, reply: current.reply };
const second = { ...current, currentUserId: "345678901234567890" };
const storageKey = accountId => "midnightcord.backpack-buttons.v1:" + accountId;

function fixture(initialLayout = "expanded", { storage, refuseWrites = false } = {}) {
    const buttons = new Set();
    const choices = [];
    const page = {};
    const values = { compactModeLayout: initialLayout };
    let update;
    let activePlace = current;
    let schema;
    const managedPages = [];
    const notices = [];
    const accountCallbacks = [];
    const unloadCallbacks = [];
    const ui = Object.freeze({
        addComposerButton(options) {
            assert.equal(this, ui);
            return add("composer", options);
        },
        addHeaderButton: options => add("header", options),
        addAccountButton: options => add("account", options),
        openPage(options) {
            assert.equal(this, ui);
            page.options = options;
            return { close() { if (page.options === options) page.options = undefined; } };
        },
        choose(options) {
            assert.equal(this, ui);
            return new Promise(resolve => choices.push({ options, resolve }));
        },
        ...(storage && {
            supportsRevocablePageOnClose: true,
            currentPlace() { return activePlace; },
            openRevocablePage(options) {
                const handle = { options, revoked: false, revoke() {
                    if (handle.revoked) return;
                    handle.revoked = true;
                    if (page.handle === handle) { page.options = undefined; page.handle = undefined; }
                    options.onClose?.();
                } };
                if (options.title === "Ranger les boutons du composeur") managedPages.push(handle);
                else { page.options = options; page.handle = handle; }
                return handle;
            },
            toast(value) { notices.push(value); }
        })
    });
    function add(place, options) {
        const button = { ...options, place, patches: [] };
        buttons.add(button);
        return Object.assign(() => buttons.delete(button), {
            update(patch) {
                button.patches.push(patch);
                Object.assign(button, patch);
            }
        });
    }
    const host = {
        ui,
        ...(storage && { storage: {
            get: key => storage.get(key),
            set(key, value) {
                if (refuseWrites) throw new Error("storage failure");
                storage.set(key, value);
            }
        } }),
        settings: {
            define(definitions) {
                schema = definitions;
                const { compactModeLayout } = definitions;
                assert.equal(compactModeLayout.default, "expanded");
                update = compactModeLayout.onChange;
                return values;
            }
        },
        onAccountSwitch(handler) { accountCallbacks.push(handler); },
        onUnload(handler) { unloadCallbacks.push(handler); }
    };
    const currentPageButtons = () => page.options?.sections.flatMap(section => section.buttons ?? []);
    return {
        host, buttons, choices, managedPages, notices, currentPageButtons,
        sections: () => page.options?.sections,
        settings: () => schema,
        showBackpack(context = current) {
            page.handle?.revoke();
            [...buttons].find(button => button.label === "Backpack").onPress(context);
            return currentPageButtons();
        },
        setLayout(value) { values.compactModeLayout = value; update(); },
        setPlace(place) { activePlace = place; },
        switchAccount: account => {
            if (account) activePlace = account;
            accountCallbacks.forEach(handler => handler(account?.currentUserId));
        },
        unload: () => unloadCallbacks.forEach(handler => handler())
    };
}

test("only managed buttons collapse and return with their latest state", async () => {
    const environment = fixture();
    const { host, buttons, choices, showBackpack } = environment;
    const compact = registerCompactMode(host);
    assert.ok(compact);
    const pressed = [];
    const composer = compact.ui.addComposerButton({ icon: "first", label: "Signature", tint: 0xff123456, onPress: pressed.push.bind(pressed) });
    compact.ui.addHeaderButton({ icon: "header", label: "En-tête", onPress() { } });
    const account = compact.ui.addAccountButton({ icon: "account", label: "Compte", onPress() { } });
    host.ui.addHeaderButton({ icon: "independent", label: "Autre outil", onPress() { } });
    registerBackpack(host, [compact.module]);
    compact.refresh();
    assert.deepEqual([...buttons].map(button => button.label), ["Signature", "En-tête", "Compte", "Autre outil", "Backpack"]);
    composer.update({ label: "Signature active" });
    const oldComposer = [...buttons][0];
    assert.deepEqual(oldComposer.patches, [{ label: "Signature active" }]);

    showBackpack()[0].onPress();
    assert.deepEqual([...buttons].map(button => button.label), ["Autre outil", "Backpack"]);
    assert.deepEqual(environment.currentPageButtons().map(button => button.label), [
        "Afficher les boutons séparément", "Ouvrir les actions regroupées"
    ]);
    oldComposer.onPress(current);
    assert.deepEqual(pressed, []);
    composer.update({ icon: "changed", tint: null });
    account();
    showBackpack()[1].onPress();
    assert.deepEqual(choices[0].options.options, ["Signature active", "En-tête"]);
    choices[0].resolve(0);
    await setImmediate();
    assert.deepEqual(pressed, [current]);

    showBackpack()[0].onPress();
    assert.deepEqual([...buttons].map(button => button.label), ["Autre outil", "Backpack", "Signature active", "En-tête"]);
    const restoredComposer = [...buttons][2];
    assert.equal(restoredComposer.icon, "changed");
    assert.equal("tint" in restoredComposer, false);
    assert.equal(restoredComposer.place, "composer");
    composer();
    environment.unload();
    assert.deepEqual([...buttons].map(button => button.label), ["Autre outil", "Backpack"]);
    assert.equal(environment.currentPageButtons(), undefined);
});

test("restores the saved layout and invalidates obsolete chooser actions", async () => {
    const environment = fixture("compact");
    const { host, choices, buttons, showBackpack } = environment;
    const compact = registerCompactMode(host);
    registerBackpack(host, [compact.module]);
    compact.refresh();
    let pressed = 0;
    const addAction = () => compact.ui.addComposerButton({ icon: "action", label: "Action", onPress() { pressed++; } });
    const removeAction = addAction();
    assert.deepEqual([...buttons].map(button => button.label), ["Backpack"]);

    const staleButtons = showBackpack();
    staleButtons[1].onPress();
    environment.switchAccount();
    staleButtons[0].onPress();
    choices[0].resolve(0);
    await setImmediate();
    assert.equal(pressed, 0);

    const updatedButtons = showBackpack({ ...current, currentUserId: "345678901234567890" });
    updatedButtons[1].onPress();
    removeAction();
    addAction();
    choices[1].resolve(0);
    await setImmediate();
    assert.equal(pressed, 0);

    updatedButtons[1].onPress();
    environment.setLayout("expanded");
    environment.setLayout("compact");
    choices[2].resolve(0);
    await setImmediate();
    assert.equal(pressed, 0);

    updatedButtons[1].onPress();
    environment.unload();
    choices[3].resolve(0);
    await setImmediate();
    assert.equal(pressed, 0);
});

test("does not register settings without the public chooser", () => {
    const { host } = fixture();
    assert.equal(registerCompactMode({ ...host, ui: { addComposerButton: host.ui.addComposerButton } }), undefined);
});

function installPacked(compact, id, label, onPress = () => { }) {
    return compact.ui.addComposerButton({ icon: id, label, backpackId: id, backpackLabel: id, onPress });
}

function manageButton(environment, name) {
    const { sections } = environment.managedPages.at(-1).options;
    const found = sections.flatMap(section => section.buttons ?? []).find(button => button.label === name);
    assert.ok(found, name);
    return found;
}

test("native settings range selected composer buttons and Backpack runs their real scoped callbacks", async () => {
    const storage = new Map();
    const env = fixture("expanded", { storage });
    const compact = registerCompactMode(env.host);
    const counts = [];
    compact.subscribePackedCount(count => counts.push(count));
    const pressed = [];
    const signature = installPacked(compact, "Signature", "Activer la signature", context => pressed.push(context));
    installPacked(compact, "TalkInReverse", "Inverser le texte");
    compact.ui.addHeaderButton({ backpackId: "Header", label: "En-tête", icon: "header", onPress() { } });
    registerBackpack(env.host, [compact.module]);
    compact.refresh();
    const labels = () => [...env.buttons].map(button => button.label);
    const old = [...env.buttons][0];
    assert.equal("backpackId" in old, false);
    assert.equal("backpackLabel" in old, false);
    old.onPress(minimalContext);
    assert.deepEqual(pressed.splice(0), [current]);
    old.onPress(second);
    assert.deepEqual(pressed, []);
    assert.equal(env.settings().compactModeManageComposerButtons.title, "Ranger les boutons du composeur");

    env.setPlace({ currentUserId: current.currentUserId, channelId: null });
    env.settings().compactModeManageComposerButtons.onPress();
    const stale = manageButton(env, "Ranger dans Backpack : Signature");
    stale.onPress();
    assert.ok(env.managedPages[0].revoked);
    stale.onPress();
    old.onPress(minimalContext);
    assert.deepEqual(pressed, []);
    assert.deepEqual(labels(), ["Inverser le texte", "En-tête", "Backpack"]);
    assert.deepEqual(storage.get(storageKey(current.currentUserId)), ["Signature"]);
    assert.deepEqual(counts, [0, 1]);
    env.managedPages.at(-1).options.onClose();

    env.setPlace(current);
    signature.update({ label: "Signature active" });
    const backpack = env.showBackpack(minimalContext);
    assert.deepEqual(backpack.map(button => button.label), [
        "Signature active", "Regrouper les boutons", "Ranger les boutons du composeur"
    ]);
    await backpack[0].onPress();
    assert.deepEqual(pressed, [current]);
    assert.equal(env.choices.length, 0);

    backpack[2].onPress();
    manageButton(env, "Remettre dans le composeur : Signature").onPress();
    env.managedPages.at(-1).options.onClose();
    assert.deepEqual(env.currentPageButtons().map(button => button.label), [
        "Regrouper les boutons", "Ranger les boutons du composeur"
    ]);
    assert.deepEqual(labels(), ["Inverser le texte", "En-tête", "Backpack", "Signature active"]);
    assert.deepEqual(storage.get(storageKey(current.currentUserId)), []);
    assert.deepEqual(counts, [0, 1, 0]);
});

test("packing survives a reload, stays local per account and rejects obsolete pages", async () => {
    const storage = new Map([
        [storageKey(current.currentUserId), ["Signature"]],
        [storageKey(second.currentUserId), ["TalkInReverse"]]
    ]);
    const env = fixture("expanded", { storage });
    const compact = registerCompactMode(env.host);
    const launched = [];
    const signature = installPacked(compact, "Signature", "Signature", context => launched.push(context.currentUserId));
    const reverse = installPacked(compact, "TalkInReverse", "Inverser", context => launched.push(context.currentUserId));
    registerBackpack(env.host, [compact.module]);
    compact.refresh();
    const counts = [];
    const removeCount = compact.subscribePackedCount(count => counts.push(count));
    const old = env.showBackpack(minimalContext);
    env.settings().compactModeManageComposerButtons.onPress();
    const stale = manageButton(env, "Remettre dans le composeur : Signature");
    env.switchAccount(second);
    assert.ok(env.managedPages[0].revoked);
    stale.onPress();
    await old[0].onPress();
    assert.deepEqual(launched, []);
    assert.deepEqual([...env.buttons].map(button => button.label), ["Backpack", "Signature"]);

    const currentButtons = env.showBackpack(minimalContext);
    assert.equal(currentButtons[0].label, "Inverser");
    env.setPlace({ ...second, channelId: "456789012345678901" });
    await currentButtons[0].onPress();
    assert.deepEqual(launched, []);
    assert.deepEqual(env.showBackpack(current).map(button => button.label), [
        "Regrouper les boutons", "Ranger les boutons du composeur"
    ]);
    env.setPlace(second);
    await env.showBackpack(minimalContext)[0].onPress();
    assert.deepEqual(launched, [second.currentUserId]);
    reverse();
    assert.deepEqual(counts, [1, 0]);
    removeCount();
    env.switchAccount(current);
    signature();
    assert.deepEqual(counts, [1, 0]);
    assert.deepEqual(storage.get(storageKey(current.currentUserId)), ["Signature"]);
    assert.deepEqual(storage.get(storageKey(second.currentUserId)), ["TalkInReverse"]);
});

test("the legacy compact group still controls header and account buttons without duplicating packed composer actions", async () => {
    const storage = new Map([[storageKey(current.currentUserId), ["Signature"]]]);
    const env = fixture("compact", { storage });
    const compact = registerCompactMode(env.host);
    compact.refresh();
    const launched = [];
    installPacked(compact, "Signature", "Signature", () => launched.push("signature"));
    installPacked(compact, "TalkInReverse", "Inverser", () => launched.push("reverse"));
    compact.ui.addHeaderButton({ label: "En-tête", icon: "header", onPress: () => launched.push("header") });
    compact.ui.addAccountButton({ label: "Compte", icon: "account", onPress: () => launched.push("account") });
    registerBackpack(env.host, [compact.module]);
    assert.deepEqual([...env.buttons].map(button => button.label), ["Backpack"]);
    const actions = env.showBackpack(minimalContext);
    assert.deepEqual(actions.map(action => action.label), [
        "Signature", "Afficher les boutons séparément", "Ranger les boutons du composeur", "Ouvrir les actions regroupées"
    ]);
    actions[0].onPress();
    actions[3].onPress();
    assert.deepEqual(env.choices[0].options.options, ["Inverser", "En-tête", "Compte"]);
    env.choices[0].resolve(2);
    await setImmediate();
    assert.deepEqual(launched, ["signature", "account"]);
    env.setLayout("expanded");
    assert.deepEqual([...env.buttons].map(button => button.label), ["Backpack", "Inverser", "En-tête", "Compte"]);
});

test("the native Backpack starts with the packed buttons in packing order, with native icons and no duplicate actions", async () => {
    const storage = new Map([[storageKey(current.currentUserId), ["TalkInReverse", "Signature"]]]);
    const env = fixture("expanded", { storage });
    const compact = registerCompactMode(env.host);
    const launched = [];
    installPacked(compact, "Signature", "Signature", place => launched.push(["signature", place.channelId]));
    compact.ui.addComposerButton({
        backpackId: "TalkInReverse", label: "Inverser", icon: "res://ic_mana_arrow_left",
        onPress: place => launched.push(["reverse", place.channelId])
    });
    registerBackpack(env.host, [compact.module, { title: "Autres options", buttons: [{ label: "Autre", onPress() { } }] }]);
    compact.refresh();
    const all = env.showBackpack(minimalContext);
    const packed = env.sections()[0];
    assert.equal(packed.title, "Boutons rangés");
    assert.deepEqual(packed.buttons.map(({ label, icon }) => [label, icon]), [
        ["Inverser", "res://ic_mana_arrow_left"], ["Signature", undefined]
    ]);
    assert.deepEqual(all.map(({ label }) => label), [
        "Inverser", "Signature", "Regrouper les boutons", "Ranger les boutons du composeur", "Autre"
    ]);
    assert.ok(packed.buttons.every(button => !Object.hasOwn(button, "packed")));
    await packed.buttons[0].onPress();
    await packed.buttons[1].onPress();
    assert.deepEqual(launched, [["reverse", current.channelId], ["signature", current.channelId]]);
});

test("an open Backpack refreshes a packed action when its label or icon changes elsewhere", async () => {
    const storage = new Map([[storageKey(current.currentUserId), ["Signature"]]]);
    const env = fixture("expanded", { storage });
    const compact = registerCompactMode(env.host);
    let presses = 0;
    const initialIcon = "res://ic_mana_plus";
    const nextIcon = "res://ic_mana_arrow_left";
    const action = compact.ui.addComposerButton({
        backpackId: "Signature", icon: initialIcon, label: "Activer la signature",
        onPress() { presses++; }
    });
    registerBackpack(env.host, [compact.module]);
    compact.refresh();

    const [old] = env.showBackpack(minimalContext);
    action.update({ label: "Mettre la signature en pause" });
    action.update({ icon: nextIcon });
    await old.onPress();
    assert.equal(presses, 0);
    const [fresh] = env.currentPageButtons();
    assert.equal(fresh.label, "Mettre la signature en pause");
    assert.equal(fresh.icon, nextIcon);
    await fresh.onPress();
    assert.equal(presses, 1);

    action();
    await setImmediate();
    assert.ok(env.currentPageButtons().every(button => button.label !== fresh.label));
    await fresh.onPress();
    assert.equal(presses, 1);
});

test("malformed or failed local storage does not hide a button", () => {
    const malformed = new Map([[storageKey(current.currentUserId), ["Signature", "Signature"]]]);
    const invalid = fixture("expanded", { storage: malformed });
    const compact = registerCompactMode(invalid.host);
    compact.refresh();
    installPacked(compact, "Signature", "Signature");
    invalid.settings().compactModeManageComposerButtons.onPress();
    assert.ok(invalid.managedPages[0].options.sections.some(section => section.text?.startsWith("Impossible de lire")));
    assert.equal(invalid.buttons.size, 1);
    assert.deepEqual(malformed.get(storageKey(current.currentUserId)), ["Signature", "Signature"]);

    const storage = new Map();
    const failing = fixture("expanded", { storage, refuseWrites: true });
    const tools = registerCompactMode(failing.host);
    installPacked(tools, "Signature", "Signature");
    failing.settings().compactModeManageComposerButtons.onPress();
    manageButton(failing, "Ranger dans Backpack : Signature").onPress();
    assert.equal(failing.buttons.size, 1);
    assert.equal(storage.size, 0);
    assert.deepEqual(failing.notices, ["Impossible d’enregistrer le rangement de Backpack."]);
});

test("hiding the composer revokes its packing management without disabling the settings entry", () => {
    const storage = new Map();
    const env = fixture("expanded", { storage });
    const compact = registerCompactMode(env.host);
    installPacked(compact, "Signature", "Signature");
    registerBackpack(env.host, [compact.module]);
    env.showBackpack(minimalContext)[1].onPress();
    const stale = manageButton(env, "Ranger dans Backpack : Signature");
    compact.invalidateContext();
    assert.ok(env.managedPages[0].revoked);
    stale.onPress();
    assert.equal(storage.size, 0);

    env.settings().compactModeManageComposerButtons.onPress();
    compact.invalidateContext();
    assert.equal(env.managedPages[1].revoked, false);
    manageButton(env, "Ranger dans Backpack : Signature").onPress();
    assert.deepEqual(storage.get(storageKey(current.currentUserId)), ["Signature"]);
    env.unload();
    assert.ok(env.managedPages.at(-1).revoked);
});
