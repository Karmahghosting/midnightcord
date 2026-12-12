/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerThemeLibrary } from "../theme-library.mts";

function fixture(initialThemes, {
    enabled, available = true, cloudThemes, fetchBytes, save, install, confirm, canClear = false, supportsImages = false, supportsClose = true
} = {}) {
    let themes = initialThemes.slice();
    let option, online;
    let switchAccount;
    let unload;
    const state = { themeLibraryEnabled: false };
    const applied = [], removed = [];
    const pages = [];
    const toasts = [], urls = [];
    const place = { currentUserId: "123456789012345678" };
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
            ...(canClear && { clear() {
                removed.push(themes.find(theme => theme.active)?.id);
                themes = themes.map(theme => ({ ...theme, active: false }));
            } }),
            ...(install && { installLocalCssForForeground: install }),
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
                ...(supportsClose && { supportsRevocablePageOnClose: true }),
                openRevocablePage(options) {
                    const page = { options, closed: false, revoke() {
                        if (this.closed) return;
                        this.closed = true;
                        options.onClose?.();
                    } };
                    pages.push(page);
                    return page;
                }
            }),
            ...((install || canClear) && { currentPlace: () => ({ ...place }) }),
            ...(supportsImages && { supportsPageImages: true }),
            ...(confirm && { showSheet: confirm }),
            ...(save && { offerFileDownload: save }),
            openUrl(url) { urls.push(url); },
            toast(value) { toasts.push(value); }
        },
        onAccountSwitch(callback) { switchAccount = callback; },
        onUnload(callback) { unload = callback; }
    }, { enabled }, () => cloudThemes);
    return {
        module, state, applied, removed, pages, toasts, urls, place, switchAccount, unload,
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
const catalogueControls = ["Tout", "Thèmes", "Extraits CSS", "Les plus aimés", "Sombres", "Clairs", "Actifs", "Inactifs"];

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
    assert.deepEqual(actions(initial).map(({ label }) => label), [...catalogueControls, "Lueur", "Ancien"]);
    actions(initial).find(({ label }) => label === "Extraits CSS").onPress();
    const filtered = library.pages.at(-1);
    assert.ok(initial.closed);
    filtered.options.sections.find(section => section.type === "input").onSubmit("TEST-AUTHOR");
    const result = library.pages.at(-1);
    assert.deepEqual(actions(result).map(({ label }) => label), [...catalogueControls, "Lueur"]);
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
    assert.deepEqual(actions(library.pages.at(-1)).map(({ label }) => label), [...catalogueControls, "Lueur"]);
    assert.deepEqual(library.applied, []);
});

test("native theme filters recalculate current activation and sort public likes without extra requests", async () => {
    const fixtures = [
        { id: 8, name: "Chardon", type: "theme", tags: ["Dark"], release_date: "2026-03-10", likes: 1 },
        { id: 9, name: "Verre", type: "snippet", tags: ["Light"], release_date: "2026-03-09", likes: 10 },
        { id: 10, name: "Velours", type: "theme", tags: ["dark"], release_date: "2026-03-08", likes: 50 }
    ];
    const requests = [];
    const f = fixture([{ id: "equicord-9.theme.css", name: "Verre", active: true }], {
        enabled: true,
        async fetchBytes(url) { requests.push(url); return { status: 200, body: encode(JSON.stringify(fixtures)) }; }
    });
    const press = label => actions(f.pages.at(-1)).find(action => action.label === label).onPress();
    const results = () => actions(f.pages.at(-1)).map(action => action.label).slice(catalogueControls.length);
    f.online.onPress();
    await setImmediate();
    assert.deepEqual(results(), ["Chardon", "Verre", "Velours"]);
    press("Les plus aimés");
    assert.deepEqual(results(), ["Velours", "Verre", "Chardon"]);
    press("Sombres");
    assert.deepEqual(results(), ["Chardon", "Velours"]);
    press("Clairs");
    assert.deepEqual(results(), ["Verre"]);
    press("Actifs");
    assert.deepEqual(results(), ["Verre"]);
    f.replace([{ id: "equicord-8.theme.css", name: "Chardon", active: true }, { id: "arbitrary.theme.css", name: "Verre", active: true }]);
    press("Inactifs");
    assert.deepEqual(results(), ["Verre", "Velours"]);
    assert.deepEqual(requests, [api + "themes"]);
});

test("native detail previews use Equicord thumbnails for the exact catalogue ID", async () => {
    const safeImage = "https://themes.equicord.org/thumbnails/Blue_1.png";
    const themes = [
        { id: 1, name: "Bleu", type: "theme", thumbnail_url: safeImage, likes: 1, version: "2.3", last_updated: "2026-03-02" },
        { id: 2, name: "Piège", type: "theme", thumbnail_url: "https://images.example/thumbnail.png" },
        { id: 3, name: "Autre ID", type: "theme", thumbnail_url: safeImage }
    ];
    const f = fixture([], { enabled: true, supportsImages: true, async fetchBytes() { return { status: 200, body: encode(JSON.stringify(themes)) }; } });
    const press = label => actions(f.pages.at(-1)).find(action => action.label === label).onPress();
    f.online.onPress();
    await setImmediate();
    press("Bleu");
    assert.deepEqual(f.pages.at(-1).options.sections.find(section => section.type === "image"),
        { type: "image", title: "Aperçu du thème", url: safeImage, width: 512, height: 288 });
    assert.match(JSON.stringify(f.pages.at(-1).options.sections), /Version 2\.3 · 1 mention J’aime · Mis à jour le 2026-03-02/u);
    for (const label of ["Piège", "Autre ID"]) {
        press("Retour au catalogue");
        press(label);
        assert.ok(!f.pages.at(-1).options.sections.some(section => section.type === "image"));
    }
});

