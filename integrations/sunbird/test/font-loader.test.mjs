/*
 * Midnightcord port of the FontLoader plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerFontLoader } from "../font-loader.mts";

function fixture(initial = {}) {
    const calls = [];
    const toasts = [];
    const commands = [];
    let theme = null;
    let schema;
    let unload;
    let supported = true;
    const settings = { ...initial };
    const host = {
        fonts: {
            supported: () => supported,
            list: () => ["Aptos", "JetBrains Mono", "Aptos", "", "bad\0family"],
            set(selection) { calls.push(selection); theme = { owner: "Midnightcord", ...selection }; },
            clear: () => assert.fail("global font clear must never be used")
        },
        settings: {
            define(definitions) {
                schema = definitions;
                for (const [key, spec] of Object.entries(definitions)) settings[key] ??= spec.default;
                return settings;
            }
        },
        commands: { register: command => commands.push(command) },
        ui: { toast: message => toasts.push(message) },
        onUnload: cleanup => { unload = cleanup; }
    };
    return {
        host, settings, calls, toasts, commands,
        get schema() { return schema; },
        get theme() { return theme; },
        set theme(value) { theme = value; },
        set supported(value) { supported = value; },
        unload: () => unload()
    };
}

test("registers real installed families and applies saved values only after settings are ready", () => {
    const config = fixture({ fontLoaderMain: "Aptos", fontLoaderMono: "JetBrains Mono" });
    const module = registerFontLoader(config.host, { enabled: true });
    assert.match(module.title, /installées/);
    assert.deepEqual(config.schema.fontLoaderMain.options.map(option => option.value), ["", "Aptos", "JetBrains Mono"]);
    assert.equal(config.schema.fontLoaderEnabled.default, true);
    assert.deepEqual(config.calls, []);
    module.refresh();
    module.refresh();
    assert.deepEqual(config.calls, [{ main: "Aptos", mono: "JetBrains Mono" }]);

    config.settings.fontLoaderMain = "";
    config.schema.fontLoaderMain.onChange();
    assert.deepEqual(config.calls[1], { mono: "JetBrains Mono" });
});

test("defaults to opt-in and ignores invalid or unavailable fonts", () => {
    const config = fixture({ fontLoaderMain: "Aptos" });
    const module = registerFontLoader(config.host);
    module.refresh();
    assert.deepEqual(config.calls, []);
    config.settings.fontLoaderEnabled = true;
    config.settings.fontLoaderMain = "https://example.test/fonts.css";
    module.refresh();
    assert.deepEqual(config.calls, []);
    config.settings.fontLoaderMain = "Aptos";
    config.supported = false;
    module.refresh();
    assert.deepEqual(config.calls, []);
});

test("reset and unload preserve a selection owned by another plugin", () => {
    const config = fixture({ fontLoaderMain: "Aptos", fontLoaderMono: "JetBrains Mono", anotherSetting: true });
    const module = registerFontLoader(config.host, { enabled: true });
    module.refresh();
    config.theme = { owner: "another plugin", main: "Other Font" };
    const replies = [];
    config.commands[0].execute("", { reply: message => replies.push(message) });
    assert.equal(config.settings.fontLoaderMain, "");
    assert.equal(config.settings.fontLoaderMono, "");
    assert.equal(config.settings.anotherSetting, true);
    assert.match(replies[0], /Recharge Midnightcord/);
    module.refresh();
    config.settings.fontLoaderMain = "Aptos";
    config.unload();
    module.refresh();
    assert.deepEqual(config.theme, { owner: "another plugin", main: "Other Font" });
    assert.equal(config.calls.length, 1);
});

test("does not register settings or commands on an unsupported host", () => {
    const config = fixture();
    config.supported = false;
    assert.equal(registerFontLoader(config.host), undefined);
    assert.equal(config.schema, undefined);
    assert.deepEqual(config.commands, []);
});

test("font discovery and application failures stay local to the adapter", () => {
    for (const method of ["supported", "list"]) {
        const config = fixture();
        config.host.fonts[method] = () => { throw new Error("display unavailable"); };
        assert.equal(registerFontLoader(config.host), undefined);
        assert.equal(config.schema, undefined);
    }

    const config = fixture({ fontLoaderMain: "Aptos" });
    const set = config.host.fonts.set;
    config.host.fonts.set = () => { throw new Error("display unavailable"); };
    const module = registerFontLoader(config.host, { enabled: true });
    assert.doesNotThrow(() => module.refresh());
    assert.match(config.toasts[0], /pas pu appliquer/);
    config.host.ui.toast = () => { throw new Error("display unavailable"); };
    assert.doesNotThrow(() => module.refresh());
    config.host.fonts.set = set;
    module.refresh();
    assert.deepEqual(config.calls, [{ main: "Aptos" }]);
});
