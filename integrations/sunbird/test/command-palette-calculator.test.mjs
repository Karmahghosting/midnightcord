/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerCommandPaletteCalculator } from "../command-palette-calculator.mts";

const firstAccount = "123456789012345678";
const secondAccount = "223456789012345678";

function fixture(defaults, { clipboardFails = false, native = false, commands = true } = {}) {
    let activeCommand;
    let settingsDefinition;
    let cleanup;
    let accountSwitch;
    let currentUserId = firstAccount;
    let registrations = 0;
    const copied = [];
    const replies = [];
    const notices = [];
    const pages = [];
    const settings = { commandPaletteCalculatorEnabled: false };
    const host = {
        settings: {
            define(spec) {
                settingsDefinition = spec;
                settings.commandPaletteCalculatorEnabled = spec.commandPaletteCalculatorEnabled.default;
                return settings;
            }
        },
        commands: commands ? {
            register(command) {
                assert.equal(activeCommand, undefined);
                activeCommand = command;
                registrations++;
                return () => { activeCommand = undefined; };
            }
        } : undefined,
        ui: {
            copy(text) {
                if (clipboardFails) throw new Error("clipboard temporarily unavailable");
                copied.push(text);
            },
            ...(native && {
                currentPlace: () => ({ currentUserId }),
                supportsRevocablePageInput: true,
                openRevocablePage(spec) {
                    const page = { ...spec, revoked: false, revoke() { this.revoked = true; } };
                    pages.push(page);
                    return page;
                },
                toast(text) { notices.push(text); }
            })
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { cleanup = handler; }
    };
    const module = registerCommandPaletteCalculator(host, defaults);
    return {
        module, copied, replies, pages, notices,
        get activeCommand() { return activeCommand; },
        get registrations() { return registrations; },
        get launcher() { return settingsDefinition?.commandPaletteCalculatorOpen; },
        set(value) {
            settings.commandPaletteCalculatorEnabled = value;
            settingsDefinition.commandPaletteCalculatorEnabled.onChange();
        },
        account(id) { currentUserId = id; },
        signalSwitch(id) { accountSwitch(id); },
        unload() { cleanup(); },
        execute(expression, copier) {
            return activeCommand.execute("ignored raw args", {
                options: { expression, copier },
                reply(text) { replies.push(text); return ""; }
            });
        }
    };
}

test("the native calculator is opt-in and unregisters on disable or unload", () => {
    const tool = fixture();
    tool.module.refresh();
    assert.equal(tool.activeCommand, undefined);
    tool.set(true);
    tool.module.refresh();
    assert.equal(tool.registrations, 1);
    assert.equal(tool.activeCommand.name, "midnightcord-calcul");
    const { execute } = tool.activeCommand;
    tool.set(false);
    assert.equal(tool.activeCommand, undefined);
    assert.equal(execute("", { options: { expression: "1+2", copier: true }, reply() { assert.fail(); } }), undefined);
    tool.set(true);
    tool.unload();
    assert.equal(tool.activeCommand, undefined);
    tool.set(true);
    assert.equal(tool.registrations, 2);
    assert.equal(registerCommandPaletteCalculator({ ui: { copy() {} } }), undefined);
});

test("uses the original evaluator with a local-only reply and copies only an explicit request", () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    assert.equal(tool.execute("sqrt(81) + 2"), undefined);
    assert.equal(tool.replies.at(-1), "Résultat 11");
    assert.deepEqual(tool.copied, []);
    assert.equal(tool.execute("120 + 10%", true), undefined);
    assert.equal(tool.replies.at(-1), "Résultat 132 copié.");
    assert.deepEqual(tool.copied, ["132"]);
    assert.equal(tool.execute("1,000 + 2", "true"), undefined);
    assert.equal(tool.replies.at(-1), "Résultat 1002");
    assert.deepEqual(tool.copied, ["132"]);
});

test("rejects ambiguous comma decimals, inherited names, invalid equations, and oversized input", () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    for (const expression of ["1,5 + 2", "0,500 + 1", "constructor ^ 0", "1/0", "5 + TOKEN", "(".repeat(256) + "3 + 2"]) {
        assert.equal(tool.execute(expression, true), undefined);
        assert.equal(tool.replies.at(-1), "Entre un calcul valide et utilise un point pour les décimales.");
    }
    assert.deepEqual(tool.copied, []);
    assert.equal(tool.activeCommand.options[0].maxLength, 256);
});