test("deactivates an installed theme only after consent for the exact account and active theme", async () => {
    const choices = [];
    const f = fixture([baseTheme, otherTheme], {
        enabled: true, canClear: true,
        confirm(spec) { const choice = Promise.withResolvers(); choices.push({ spec, ...choice }); return choice.promise; }
    });
    const deactivate = () => actions(f.pages.at(-1)).find(action => action.label === "Désactiver Nuit");
    f.launch();
    deactivate().onPress();
    assert.match(choices[0].spec.text, /Nuit/u);
    f.replace([{ ...baseTheme, active: false }, { ...otherTheme, active: true }]);
    choices[0].resolve(0);
    await setImmediate();
    assert.deepEqual(f.removed, []);
    f.replace([baseTheme, otherTheme]);
    f.launch();
    deactivate().onPress();
    f.place.currentUserId = "223456789012345678";
    f.switchAccount(f.place.currentUserId);
    choices[1].resolve(0);
    await setImmediate();
    assert.deepEqual(f.removed, []);
    f.launch();
    deactivate().onPress();
    choices[2].resolve(0);
    await setImmediate();
    assert.deepEqual(f.removed, [baseTheme.id]);
    assert.equal(deactivate(), undefined);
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

const onlineCatalogue = encode('[{"id":42,"name":"Bleu du labo","type":"theme"}]');
const showOnlineTheme = async f => {
    f.online.onPress();
    await setImmediate();
    actions(f.pages.at(-1)).find(({ label }) => label === "Bleu du labo").onPress();
    return actions(f.pages.at(-1)).find(({ label }) => label === "Installer dans les thèmes");
};

test("installs the selected catalogue CSS after consent, without replacing an existing theme or applying it", async () => {
    const downloads = [], installs = [], choices = [];
    const f = fixture([baseTheme], {
        enabled: true,
        async fetchBytes(url) {
            if (url === api + "themes") return { status: 200, body: onlineCatalogue };
            assert.equal(url, api + "download/42");
            downloads.push(url);
            return { status: 200, body: encode(css) };
        },
        confirm(spec) { const choice = Promise.withResolvers(); choices.push({ spec, ...choice }); return choice.promise; },
        async install(accountId, filename, data) {
            installs.push({ accountId, filename, css: new TextDecoder().decode(data) });
            return installs.length === 1 ? "installed" : "exists";
        }
    });
    const installButton = await showOnlineTheme(f);
    installButton.onPress();
    installButton.onPress();
    assert.equal(choices.length, 1);
    assert.match(choices[0].spec.text, /Bleu du labo/);
    assert.deepEqual(downloads, []);
    choices[0].resolve(0);
    await setImmediate();
    assert.deepEqual(installs, [{ accountId: f.place.currentUserId, filename: "equicord-42.theme.css", css }]);
    assert.deepEqual(f.applied, []);
    assert.match(f.toasts.at(-1), /Thème installé/);
    installButton.onPress();
    choices[1].resolve(0);
    await setImmediate();
    assert.match(f.toasts.at(-1), /déjà installé/);
    assert.deepEqual(f.applied, []);
});

test("withholds installation before consent, after dismissal or account change, and for malformed CSS", async t => {
    for (const phase of ["cancel", "dismiss-confirmation", "switch-during-download", "not-css"]) {
        await t.test(phase, async () => {
            const choice = Promise.withResolvers();
            const pendingCss = Promise.withResolvers();
            let downloads = 0;
            let installs = 0;
            const f = fixture([], {
                enabled: true,
                async fetchBytes(url) {
                    if (url === api + "themes") return { status: 200, body: onlineCatalogue };
                    downloads++;
                    return pendingCss.promise;
                },
                confirm() { return choice.promise; },
                async install() { installs++; return "installed"; }
            });
            const button = await showOnlineTheme(f);
            button.onPress();
            if (phase === "dismiss-confirmation") f.pages.at(-1).revoke();
            choice.resolve(phase === "cancel" ? 1 : 0);
            await setImmediate();
            if (phase === "cancel" || phase === "dismiss-confirmation") assert.equal(downloads, 0);
            else {
                assert.equal(downloads, 1);
                if (phase === "switch-during-download") f.place.currentUserId = "234567890123456789";
                pendingCss.resolve({ status: 200, body: encode(phase === "not-css" ? "<html></html>" : css) });
                await setImmediate();
                if (phase === "not-css") assert.match(f.toasts.at(-1), /Impossible/);
            }
            assert.equal(installs, 0);
        });
    }

    const noRevocation = fixture([], {
        enabled: true, supportsClose: false, async fetchBytes() { return { status: 200, body: onlineCatalogue }; },
        async confirm() { assert.fail(); }, async install() { assert.fail(); }
    });
    assert.equal(await showOnlineTheme(noRevocation), undefined);
});
