/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerThemeLibrary } from "../theme-library.mts";

function fixture(initialThemes, { enabled, available = true, cloudThemes, fetchBytes, save } = {}) {
    let themes = initialThemes.slice();
    let option, online;
    let switchAccount;
    let unload;
    const state = { themeLibraryEnabled: false };
    const applied = [];
    const pages = [];
    const toasts = [], urls = [];
    let folderOpens = 0;
    const module = registerThemeLibrary({
        settings: {
            define({ themeLibraryEnabled, themeLibraryOnline }) {
                option = themeLibraryEnabled;
                online = themeLibraryOnline;
                state.themeLibraryEnabled = option.default;
                return state;
            }
        },
        fetchBytes,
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
            ...(fetchBytes && {
                supportsRevocablePageInput: true,
                openRevocablePage(options) {
                    const page = { options, closed: false, revoke() { this.closed = true; } };
                    pages.push(page);
                    return page;
                }
            }),
            ...(save && { offerFileDownload: save }),
            openUrl(url) { urls.push(url); },
            toast(value) { toasts.push(value); }
        },
        onAccountSwitch(callback) { switchAccount = callback; },
        onUnload(callback) { unload = callback; }
    }, { enabled }, () => cloudThemes);
    return {
        module, state, applied, pages, toasts, urls, switchAccount, unload,
        online,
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

const api = "https://themes.equicord.org/api/";
const encode = value => new TextEncoder().encode(value);
const css = "/* fixture */\n:root { --accent-color: #9af; }";

test("the public theme catalogue loads only on request, supports filters, and saves the selected CSS", async () => {
    const requests = [], downloads = [];
    const catalogue = [
        { id: 1, name: "Ancien", type: "theme", release_date: "2025-03-01", tags: ["bleu"], content: "private-fixture-do-not-show" },
        { id: 2, name: "Lueur", type: "snippet", release_date: "2026-03-01", tags: ["nuit"], author: { github_name: "test-author" },
            source: "https://fixture.invalid/must-not-follow", description: "Un extrait pour la nuit." },
        { id: "../3", name: "Mal formé", type: "theme", release_date: "2026-05-01" }
    ];
    const library = fixture([baseTheme], { enabled: false,
        async fetchBytes(url, { maxBytes }) {
            requests.push({ url, maxBytes });
            return { status: 200, body: encode(url === api + "themes" ? JSON.stringify(catalogue) : css) };
        },
        async save(file) { downloads.push(structuredClone(file)); return "saved"; }
    });
    library.online.onPress();
    assert.deepEqual(requests, []);
    library.toggle(true);
    library.online.onPress();
    library.online.onPress();
    await setImmediate();
    assert.deepEqual(requests, [{ url: api + "themes", maxBytes: 8 * 1024 * 1024 }]);
    const initial = library.pages.at(-1);
    assert.deepEqual(actions(initial).map(({ label }) => label), ["Tout", "Thèmes", "Extraits CSS", "Lueur", "Ancien"]);
    actions(initial).find(({ label }) => label === "Extraits CSS").onPress();
    const filtered = library.pages.at(-1);
    assert.ok(initial.closed);
    filtered.options.sections.find(section => section.type === "input").onSubmit("TEST-AUTHOR");
    const result = library.pages.at(-1);
    assert.deepEqual(actions(result).map(({ label }) => label), ["Tout", "Thèmes", "Extraits CSS", "Lueur"]);
    actions(result).at(-1).onPress();
    const detail = library.pages.at(-1);
    assert.equal(detail.options.title, "Lueur");
    assert.match(JSON.stringify(detail.options.sections), /Un extrait pour la nuit/);
    assert.doesNotMatch(JSON.stringify(detail.options.sections), /private-fixture|fixture\.invalid/);
    actions(detail).find(({ label }) => label === "Voir la fiche en ligne").onPress();
    actions(detail).find(({ label }) => label === "Enregistrer le CSS").onPress();
    await setImmediate();
    assert.deepEqual(library.urls, ["https://themes.equicord.org/theme/2"]);
    assert.deepEqual(requests.at(-1), { url: api + "download/2", maxBytes: 1024 * 1024 });
    assert.deepEqual(downloads, [{ filename: "equicord-2.theme.css", data: encode(css) }]);
    actions(detail).find(({ label }) => label === "Retour au catalogue").onPress();
    assert.deepEqual(actions(library.pages.at(-1)).map(({ label }) => label), ["Tout", "Thèmes", "Extraits CSS", "Lueur"]);
    assert.deepEqual(library.applied, []);
});

test("disabling the catalogue or switching accounts revokes pending network actions and old pages", async () => {
    const responses = [];
    const library = fixture([], { enabled: true,
        fetchBytes(url) {
            assert.match(url, /^https:\/\/themes\.equicord\.org\/api\//);
            const pending = Promise.withResolvers();
            responses.push(pending.resolve);
            return pending.promise;
        },
        save() { assert.fail("A stale catalogue may not open the file picker"); }
    });
    library.online.onPress();
    library.switchAccount("next");
    const entries = encode('[{"id":42,"name":"Fixture","type":"theme"}]');
    responses.shift()({ status: 200, body: entries });
    await setImmediate();
    assert.deepEqual(library.pages, []);
    library.online.onPress();
    responses.shift()({ status: 200, body: entries });
    await setImmediate();
    actions(library.pages.at(-1)).find(({ label }) => label === "Fixture").onPress();
    const detail = library.pages.at(-1);
    const save = actions(detail).find(({ label }) => label === "Enregistrer le CSS");
    save.onPress();
    library.toggle(false);
    assert.ok(detail.closed);
    responses.shift()({ status: 200, body: encode(css) });
    await setImmediate();
    save.onPress();
    assert.deepEqual(responses, []);
});
