/* SPDX-License-Identifier: GPL-3.0-or-later */
import assert from "node:assert/strict";
import { test } from "node:test";

import { commandPaletteActions } from "../command-palette.mts";
import preferences from "../preferences.ts";
import { registerToolbox } from "../toolbox.mts";

function fixture(themes) {
    const place = { currentUserId: "123456789012345679", channelId: "323456789012345678" };
    const calls = [], pages = [], headers = [];
    let visible = true, schema, switchAccount, unload;
    const values = {};
    const action = title => ({ type: "button", title, onPress() { calls.push(title); } });
    const definitions = { midnightcordPlugins: action("Plugins"), midnightcordCloud: action("Cloud"), privateAction: action("Autre") };
    const tool = registerToolbox({
        themes,
        ui: {
            supportsRevocablePageOnClose: true,
            currentPlace: () => ({ ...place }),
            addHeaderButton(spec) {
                headers.push(spec);
                return () => { headers.splice(headers.indexOf(spec), 1); };
            },
            openRevocablePage(spec) {
                const shown = { buttons: spec.sections[0].buttons, closed: false };
                pages.push(shown);
                return { revoke() { shown.closed = true; spec.onClose(); } };
            }
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; },
        settings: { define(spec) {
            schema = spec;
            for (const [k,v] of Object.entries(spec)) values[k] = v.default;
            return values;
        } }
    }, {}, allow => commandPaletteActions(definitions, allow), () => visible);
    tool.refresh();
    return {
        headers, calls, place, pages, unload, switchAccount, definitions,
        set(k, value) { values[k] = value; schema[k].onChange(); },
        hide(value) { visible = !value; tool.refresh(); },
        open() { headers[0].onPress({ ...place }); return pages.at(-1); }
    };
}

test("the Classic theme menu exposes the installed editor, catalogue and desktop actions once", async () => {
    const calls = [];
    let supported = true;
    const f = fixture({ supported: () => supported, openThemesDir() { calls.push("folder"); }, reload() { calls.push("reload"); return true; } });
    f.set("toolboxEnabled", true);
    f.set("toolboxShowPluginMenu", false);
    f.definitions.themeLibraryOnline = { type: "button", title: "Catalogue", onPress() { calls.push("catalogue"); } };
    f.definitions.quickCssEditor = { type: "button", title: "Modifier le QuickCSS", onPress() { calls.push("editor"); } };
    for (const label of ["Catalogue", "Modifier le QuickCSS", "Ouvrir le dossier des thèmes", "Recharger le thème actif"]) {
        const entry = f.open().buttons.find(action => action.label === label);
        await entry.onPress();
        await entry.onPress();
    }
    assert.deepEqual(calls, ["catalogue", "editor", "folder", "reload"]);
    const previous = f.open().buttons.at(-1);
    supported = false;
    await previous.onPress();
    assert.equal(calls.length, 4);
    assert.deepEqual(f.open().buttons.map(action => action.label), ["Cloud", "Catalogue", "Modifier le QuickCSS"]);
});

test("the header button is optional and opens only the available quick actions", () => {
    const f = fixture();
    assert.equal(f.headers.length, 0);
    f.set("toolboxEnabled", true);
    f.set("toolboxEnabled", true);
    assert.equal(f.headers.length, 1);
    const page = f.open();
    assert.deepEqual(page.buttons.map(b => b.label), ["Plugins", "Cloud"]);
    f.set("toolboxShowPluginMenu", false);
    assert.ok(page.closed);
    page.buttons[0].onPress();
    const next = f.open();
    assert.deepEqual(next.buttons.map(b => b.label), ["Cloud"]);
    next.buttons[0].onPress();
    next.buttons[0].onPress();
    assert.ok(next.closed);
    assert.deepEqual(f.calls, ["Cloud"]);
    delete f.definitions.midnightcordCloud;
    const count = f.pages.length;
    f.open();
    assert.equal(f.pages.length, count);
});

test("stealth, disabling, changing accounts, navigating and unloading invalidate queued actions", () => {
    for (const mutate of [f => f.hide(true), f => f.set("toolboxEnabled", false), f => f.switchAccount(null),
        f => { f.place.channelId = "623456789012345678"; }, f => f.unload()]) {
        const f = fixture();
        f.set("toolboxEnabled", true);
        const page = f.open();
        mutate(f);
        page.buttons[0].onPress();
        assert.equal(page.closed, true);
        assert.deepEqual(f.calls, []);
    }
});

test("legacy toolbox preferences resolve to one module, preferring explicit VencordToolbox settings", () => {
    const legacy = { enabled: true, showPluginMenu: false };
    const read = plugins => preferences.readSunbirdPreferencesFromObject({ plugins });
    assert.deepEqual(read({ EquicordToolbox: legacy }).VencordToolbox, legacy);
    assert.deepEqual(read({ VencordToolbox: { enabled: false }, EquicordToolbox: legacy }).VencordToolbox, { enabled: false });
});
