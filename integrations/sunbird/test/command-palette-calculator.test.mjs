/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerCommandPaletteCalculator } from "../command-palette-calculator.mts";

function fixture(defaults, { clipboardFails = false } = {}) {
    let activeCommand;
    let settingsDefinition;
    let cleanup;
    let registrations = 0;
    const copied = [];
    const replies = [];
    const settings = { commandPaletteCalculatorEnabled: false };
    const host = {
        settings: {
            define({ commandPaletteCalculatorEnabled: spec }) {
                settingsDefinition = spec;
                settings.commandPaletteCalculatorEnabled = spec.default;
                return settings;
            }
        },
        commands: {
            register(command) {
                assert.equal(activeCommand, undefined);
                activeCommand = command;
                registrations++;
                return () => { activeCommand = undefined; };
            }
        },
        ui: {
            copy(text) {
                if (clipboardFails) throw new Error("clipboard temporarily unavailable");
                copied.push(text);
            }
        },
        onUnload(handler) { cleanup = handler; }
    };
    const module = registerCommandPaletteCalculator(host, defaults);
    return {
        module, copied, replies,
        get activeCommand() { return activeCommand; },
        get registrations() { return registrations; },
        set(value) {
            settings.commandPaletteCalculatorEnabled = value;
            settingsDefinition.onChange();
        },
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
