/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { commandPaletteActions, registerCommandPalette } from "../command-palette.mts";

const account = "123456789012345678";
const other = "223456789012345678";

function fixture({ enabled = false, shortcut = true } = {}) {
    let descriptor, changedAccount, unload, actor = account, allowed = true, removed = 0;
    const pages = [], shortcuts = [], calls = [], notices = [];
    const button = (title, id) => ({ type: "button", title, onPress() { calls.push(id); } });
    const definitions = {
        commandPaletteCalculatorOpen: button("Ouvrir la calculatrice", "calc"),
        midnightcordPlugins: button("Plugins Midnightcord", "plugins"),
        midnightcordCloud: button("Cloud Midnightcord", "cloud"),
        moreCommandsOpen: { type: "switch", title: "Hidden switch" },
        unknown: button("Unknown command", "unknown")
    };
    const settings = { commandPaletteShortcut: true };
    const host = {
        settings: { define(schema) { descriptor = schema; return settings; } },
        onAccountSwitch(fn) { changedAccount = fn; },
        onUnload(fn) { unload = fn; },
        ui: {
            supportsRevocablePageInput: true,
            supportsRevocablePageOnClose: true,
            currentPlace() { return { currentUserId: actor }; },
            toast(text) { notices.push(text); },
            ...(shortcut && { addShortcut(spec) { shortcuts.push(spec); return () => { removed++; }; } }),
            openRevocablePage(options) {
                const shown = { ...options, revoked: false };
                pages.push(shown);
                return { revoke() { if (!shown.revoked) { shown.revoked = true; options.onClose(); } } };
            }
        }
    };
    const palette = registerCommandPalette(host, () => enabled, () => commandPaletteActions(definitions), () => allowed);
    return {
        palette, descriptor, pages, shortcuts, calls, notices, unload, get removed() { return removed; },
        get page() { return pages.at(-1); },
        launch() { descriptor.commandPaletteOpen.onPress(); },
        enable(next) { enabled = next; palette.refresh(); },
        hidden(next) { allowed = !next; palette.refresh(); },
        switchTo(next) { actor = next; changedAccount(next); },
        shortcutEnabled(next) { settings.commandPaletteShortcut = next; descriptor.commandPaletteShortcut.onChange(); }
    };
}

test("searches only registered Midnightcord launcher actions and opens the selected native view", () => {
    const f = fixture({ enabled: true });
    f.launch();
    assert.deepEqual(f.page.sections[1].buttons.map(button => button.label), [
        "Ouvrir la calculatrice", "Plugins Midnightcord", "Cloud Midnightcord"
    ]);
    const first = f.page;
    f.page.sections[0].onSubmit("réglages");
    assert.equal(first.revoked, true);
    assert.deepEqual(f.page.sections[1].buttons.map(button => button.label), ["Plugins Midnightcord"]);
    f.page.sections[1].buttons[0].onPress();
    assert.equal(f.page.revoked, true);
    assert.deepEqual(f.calls, ["plugins"]);
    f.launch();
    f.page.sections[0].onSubmit("Unknown command");
    assert.equal(f.page.sections[1].type, "text");
    assert.deepEqual(f.calls, ["plugins"]);
});

test("releases the shortcut and rejects stale results across account changes and stealth mode", () => {
    const f = fixture();
    f.launch();
    assert.equal(f.pages.length, 0);
    assert.deepEqual(f.shortcuts, []);
    f.enable(true);
    assert.deepEqual({ ...f.shortcuts[0], run: undefined }, { key: "p", ctrl: true, shift: true, run: undefined });
    f.shortcuts[0].run();
    const old = f.page;
    f.switchTo(other);
    f.switchTo(account);
    assert.equal(old.revoked, true);
    old.sections[0].onSubmit("cloud");
    old.sections[1].buttons[0].onPress();
    assert.deepEqual(f.calls, []);
    f.shortcuts[0].run();
    const current = f.page;
    f.hidden(true);
    assert.equal(current.revoked, true);
    assert.equal(f.removed, 1);
    f.shortcuts[0].run();
    assert.equal(f.page, current);
    f.hidden(false);
    assert.equal(f.shortcuts.length, 2);
    f.shortcuts[1].run();
    assert.equal(f.page.revoked, false);
    f.shortcuts[1].run();
    assert.equal(f.page.revoked, true);
    f.shortcutEnabled(false);
    assert.equal(f.removed, 2);
    f.unload();
    f.launch();
    assert.equal(f.shortcuts.length, 2);
});

test("settings can open the palette when native input exists without shortcut support", () => {
    const f = fixture({ enabled: true, shortcut: false });
    f.launch();
    assert.equal(f.page.title, "Palette de commandes");
    assert.equal(f.descriptor.commandPaletteShortcut, undefined);
});
