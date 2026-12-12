/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { readSunbirdClassicTranslations } from "../../../scripts/build/sunbirdLocale.mjs";
import { registerAutoTranslateMidnightcord } from "../auto-translate-midnightcord.mts";
import { registerBackpack } from "../backpack.mjs";

const source = readFileSync(new URL("../../../src/midnightcordplugins/autoTranslateMidnightcord/index.ts", import.meta.url), "utf8");
const translations = readSunbirdClassicTranslations(source);

test("the bundle selects only the Classic labels consumed by the native catalogue", () => {
    assert.deepEqual(Object.keys(translations).sort(), ["All", "Disable", "Disabled", "Enable", "Enabled"]);
    assert.equal(translations.All.es, "Todos");
    assert.equal(translations.Enabled.zh, "已启用");
    assert.throws(() => readSunbirdClassicTranslations("const translations = {};"), /Missing Classic translation: All/);
});

test("the native language setting updates the Backpack catalogue and its activation controls", () => {
    let catalogue;
    let openBackpack;
    let latestPage;
    let configured = "fr";
    let enabled = false;
    const module = { title: "Exemple", description: "Description du module" };
    const host = {
        settings: {
            define({ midnightcordLanguage: setting }) {
                assert.equal(setting.type, "select");
                assert.equal(setting.default, "fr");
                assert.deepEqual(setting.options.map(({ value }) => value), ["fr", "en", "ar", "es", "ru", "zh"]);
                return { get midnightcordLanguage() { return configured; } };
            }
        },
        ui: {
            addComposerButton({ onPress }) { openBackpack = onPress; },
            openPage(options) {
                latestPage = options;
                return { close() { } };
            }
        }
    };
    const locale = registerAutoTranslateMidnightcord(host, translations);
    registerBackpack(host, [module], undefined, () => enabled, {
        connect(open) { catalogue = open; },
        toggleFor: () => value => { enabled = value; return true; },
        locale
    });
    const press = name => latestPage.sections.flatMap(section => section.buttons ?? []).find(button => button.label === name).onPress();

    catalogue();
    assert.equal(latestPage.title, "Modules de Midnightcord");
    assert.equal(locale().label("disabled"), "Désactivé");
    configured = "es";
    catalogue();
    assert.equal(latestPage.title, "Complementos de Midnightcord");
    assert.equal(latestPage.sections.find(section => section.title === "Exemple").text, "Description du module\nDesactivado");
    press("Activar Exemple");
    assert.equal(enabled, true);
    assert.equal(latestPage.sections.find(section => section.title === "Exemple").text, "Description du module\nActivado");
    press("Ordenar");
    assert.equal(latestPage.title, "Ordenar complementos");
    press("Nombre Z–A");
    assert.equal(latestPage.title, "Complementos de Midnightcord");
    openBackpack();
    press("Complementos de Midnightcord");
    press("Volver a Backpack");
    assert.equal(latestPage.title, "Midnightcord Backpack");
    configured = "invalid";
    catalogue();
    assert.equal(latestPage.title, "Modules de Midnightcord");
});