test("a failed clipboard copy still displays the result locally", () => {
    const tool = fixture({ enabled: true }, { clipboardFails: true });
    tool.module.refresh();
    assert.equal(tool.execute("2^3", true), undefined);
    assert.equal(tool.replies.at(-1), "Résultat 8. La copie a échoué.");
    assert.deepEqual(tool.copied, []);
});

const field = page => page.sections.find(section => section.type === "input");
const text = page => page.sections.find(section => section.type === "text")?.text;
const copy = page => page.sections.find(section => section.type === "buttons")?.buttons[0];

test("the native settings and Backpack share one calculator without needing commands", () => {
    const tool = fixture({}, { native: true, commands: false });
    tool.module.refresh();
    assert.equal(tool.activeCommand, undefined);
    assert.equal(tool.launcher.type, "button");
    assert.deepEqual(tool.module.buttons, []);
    tool.launcher.onPress();
    assert.equal(tool.pages.length, 0);
    assert.match(tool.notices.at(-1), /Active la calculatrice/);
    tool.set(true);
    assert.equal(tool.module.buttons[0].onPress, tool.launcher.onPress);
    tool.module.buttons[0].onPress();
    const editor = tool.pages.at(-1);
    assert.equal(field(editor).maxLength, 256);
    assert.equal(copy(editor), undefined);

    field(editor).onSubmit("120 + 10%");
    const result = tool.pages.at(-1);
    assert.equal(editor.revoked, true);
    assert.equal(field(result).initial, "120 + 10%");
    assert.equal(text(result), "Résultat 132");
    assert.deepEqual(tool.copied, []);
    field(editor).onSubmit("1+2");
    assert.equal(tool.pages.at(-1), result);
    copy(result).onPress();
    assert.deepEqual(tool.copied, ["132"]);
    assert.equal(tool.notices.at(-1), "Résultat copié.");
    assert.deepEqual(tool.replies, []);
});

test("native invalid input removes the old result and never writes to the clipboard", () => {
    const tool = fixture({ enabled: true }, { native: true });
    tool.launcher.onPress();
    field(tool.pages.at(-1)).onSubmit("sqrt(81) + 2");
    const result = tool.pages.at(-1);
    const stale = copy(result);
    for (const invalid of ["1,5 + 2", "constructor ^ 0", "1/0", "2+3\n", "1".repeat(257)]) {
        field(tool.pages.at(-1)).onSubmit(invalid);
        const page = tool.pages.at(-1);
        assert.match(text(page), /Entre un calcul valide/);
        assert.equal(copy(page), undefined);
        stale.onPress();
    }
    assert.deepEqual(tool.copied, []);
});

test("native copy is scoped to the current account and active page", () => {
    const tool = fixture({ enabled: true }, { native: true });
    tool.launcher.onPress();
    field(tool.pages.at(-1)).onSubmit("2^3");
    const previous = tool.pages.at(-1);
    tool.signalSwitch(secondAccount);
    assert.equal(previous.revoked, true);
    copy(previous).onPress();
    tool.launcher.onPress();
    assert.equal(tool.pages.at(-1), previous);
    assert.match(tool.notices.at(-1), /Compte Discord actif indisponible/);

    tool.account(secondAccount);
    tool.launcher.onPress();
    field(tool.pages.at(-1)).onSubmit("2+3");
    const result = tool.pages.at(-1);
    tool.account(firstAccount);
    copy(result).onPress();
    assert.equal(result.revoked, true);
    assert.deepEqual(tool.copied, []);

    tool.account(secondAccount);
    tool.launcher.onPress();
    const disabled = tool.pages.at(-1);
    tool.set(false);
    assert.equal(disabled.revoked, true);
    field(disabled).onSubmit("1+2");
    assert.equal(tool.pages.at(-1), disabled);

    tool.set(true);
    tool.launcher.onPress();
    const unloaded = tool.pages.at(-1);
    tool.unload();
    assert.equal(unloaded.revoked, true);
    field(unloaded).onSubmit("1+2");
    tool.launcher.onPress();
    assert.equal(tool.pages.at(-1), unloaded);
    assert.equal(tool.activeCommand, undefined);
});

test("a native clipboard error leaves the result visible", () => {
    const tool = fixture({ enabled: true }, { native: true, clipboardFails: true });
    tool.launcher.onPress();
    field(tool.pages.at(-1)).onSubmit("2^3");
    copy(tool.pages.at(-1)).onPress();
    assert.equal(text(tool.pages.at(-1)), "Résultat 8");
    assert.deepEqual(tool.copied, []);
    assert.equal(tool.notices.at(-1), "Impossible de copier le résultat.");
});
