/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerCloudSettingsImport } from "../cloud-settings-import.mts";
import { maxPortableSettingsBytes, portableSettingFields, writePortableSetting } from "../portable-settings.mjs";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const privateFixture = "fixture-sensitive-content";

function fixture({ writableSwitches = [], writableTimestamp = false, failingKey } = {}) {
    const values = {
        unitConverterEnabled: true, unitConverterUnits: "imperial", secretGuardEnabled: false,
        messageRemindersEnabled: false, viewIconsFormat: "webp", googleThatEngine: "Google", ingtoninatorMode: "active",
        customTimestampsCozyFormat: "[calendar]"
    };
    const titles = {
        unitConverterEnabled: "Activer la conversion",
        unitConverterUnits: "Système d’unités",
        secretGuardEnabled: "Activer SecretGuard",
        messageRemindersEnabled: "Activer les rappels",
        viewIconsFormat: "Format d’image",
        googleThatEngine: "Moteur de recherche",
        ingtoninatorMode: "Mode Ingtoninator",
        customTimestampsCozyFormat: "Format d’horodatage"
    };
    const settings = {};
    const callbacks = [];
    const sheets = [];
    const replies = [];
    const copied = [];
    let activeCommand;
    let switchAccount;
    const definitions = {};
    for (const [key, title] of Object.entries(titles)) {
        definitions[key] = { title, onChange: value => callbacks.push({ key, value, values: { ...values } }) };
        const writable = key === "customTimestampsCozyFormat" ? writableTimestamp
            : typeof values[key] === "string" || writableSwitches.includes(key);
        Object.defineProperty(settings, key, {
            enumerable: true,
            get: () => values[key],
            ...(writable && {
                set(value) {
                    values[key] = value;
                    if (key === failingKey && value === true) throw new Error(privateFixture);
                }
            })
        });
    }
    const module = registerCloudSettingsImport({
        commands: { register(command) { activeCommand = command; } },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload() {},
        ui: { copy(text) { copied.push(JSON.parse(text)); }, showSheet: sheet => new Promise(resolve => sheets.push({ ...sheet, resolve })) }
    }, definitions, settings);
    const run = (text, userId = account) => activeCommand.execute("", {
        currentUserId: userId,
        options: { fichier: { filename: "midnightcord-sunbird.json", contentType: "application/json", data: Buffer.from(text) } },
        reply(message) { replies.push(message); return "fixture-reply"; }
    });
    return { command: activeCommand, values, callbacks, sheets, replies, run, switchAccount, copied, exportSettings: module.buttons[0].onPress };
}

test("the local attachment command requires an account and restores only present writable settings after confirmation", async () => {
    const f = fixture({ writableSwitches: ["unitConverterEnabled"] });
    const data = JSON.stringify({ plugins: { UnitConverter: { myUnits: "metric" }, SecretGuard: { enabled: true, token: privateFixture } } });
    assert.equal(f.command.name, "midnightcord-restaurer");
    assert.deepEqual(f.command.options.map(({ name, type, required }) => ({ name, type, required })), [
        { name: "fichier", type: "attachment", required: true }
    ]);
    await f.run(data, "invalid");
    assert.match(f.replies.at(-1), /Compte Discord indisponible/);
    assert.equal(f.sheets.length, 0);

    const pending = f.run(data);
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.deepEqual(f.callbacks, []);
    assert.match(f.sheets[0].text, /impérial → métrique/);
    assert.match(f.sheets[0].text, /indisponibles[\s\S]*Activer SecretGuard/);
    assert.doesNotMatch(f.sheets[0].text, /Activer la conversion|fixture-sensitive-content/);
    f.sheets[0].resolve(0);
    await pending;
    assert.equal(f.values.unitConverterUnits, "metric");
    assert.equal(f.values.unitConverterEnabled, true);
    assert.equal(f.values.secretGuardEnabled, false);
    assert.deepEqual(f.callbacks.map(({ key, value }) => ({ key, value })), [{ key: "unitConverterUnits", value: "metric" }]);
});

test("cancelled, previous-account and concurrently changed previews commit nothing", async () => {
    const data = '{"plugins":{"UnitConverter":{"myUnits":"metric"}}}';
    for (const outcome of ["cancel", "account", "changed"]) {
        const f = fixture();
        const pending = f.run(data);
        if (outcome === "account") f.switchAccount(otherAccount);
        if (outcome === "changed") f.values.unitConverterUnits = "metric";
        f.sheets[0].resolve(outcome === "cancel" ? 1 : 0);
        await pending;

        assert.deepEqual(f.callbacks, []);
        assert.equal(f.values.unitConverterUnits, outcome === "changed" ? "metric" : "imperial");
        if (outcome === "changed") assert.match(f.replies.at(-1), /ont changé pendant l’aperçu/);
        else assert.deepEqual(f.replies, []);
    }
});

