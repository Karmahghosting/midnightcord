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

function fixture(initialLayout = "expanded") {
    const buttons = new Set();
    const choices = [];
    const page = {};
    const values = { compactModeLayout: initialLayout };
    let update;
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
        }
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
        settings: {
            define({ compactModeLayout }) {
                assert.equal(compactModeLayout.default, "expanded");
                update = compactModeLayout.onChange;
                return values;
            }
        },
        onAccountSwitch(handler) { accountCallbacks.push(handler); },
        onUnload(handler) { unloadCallbacks.push(handler); }
    };
    const currentPageButtons = () => page.options?.sections.find(section => section.type === "buttons")?.buttons;
    return {
        host, buttons, choices, currentPageButtons,
        showBackpack(context = current) {
            [...buttons].find(button => button.label === "Backpack").onPress(context);
            return currentPageButtons();
        },
        setLayout(value) { values.compactModeLayout = value; update(); },
        switchAccount: () => accountCallbacks.forEach(handler => handler()),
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
