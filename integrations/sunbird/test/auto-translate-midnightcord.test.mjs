/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { readSunbirdClassicTranslations } from "../../../scripts/build/sunbirdLocale.mjs";
import { localizeMidnightcordSettings, registerAutoTranslateMidnightcord } from "../auto-translate-midnightcord.mts";
import { registerBackpack } from "../backpack.mjs";
import preferencesModule from "../preferences.ts";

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

test("locale changes localize selected setting descriptions while preserving native setting identity", () => {
    let mode;
    let selected = "ar";
    let notified;
    const locale = registerAutoTranslateMidnightcord({
        settings: { define(schema) { mode = schema.midnightcordLanguage; return { get midnightcordLanguage() { return selected; } }; } }
    }, translations, { defaultLanguage: "ar", onChange(language) { notified = language; } });
    const change = () => {};
    const definitions = {
        midnightcordLanguage: mode,
        messageLoggerPrivateChannels: { type: "switch", title: "Native title", default: false, onChange: change },
        other: { type: "text", title: "Autre réglage", writable: true, default: "" }
    };
    const spanish = localizeMidnightcordSettings(definitions, "es");
    assert.deepEqual(Object.keys(spanish), Object.keys(definitions));
    assert.equal(spanish.midnightcordLanguage.title, "Idioma de Midnightcord");
    assert.match(spanish.midnightcordLanguage.description, /registro de mensajes/);
    assert.strictEqual(spanish.midnightcordLanguage.options, mode.options);
    assert.strictEqual(spanish.midnightcordLanguage.onChange, mode.onChange);
    assert.equal(spanish.midnightcordLanguage.default, "ar");
    assert.deepEqual(spanish.messageLoggerPrivateChannels, {
        ...definitions.messageLoggerPrivateChannels, title: "Permitir el registro en mensajes directos"
    });
    assert.strictEqual(spanish.other, definitions.other);
    assert.strictEqual(localizeMidnightcordSettings(definitions, "fr"), definitions);

    selected = "es";
    mode.onChange(selected);
    assert.equal(notified, "es");
    assert.equal(locale().language, "es");
    mode.onChange("unsupported");
    assert.equal(notified, "es");
    selected = "unsupported";
    assert.equal(locale().language, "ar");
});

test("only an explicit local Classic build accepts a supported top-level language", () => {
    const source = JSON.stringify({ settings: { language: "zh", plugins: { AutoTranslateMidnightcord: { language: "en" } } } });
    assert.deepEqual(preferencesModule.readSunbirdPreferences(source), {});
    assert.deepEqual(preferencesModule.readSunbirdDirectPreferences(JSON.parse(source)), {});
    assert.deepEqual(preferencesModule.readSunbirdPreferences(source, { includeLocalLanguage: true }), {
        AutoTranslateMidnightcord: { language: "zh" }
    });
    for (const language of ["zh-CN", { toString: "ar" }, true, "fr\nEnglish", undefined]) {
        assert.deepEqual(preferencesModule.readSunbirdPreferences(JSON.stringify({ language, plugins: {} }), {
            includeLocalLanguage: true
        }), {});
    }
});
