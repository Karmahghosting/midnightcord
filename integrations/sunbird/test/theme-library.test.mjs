/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerThemeLibrary } from "../theme-library.mts";

function fixture(initialThemes, { enabled, available = true, cloudThemes } = {}) {
    let themes = initialThemes.slice();
    let option;
    let switchAccount;
    let unload;
    const state = { themeLibraryEnabled: false };
    const applied = [];
    const pages = [];
    const toasts = [];
    let folderOpens = 0;
    const module = registerThemeLibrary({
        settings: {
            define({ themeLibraryEnabled }) {
                option = themeLibraryEnabled;
                state.themeLibraryEnabled = option.default;
                return state;
            }
        },
        themes: {
            supported() { return available; },
            list() { return themes; },
            apply(id) {
                applied.push(id);
                themes = themes.map(theme => ({ ...theme, active: theme.id === id }));
            },
            openThemesDir() { folderOpens++; }
        },
        ui: {
            openPage(options) {
                const page = { options, closed: false, close() { this.closed = true; } };
                pages.push(page);
                return page;
            },
            toast(value) { toasts.push(value); }
        },
        onAccountSwitch(callback) { switchAccount = callback; },
        onUnload(callback) { unload = callback; }
    }, { enabled }, () => cloudThemes);
    return {
        module, state, applied, pages, toasts, switchAccount, unload,
        get folderOpens() { return folderOpens; },
        launch() { module.buttons[0].onPress(); },
        cloudButton() { return module.buttons.find(button => button.label === "Voir mes thèmes Cloud"); },
        changeCloudThemes(next) { cloudThemes = next; },
        toggle(value) {
            state.themeLibraryEnabled = value;
            option.onChange(value);
        },
        replace(next) { themes = next; }
    };
}

function actions(page) {
    return page.options.sections.flatMap(section => section.buttons ?? []);
}

const baseTheme = { id: "nuit.theme.css", name: "Nuit", active: true };
const otherTheme = { id: "aurore.theme.json", name: "Aurore", active: false };

test("Cloud restores only an explicitly chosen installed theme that still belongs to the current backup", () => {
    const sameName = { id: "different.theme.css", name: otherTheme.name, active: false };
    const library = fixture([baseTheme, otherTheme, sameName], {
        enabled: true,
        cloudThemes: [otherTheme.id, "missing.theme.css"]
    });
    library.cloudButton().onPress();
    const first = library.pages.at(-1);
    assert.equal(first.options.title, "Thèmes de la sauvegarde Cloud");
    assert.deepEqual(actions(first).map(button => button.label), ["Activer Aurore"]);
    assert.deepEqual(library.applied, []);

    library.changeCloudThemes([baseTheme.id]);
    actions(first)[0].onPress();
    assert.deepEqual(library.applied, []);
    assert.match(library.toasts.at(-1), /liste des thèmes a changé/);
    library.changeCloudThemes([otherTheme.id]);
    library.cloudButton().onPress();
    actions(library.pages.at(-1))[0].onPress();
    assert.deepEqual(library.applied, [otherTheme.id]);
    library.changeCloudThemes(undefined);
    assert.equal(library.cloudButton(), undefined);
});

test("lists the current supported theme and activates only a user-selected installed item", () => {
    assert.equal(registerThemeLibrary({ ui: {} }), undefined);
    const library = fixture([baseTheme, otherTheme, { id: "../theme.css", name: "Outside" }]);
    assert.equal(library.module.title, "Bibliothèque de thèmes");
    library.launch();
    assert.deepEqual(library.pages, []);
    assert.match(library.toasts[0], /Active la bibliothèque/);
    library.toggle(true);
    library.launch();
    const first = library.pages[0];
    assert.deepEqual(first.options.sections[0], { type: "text", text: "Nuit · Thème actif" });
    assert.deepEqual(actions(first).map(({ label }) => label), ["Activer Aurore"]);
    assert.deepEqual(library.applied, []);
    actions(first)[0].onPress();
    assert.deepEqual(library.applied, [otherTheme.id]);
    assert.equal(first.closed, true);
    assert.deepEqual(library.pages[1].options.sections[0], { type: "text", text: "Aurore · Thème actif" });
    actions(first)[0].onPress();
    assert.deepEqual(library.applied, [otherTheme.id]);
});

test("handles a changed catalogue and keeps the optional folder action explicit", () => {
    const unsupported = fixture([], { enabled: true, available: false });
    unsupported.launch();
    assert.deepEqual(unsupported.pages, []);
    assert.match(unsupported.toasts[0], /ne permet pas/);

    const library = fixture([otherTheme], { enabled: true });
    library.launch();
    library.replace([]);
    actions(library.pages[0])[0].onPress();
    assert.deepEqual(library.applied, []);
    assert.equal(library.folderOpens, 0);
    assert.deepEqual(library.pages[1].options.sections[0], { type: "text", text: "Aucun thème installé dans Sunbird." });
    actions(library.pages[1])[0].onPress();
    assert.equal(library.folderOpens, 1);
});

test("pages the catalogue, distinguishes equal names, and invalidates account-specific UI", () => {
    const extras = Array.from({ length: 10 }, (_, index) => ({ id: `test-${index}.theme.css`, name: `Gamme ${index}` }));
    const duplicate = { id: "jour.theme.css", name: "Aurore" };
    const library = fixture([baseTheme, otherTheme, duplicate, ...extras], { enabled: true });
    library.launch();
    const first = library.pages[0];
    assert.ok(actions(first).some(({ label }) => label === "Activer Aurore (jour.theme.css)"));
    actions(first).find(({ label }) => label === "Page suivante").onPress();
    const second = library.pages[1];
    assert.equal(first.closed, true);
    assert.ok(actions(second).some(({ label }) => label === "Page précédente"));
    library.switchAccount("next");
    assert.equal(second.closed, true);
    actions(second)[0].onPress();
    assert.deepEqual(library.applied, []);
    library.launch();
    library.toggle(false);
    assert.equal(library.pages[2].closed, true);
    library.toggle(true);
    library.launch();
    library.unload();
    assert.equal(library.pages[3].closed, true);
    library.launch();
    assert.equal(library.pages.length, 4);
});