test("callbacks observe all committed values and a failed commit rolls back with a generic local reply", async () => {
    const data = '{"plugins":{"UnitConverter":{"myUnits":"metric"},"MessageReminders":{"enabled":true}}}';
    const writableSwitches = ["messageRemindersEnabled"];
    const success = fixture({ writableSwitches });
    const pending = success.run(data);
    success.sheets[0].resolve(0);
    await pending;
    assert.deepEqual(success.callbacks.map(({ key }) => key), ["unitConverterUnits", "messageRemindersEnabled"]);
    assert.ok(success.callbacks.every(({ values }) => values.unitConverterUnits === "metric" && values.messageRemindersEnabled));

    const failure = fixture({ writableSwitches, failingKey: "messageRemindersEnabled" });
    const attempted = failure.run(data);
    failure.sheets[0].resolve(0);
    await attempted;
    assert.equal(failure.values.unitConverterUnits, "imperial");
    assert.equal(failure.values.messageRemindersEnabled, false);
    assert.deepEqual(failure.callbacks, []);
    assert.deepEqual(failure.replies, ["La restauration a échoué. Vérifie les réglages Sunbird avant de réessayer."]);
});

test("restores and exports allowed native selectors without importing unrelated configuration", async () => {
    const f = fixture();
    const preview = f.run(JSON.stringify({
        plugins: {
            ViewIcons: { format: "png", imgSize: "16" },
            GoogleThat: { defaultEngine: "Ecosia", customEngineURL: privateFixture },
            Ingtoninator: { isEnabled: false }
        }
    }));
    assert.match(f.sheets[0].text, /webp → png/);
    assert.match(f.sheets[0].text, /Google → Ecosia/);
    assert.match(f.sheets[0].text, /active → paused/);
    assert.doesNotMatch(f.sheets[0].text, /fixture-sensitive-content|taille/i);
    f.sheets[0].resolve(0);
    await preview;
    assert.equal(f.values.viewIconsFormat, "png");
    assert.equal(f.values.googleThatEngine, "Ecosia");
    assert.equal(f.values.ingtoninatorMode, "paused");
    f.exportSettings();
    assert.deepEqual(f.copied[0].plugins.ViewIcons, { format: "png" });
    assert.deepEqual(f.copied[0].plugins.GoogleThat, { defaultEngine: "Ecosia" });
    assert.deepEqual(f.copied[0].plugins.Ingtoninator, { isEnabled: false });
});

test("nested timestamp options restore and export using writable text accessors", async () => {
    const formats = { cozyFormat: "[Paris] DD/MM/YYYY", tooltipFormat: privateFixture };
    const data = JSON.stringify({ plugins: { CustomTimestamps: { formats } } });
    const currentHost = fixture();
    await currentHost.run(data);
    assert.match(currentHost.replies.at(-1), /Aucun réglage modifiable/);
    assert.equal(currentHost.values.customTimestampsCozyFormat, "[calendar]");
    assert.equal(currentHost.sheets.length, 0);

    const nextHost = fixture({ writableTimestamp: true });
    const pending = nextHost.run(data);
    assert.match(nextHost.sheets[0].text, /\[calendar\] → \[Paris\] DD\/MM\/YYYY/);
    assert.ok(!nextHost.sheets[0].text.includes(privateFixture));
    nextHost.sheets[0].resolve(0);
    await pending;
    assert.equal(nextHost.values.customTimestampsCozyFormat, formats.cozyFormat);
    assert.deepEqual(nextHost.callbacks.map(({ key }) => key), ["customTimestampsCozyFormat"]);
    nextHost.exportSettings();
    assert.deepEqual(nextHost.copied[0].plugins.CustomTimestamps, { formats: { cozyFormat: formats.cozyFormat } });
});

test("the restore command accepts a formatted multibyte export up to the shared byte limit", async () => {
    const plugins = {};
    const textSettings = {
        ToneIndicators: "!", WriteUpperCase: "http, https, ok", CustomTimestamps: "[日] YYYY-MM-DD " + "時".repeat(60),
        MessageNotifier: "222222222222222221", PolishWording: "ok,brb"
    };
    for (const field of portableSettingFields) {
        const value = field.validateText ? textSettings[field.plugin] : field.choices ? field.choices[0] : false;
        writePortableSetting(plugins[field.plugin] ??= {}, field, value);
    }
    const data = JSON.stringify({ plugins }, null, 2);
    const size = Buffer.byteLength(data);
    assert.ok(size > 4_096 && size <= maxPortableSettingsBytes);
    const padded = data + " ".repeat(maxPortableSettingsBytes - size);
    const local = fixture({ writableTimestamp: true });
    await local.run(padded + " ");
    assert.equal(local.sheets.length, 0);
    assert.match(local.replies.at(-1), /Sélectionne le fichier JSON/);
    const pending = local.run(padded);
    assert.match(local.sheets[0].text, /Format d’horodatage/);
    local.sheets[0].resolve(0);
    await pending;
    assert.equal(local.values.customTimestampsCozyFormat, plugins.CustomTimestamps.formats.cozyFormat);
});
