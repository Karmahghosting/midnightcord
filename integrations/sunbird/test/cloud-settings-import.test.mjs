/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { maxVencordExportBytes } from "../cloud-file-quickcss.mts";
import { registerCloudSettingsImport } from "../cloud-settings-import.mts";
import { maxPortableSettingsBytes, portableSettingFields, writePortableSetting } from "../portable-settings.mjs";
import { registerWasmSettingsBackup } from "../wasm-settings-backup.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const channel = "323456789012345678";
const otherChannel = "423456789012345678";
const keywordRulesDataKey = "KeywordNotify_keywordEntries";
const privateFixture = "fixture-sensitive-content";

function fixture({
    writableSwitches = [], writableTimestamp = false, writableThreshold = false, writableWasmVolume = false,
    failingKey, quickCss, installedThemes, activeTheme, foregroundAccount, prepareWasmRestore, chooseLocalFile,
    chooseLocalFiles, offerFileDownload, installLocalCssForForeground, urlPatterns, keywordRules,
    readonlyKeywordRules = false
} = {}) {
    const values = {
        unitConverterEnabled: true, unitConverterUnits: "imperial", secretGuardEnabled: false,
        messageRemindersEnabled: false, viewIconsFormat: "webp", googleThatEngine: "Google", ingtoninatorMode: "active",
        customTimestampsCozyFormat: "[calendar]", messageLatencyThreshold: 2
    };
    const titles = {
        unitConverterEnabled: "Activer la conversion",
        unitConverterUnits: "Système d’unités",
        secretGuardEnabled: "Activer SecretGuard",
        messageRemindersEnabled: "Activer les rappels",
        viewIconsFormat: "Format d’image",
        googleThatEngine: "Moteur de recherche",
        ingtoninatorMode: "Mode Ingtoninator",
        customTimestampsCozyFormat: "Format d’horodatage",
        messageLatencyThreshold: "Seuil du délai des messages"
    };
    const settings = {};
    const callbacks = [];
    const sheets = [];
    const replies = [];
    const copied = [];
    const toasts = [];
    const theme = { css: quickCss, writes: [], localThemes: installedThemes, activeTheme, activations: [] };
    let activeCommand;
    let switchAccount;
    let unload;
    let foreground = foregroundAccount;
    let activeChannel = channel;
    const definitions = {};
    if (writableWasmVolume) {
        values.sunbirdNotificationVolume = 45;
        titles.sunbirdNotificationVolume = "Volume des notifications";
    }
    if (urlPatterns !== undefined) {
        values.urlHighlighterPatterns = urlPatterns;
        titles.urlHighlighterPatterns = "Motifs de liens";
    }
    if (keywordRules !== undefined) {
        values.keywordNotifyRules = keywordRules;
        values.keywordNotifyIgnoreBots = true;
        titles.keywordNotifyRules = "Règles de mots-clés";
        titles.keywordNotifyIgnoreBots = "Ignorer les bots par défaut";
    }
    for (const [key, title] of Object.entries(titles)) {
        definitions[key] = { title, onChange: value => callbacks.push({ key, value, values: { ...values } }) };
        const writable = key === "messageLatencyThreshold" ? writableThreshold
            : key === "customTimestampsCozyFormat" ? writableTimestamp
            : key === "sunbirdNotificationVolume" ? writableWasmVolume
            : key === "keywordNotifyRules" ? !readonlyKeywordRules
            : typeof values[key] === "string" || writableSwitches.includes(key);
        Object.defineProperty(settings, key, {
            enumerable: true,
            get: () => values[key],
            ...(writable && {
                set(value) {
                    values[key] = value;
                    if (key === failingKey && (value === true || typeof value === "string")) throw new Error(privateFixture);
                }
            })
        });
    }
    const module = registerCloudSettingsImport({
        commands: { register(command) { activeCommand = command; } },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; },
        themes: quickCss === undefined && !installedThemes && !installLocalCssForForeground ? undefined : {
            supported: () => true,
            installLocalCssForForeground,
            ...(quickCss !== undefined && {
                quickCss: () => theme.css,
                setQuickCss(next, expected) {
                    if (theme.css !== expected) return false;
                    theme.writes.push({ next, expected });
                    theme.css = next;
                    return true;
                }
            }),
            ...(installedThemes && {
                list: () => theme.localThemes.map(id => ({ id, name: id, active: theme.activeTheme === id })),
                apply(id) { theme.activations.push(id); theme.activeTheme = id; }
            })
        },
        ui: {
            ...(foregroundAccount !== undefined && { currentPlace: () => ({ currentUserId: foreground, channelId: activeChannel }) }),
            chooseLocalFile,
            chooseLocalFiles,
            offerFileDownload,
            toast: message => toasts.push(message),
            copy(text) { copied.push(JSON.parse(text)); },
            showSheet: sheet => new Promise(resolve => sheets.push({ ...sheet, resolve }))
        }
    }, definitions, settings, undefined, undefined, undefined, prepareWasmRestore);
    const run = (text, userId = account) => activeCommand.execute("", {
        currentUserId: userId,
        options: { fichier: { filename: "midnightcord-sunbird.json", contentType: "application/json", data: Buffer.from(text) } },
        reply(message) { replies.push(message); return "fixture-reply"; }
    });
    return {
        command: activeCommand, values, settings, callbacks, sheets, replies, run, switchAccount, unload, copied, theme, toasts,
        setForeground(userId) { foreground = userId; },
        setChannel(channelId) { activeChannel = channelId; },
        importExport: module.importExport,
        migrateVencord: module.migrateVencord,
        exportSettings: module.buttons.find(button => button.label === "Copier mes réglages").onPress,
        saveExport: module.saveExport,
        saveButton: module.buttons.find(button => button.label === "Enregistrer une sauvegarde JSON")
    };
}

test("local URL pattern restore previews only counts and exports a Classic array", async () => {
    const f = fixture({ foregroundAccount: account, urlPatterns: '[{"pattern":"ancien.invalid","color":"#332211"}]' });
    const patterns = [{ pattern: "Nouvelle-Adresse.invalid/private-sample", color: "#EB7396" }, { pattern: "", color: "#663399" }];
    const run = value => f.run(JSON.stringify({ settings: { plugins: { UrlHighlighter: { patterns: value } } } }));
    const pending = run(patterns);
    assert.match(f.sheets[0].text, /UrlHighlighter · 1 → 2 motif\(s\)/u);
    assert.doesNotMatch(f.sheets[0].text, /ancien\.invalid|nouvelle-adresse|private-sample|EB7396/i);
    f.sheets[0].resolve(0);
    await pending;
    const expected = [{ pattern: "nouvelle-adresse.invalid/private-sample", color: "#eb7396" }, patterns[1]];
    assert.deepEqual(JSON.parse(f.values.urlHighlighterPatterns), expected);
    assert.equal(f.callbacks.at(-1).key, "urlHighlighterPatterns");
    f.exportSettings();
    assert.deepEqual(f.copied.at(-1).plugins.UrlHighlighter, { patterns: expected });

    await run(patterns);
    assert.equal(f.sheets.length, 1, "canonically equivalent settings require no confirmation");
    await run(JSON.stringify(patterns));
    assert.equal(f.sheets.length, 1, "Classic files must use a pattern array rather than the companion's wire string");
    assert.match(f.replies.at(-1), /Motifs de liens UrlHighlighter · liste invalide/u);
    assert.doesNotMatch(f.replies.at(-1), /nouvelle-adresse|private-sample/i);
});

const originalKeyword = { regex: "ancienne-nouvelle", ignoreCase: true, whitelist: [], blacklist: [], listPriority: "BlackList" };
const originalKeywordRules = JSON.stringify([originalKeyword]);
const classicKeyword = {
    regex: "arrivage-private-sample",
    ignoreCase: true,
    ignoreBots: false,
    listType: "Whitelist",
    listIds: [otherAccount, otherAccount],
    blacklist: [otherChannel],
    listPriority: "Whitelist"
};
const classicKeywordFile = rules => JSON.stringify({
    dataStore: [[keywordRulesDataKey, rules], ["KeywordNotify_log", [privateFixture]]]
});

test("the Classic KeywordNotify data store is restored only from a confirmed local file", async () => {
    const data = Buffer.from(classicKeywordFile([classicKeyword, { regex: "réception" }]));
    const f = fixture({ foregroundAccount: account, keywordRules: originalKeywordRules, chooseLocalFile: async () => data });
    const pending = f.importExport();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(f.sheets[0].text, /KeywordNotify · 1 → 2 règle\(s\).*appareil/u);
    assert.doesNotMatch(f.sheets[0].text, /ancienne-nouvelle|arrivage-private-sample|fixture-sensitive-content/u);
    assert.equal(f.values.keywordNotifyRules, originalKeywordRules);
    f.sheets[0].resolve(0);
    await pending;
    assert.deepEqual(JSON.parse(f.values.keywordNotifyRules), [
        { regex: classicKeyword.regex, ignoreCase: true, ignoreBots: false, whitelist: [otherAccount],
            blacklist: [otherChannel], listPriority: "Whitelist" },
        { regex: "réception", ignoreCase: false, whitelist: [], blacklist: [], listPriority: "BlackList" }
    ]);
    assert.equal(f.values.keywordNotifyIgnoreBots, true);
    assert.deepEqual(f.callbacks.map(({ key }) => key), ["keywordNotifyRules"]);
    assert.ok(data.every(byte => byte === 0));
    assert.ok(!portableSettingFields.some(field => field.key === "keywordNotifyRules"));
    f.exportSettings();
    assert.doesNotMatch(JSON.stringify(f.copied), /arrivage-private-sample|KeywordNotify_keywordEntries|KeywordNotify_log/u);

    await f.run(classicKeywordFile([classicKeyword, { regex: "réception" }]));
    assert.equal(f.sheets.length, 1, "an equivalent backup does not request another overwrite");
    const clear = f.run(classicKeywordFile([]));
    assert.match(f.sheets[1].text, /2 → 0 règle\(s\)/u);
    f.sheets[1].resolve(0);
    await clear;
    assert.equal(f.values.keywordNotifyRules, "[]");
});

test("keyword import rejects a whole rule list if any rule, its encoding or its data-store row is invalid", async () => {
    const multiByteRules = Array.from({ length: 24 }, () => ({
        regex: "é".repeat(160),
        whitelist: Array.from({ length: 16 }, (_, index) => String(800000000000000000n + BigInt(index)))
    }));
    assert.ok(JSON.stringify(multiByteRules).length < 16_384);
    assert.ok(Buffer.byteLength(JSON.stringify(multiByteRules), "utf8") > 16_384);
    const f = fixture({ foregroundAccount: account, keywordRules: originalKeywordRules });
    for (const invalid of [
        classicKeywordFile([classicKeyword, { regex: "(?<=secret)mot" }]),
        classicKeywordFile([{ ...classicKeyword, ignoreBots: "non" }]),
        classicKeywordFile([{ ...classicKeyword, listType: "invalide" }]),
        classicKeywordFile([{ ...classicKeyword, listIds: [7] }]),
        classicKeywordFile([{ ...classicKeyword, payload: privateFixture }]),
        classicKeywordFile(Array.from({ length: 25 }, () => classicKeyword)),
        classicKeywordFile(multiByteRules),
        JSON.stringify({ dataStore: [[keywordRulesDataKey, []], [keywordRulesDataKey, [classicKeyword]]] })
    ]) {
        await f.run(invalid);
        assert.match(f.replies.at(-1), /KeywordNotify · sauvegarde invalide/u);
        assert.doesNotMatch(f.replies.at(-1), /arrivage-private-sample|fixture-sensitive-content/u);
    }
    assert.equal(f.values.keywordNotifyRules, originalKeywordRules);
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.callbacks, []);

    for (const options of [{ foregroundAccount: account, readonlyKeywordRules: true }, {}]) {
        const host = fixture({ keywordRules: originalKeywordRules, ...options });
        await host.run(classicKeywordFile([classicKeyword]));
        assert.match(host.replies.at(-1), /KeywordNotify · liste locale indisponible/u);
        assert.equal(host.values.keywordNotifyRules, originalKeywordRules);
        assert.deepEqual(host.sheets, []);
    }
});

test("the keyword rule replacement is revoked by cancellation, stale settings, navigation or account changes", async () => {
    for (const scenario of ["cancel", "edited", "channel", "foreground", "switch", "unload", "write failed"]) {
        const f = fixture({
            foregroundAccount: account, keywordRules: originalKeywordRules,
            ...(scenario === "write failed" && { failingKey: "keywordNotifyRules" })
        });
        const pending = f.run(classicKeywordFile([classicKeyword]));
        assert.equal(f.sheets.length, 1);
        const changed = JSON.stringify([{ regex: "modifiée dans les réglages" }]);
        if (scenario === "edited") f.values.keywordNotifyRules = changed;
        if (scenario === "channel") f.setChannel(otherChannel);
        if (scenario === "foreground") f.setForeground(otherAccount);
        if (scenario === "switch") f.switchAccount(otherAccount);
        if (scenario === "unload") f.unload();
        f.sheets[0].resolve(scenario === "cancel" ? 1 : 0);
        await pending;
        assert.equal(f.values.keywordNotifyRules, scenario === "edited" ? changed : originalKeywordRules);
        assert.deepEqual(f.callbacks, []);
        assert.doesNotMatch(JSON.stringify(f.replies), /arrivage-private-sample|fixture-sensitive-content/u);
    }
});

test("the native keyword import remains bound to the conversation that opened the file picker", async () => {
    const data = Buffer.from(classicKeywordFile([classicKeyword]));
    const picker = Promise.withResolvers();
    const f = fixture({ foregroundAccount: account, keywordRules: originalKeywordRules, chooseLocalFile: () => picker.promise });
    const pending = f.importExport();
    f.setChannel(otherChannel);
    picker.resolve(data);
    await pending;
    assert.ok(data.every(byte => byte === 0));
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.callbacks, []);
    assert.equal(f.values.keywordNotifyRules, originalKeywordRules);
});

test("Vencord migration keeps the selected KeywordNotify list and makes the old rules recoverable in the local file", async () => {
    const files = [
        { filename: "settings.json", data: Buffer.from(JSON.stringify({
            settings: { plugins: { UnitConverter: { myUnits: "metric" } } },
            dataStore: [[keywordRulesDataKey, [classicKeyword]], ["KeywordNotify_log", [privateFixture]]]
        })) },
        { filename: "quickCss.css", data: Buffer.from("body { color: red }") }
    ];
    const writes = [];
    const save = Promise.withResolvers();
    const f = fixture({
        foregroundAccount: account, keywordRules: originalKeywordRules, quickCss: "",
        async chooseLocalFiles(options) {
            assert.deepEqual(options, { maxFiles: 2, maxBytes: maxVencordExportBytes });
            return files;
        },
        async offerFileDownload(file) {
            writes.push({ filename: file.filename, backup: JSON.parse(new TextDecoder().decode(file.data)) });
            return save.promise;
        }
    });
    const migration = f.migrateVencord();
    f.sheets[0].resolve(0);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(f.sheets[1].text, /KeywordNotify · 1 → 1 règle\(s\)/u);
    f.sheets[1].resolve(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes[0].filename, "midnightcord-avant-migration-vencord.json");
    assert.deepEqual(writes[0].backup.dataStore, [[keywordRulesDataKey, [originalKeyword]]]);
    assert.doesNotMatch(JSON.stringify(writes[0].backup), /arrivage-private-sample|fixture-sensitive-content/u);
    assert.equal(f.values.keywordNotifyRules, originalKeywordRules);
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.ok(files.every(({ data }) => data.every(byte => byte === 0)));
    save.resolve("saved");
    await migration;
    assert.equal(f.values.unitConverterUnits, "metric");
    assert.match(f.values.keywordNotifyRules, /arrivage-private-sample/u);
    assert.equal(f.theme.css, "body { color: red }");

    const recovery = f.run(JSON.stringify(writes[0].backup));
    f.sheets[2].resolve(1);
    await recovery;
    assert.equal(f.values.keywordNotifyRules, originalKeywordRules);
    assert.equal(f.theme.css, "");
});

test("migration never applies KeywordNotify after a failed recovery or a change during the native save dialog", async () => {
    for (const scenario of ["failed recovery", "cancelled recovery", "changed rules", "changed channel", "changed account"]) {
        const save = Promise.withResolvers();
        const f = fixture({
            foregroundAccount: account, keywordRules: originalKeywordRules,
            async chooseLocalFiles() {
                return [{ filename: "settings.json", data: Buffer.from(JSON.stringify({
                    settings: { plugins: {} }, dataStore: [[keywordRulesDataKey, [classicKeyword]]]
                })) }];
            },
            offerFileDownload: () => save.promise
        });
        const pending = f.migrateVencord();
        f.sheets[0].resolve(0);
        await new Promise(resolve => setImmediate(resolve));
        f.sheets[1].resolve(0);
        await new Promise(resolve => setImmediate(resolve));
        const edited = JSON.stringify([{ regex: "modifiée dans les réglages" }]);
        if (scenario === "changed rules") f.values.keywordNotifyRules = edited;
        if (scenario === "changed channel") f.setChannel(otherChannel);
        if (scenario === "changed account") f.switchAccount(otherAccount);
        save.resolve(scenario === "failed recovery" ? "failed" : scenario === "cancelled recovery" ? "cancelled" : "saved");
        await pending;
        assert.deepEqual(f.callbacks, []);
        assert.equal(f.values.keywordNotifyRules, scenario === "changed rules" ? edited : originalKeywordRules);
    }
});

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

test("local saving uses the native Settings button and produces a reimportable settings and QuickCSS snapshot", async () => {
    const quickCss = "/* aperçu */ .local { color: red }";
    let backup;
    let offeredBytes;
    const source = fixture({
        foregroundAccount: account, quickCss,
        async offerFileDownload({ filename, data }) {
            assert.match(filename, /^midnightcord-reglages-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.json$/);
            offeredBytes = data;
            backup = JSON.parse(new TextDecoder().decode(data));
            return "saved";
        }
    });
    source.values.cloudCredential = privateFixture;
    assert.equal(source.saveButton.onPress, source.saveExport);
    const saving = source.saveButton.onPress();
    assert.deepEqual(source.sheets[0].options, ["Réglages et QuickCSS", "Réglages des plugins uniquement", "QuickCSS uniquement", "Annuler"]);
    assert.equal(backup, undefined);
    source.sheets[0].resolve(0);
    await saving;
    assert.deepEqual(source.toasts, ["Sauvegarde JSON enregistrée."]);
    assert.ok(offeredBytes.length && offeredBytes.every(byte => byte === 0));
    assert.deepEqual(source.theme.writes, []);
    assert.deepEqual(source.callbacks, []);

    source.exportSettings();
    assert.deepEqual(backup, { settings: source.copied[0], quickCss });
    assert.ok(!JSON.stringify(backup).includes(privateFixture));

    const target = fixture({ foregroundAccount: account, quickCss: ".other { color: blue }" });
    target.values.unitConverterUnits = "metric";
    const restoring = target.run(JSON.stringify(backup));
    const sheet = target.sheets[0];
    sheet.resolve(sheet.options.indexOf("Importer les réglages et le QuickCSS"));
    await restoring;
    assert.equal(target.values.unitConverterUnits, "imperial");
    assert.equal(target.theme.css, quickCss);
});

test("the native backup selector exports plugins or QuickCSS separately and reimports Classic's CSS-only format", async () => {
    const files = [];
    const source = fixture({
        foregroundAccount: account, quickCss: ".only { color: red }",
        async offerFileDownload({ filename, data }) {
            files.push({ filename, backup: JSON.parse(new TextDecoder().decode(data)) });
            return "saved";
        }
    });
    for (const [index, choice] of [1, 2, 3].entries()) {
        const saving = source.saveExport();
        source.sheets[index].resolve(choice);
        await saving;
    }
    assert.equal(files.length, 2);
    source.exportSettings();
    assert.deepEqual(files[0].backup, { settings: source.copied[0] });
    assert.match(files[0].filename, /^midnightcord-reglages-.+\.json$/);
    assert.deepEqual(files[1].backup, { quickCss: ".only { color: red }" });
    assert.match(files[1].filename, /^midnightcord-quickcss-.+\.json$/);

    const file = Buffer.from(JSON.stringify(files[1].backup));
    const target = fixture({
        foregroundAccount: account, quickCss: ".old {}",
        async chooseLocalFile() { return file; },
        prepareWasmRestore() { assert.fail("A QuickCSS-only export never prepares WASM preferences."); }
    });
    const restoring = target.importExport();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(file.every(byte => byte === 0));
    assert.deepEqual(target.sheets[0].options, ["Importer le QuickCSS", "Annuler"]);
    assert.deepEqual(target.theme.writes, []);
    target.sheets[0].resolve(0);
    await restoring;
    assert.deepEqual(target.theme.writes, [{ next: ".only { color: red }", expected: ".old {}" }]);
    assert.deepEqual(target.callbacks, []);

    await target.run('{"quickCss":".other {}","settings":null}');
    assert.match(target.replies.at(-1), /illisible/u);
    assert.equal(target.sheets.length, 1);
});

test("invalidates an unanswered native backup choice when the Discord account changes", async () => {
    const f = fixture({
        foregroundAccount: account, quickCss: ".local {}",
        offerFileDownload() { assert.fail("An expired backup choice reached the file dialog."); }
    });
    const saving = f.saveExport();
    f.setForeground(otherAccount);
    f.switchAccount(otherAccount);
    f.setForeground(account);
    f.switchAccount(account);
    f.sheets[0].resolve(2);
    await saving;
    assert.deepEqual(f.toasts, []);
});

test("local saving requires the file capability and active account and can save without a QuickCSS provider", async () => {
    const unavailable = () => assert.fail("This host has no active native save scope");
    assert.equal(fixture({ offerFileDownload: unavailable }).saveButton, undefined);
    assert.equal(fixture({ foregroundAccount: account }).saveButton, undefined);
    const signedOut = fixture({ foregroundAccount: null, offerFileDownload: unavailable });
    await signedOut.saveExport();
    assert.match(signedOut.toasts[0], /Compte Discord indisponible/);

    const settingsOnly = fixture({
        foregroundAccount: account,
        async offerFileDownload({ data }) {
            assert.deepEqual(Object.keys(JSON.parse(new TextDecoder().decode(data))), ["settings"]);
            return "cancelled";
        }
    });
    await settingsOnly.saveExport();
    assert.deepEqual(settingsOnly.toasts, []);

    const invalidCss = fixture({ foregroundAccount: account, quickCss: "a" + "\x00", offerFileDownload: unavailable });
    const saving = invalidCss.saveExport();
    invalidCss.sheets[0].resolve(0);
    await saving;
    assert.deepEqual(invalidCss.toasts, ["Impossible d’enregistrer le QuickCSS local dans la sauvegarde."]);
});

test("local saving holds its dialog slot and suppresses a late result after account changes or unload", async () => {
    for (const revoke of [
        f => {
            f.setForeground(otherAccount);
            f.switchAccount(otherAccount);
            f.setForeground(account);
            f.switchAccount(account);
        },
        f => f.unload()
    ]) {
        let finish;
        let offeredBytes;
        let saves = 0;
        const f = fixture({
            foregroundAccount: account,
            offerFileDownload({ data }) {
                saves++;
                offeredBytes = data;
                return new Promise(resolve => { finish = resolve; });
            }
        });
        const saving = f.saveExport();
        await f.saveExport();
        assert.equal(saves, 1);
        assert.match(f.toasts[0], /déjà en cours/);
        revoke(f);
        finish("saved");
        await saving;
        assert.equal(f.toasts.length, 1);
        assert.ok(offeredBytes.length && offeredBytes.every(byte => byte === 0));
    }

    let attempts = 0;
    const f = fixture({
        foregroundAccount: account,
        async offerFileDownload() { return ++attempts === 1 ? "exists" : "saved"; }
    });
    await f.saveExport();
    await f.saveExport();
    assert.deepEqual(f.toasts, ["Ce fichier existe déjà. Choisis un autre nom.", "Sauvegarde JSON enregistrée."]);
});

test("the native picker shares the attachment restore and zeroes selected bytes before preview", async () => {
    const data = Buffer.from("\uFEFF" + JSON.stringify({
        settings: { plugins: { UnitConverter: { myUnits: "metric" }, Unlisted: { secret: privateFixture } } },
        quickCss: ".choisi {}"
    }));
    const requests = [];
    const chooseLocalFile = options => { requests.push(options); return Promise.resolve(data); };
    assert.equal(fixture({ chooseLocalFile }).importExport, undefined);
    assert.equal(fixture({ foregroundAccount: account }).importExport, undefined);
    const f = fixture({ foregroundAccount: account, quickCss: ".ancien {}", chooseLocalFile });
    const running = f.importExport();
    assert.deepEqual(requests, [{ maxBytes: maxVencordExportBytes }]);
    await Promise.resolve();
    assert.equal(f.sheets.length, 1);
    assert.ok(data.every(byte => byte === 0));
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.equal(f.theme.css, ".ancien {}");
    assert.match(f.sheets[0].text, /impérial → métrique/);
    assert.doesNotMatch(f.sheets[0].text, new RegExp(privateFixture));
    assert.deepEqual(f.sheets[0].options, ["Appliquer les réglages", "Importer les réglages et le QuickCSS", "Importer le QuickCSS", "Annuler"]);
    f.sheets[0].resolve(1);
    await running;
    assert.equal(f.values.unitConverterUnits, "metric");
    assert.equal(f.theme.css, ".choisi {}");
    assert.match(f.toasts.at(-1), /1 réglage.*QuickCSS a été appliqué/);
});

test("the native selector and attachment consume one restore slot, and picker cancellation releases it", async () => {
    const selected = Promise.withResolvers();
    const source = '{"plugins":{"UnitConverter":{"myUnits":"metric"}}}';
    let opens = 0;
    const f = fixture({ foregroundAccount: account, chooseLocalFile() { opens++; return selected.promise; } });
    const first = f.importExport();
    await f.importExport();
    assert.equal(opens, 1);
    assert.match(f.toasts.at(-1), /déjà en cours/);
    await f.run(source);
    assert.match(f.replies.at(-1), /déjà en cours/);
    assert.equal(f.sheets.length, 0);

    selected.resolve(null);
    await first;
    assert.equal(f.toasts.length, 1);
    const legacy = f.run(source);
    assert.equal(f.sheets.length, 1);
    await f.importExport();
    assert.equal(opens, 1);
    f.sheets[0].resolve(1);
    await legacy;
    assert.equal(f.values.unitConverterUnits, "imperial");
});

test("migrates selected Vencord installation files after saving a recoverable local snapshot", async () => {
    const raw = Buffer.from(JSON.stringify({ plugins: {
        UnitConverter: { myUnits: "metric" }, Unlisted: { secret: privateFixture }
    } }));
    const css = Buffer.from(".nouveau {}");
    const requests = [], recoveries = [];
    const completed = Promise.withResolvers();
    const f = fixture({ foregroundAccount: account, quickCss: ".ancien {}",
        async chooseLocalFiles(options) {
            requests.push(options);
            return [{ filename: "Settings.json", data: raw }, { filename: "quickCss.css", data: css }];
        },
        offerFileDownload(file) {
            recoveries.push({ ...file, source: JSON.parse(Buffer.from(file.data).toString("utf8")) });
            return completed.promise;
        }
    });
    const running = f.migrateVencord();
    assert.match(f.sheets[0].text, /settings\.json.*quickCss\.css/);
    f.sheets[0].resolve(0);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [{ maxFiles: 2, maxBytes: maxVencordExportBytes }]);
    assert.ok(raw.every(byte => byte === 0) && css.every(byte => byte === 0));
    assert.match(f.sheets[1].text, /copie locale de récupération/);
    assert.doesNotMatch(f.sheets[1].text, new RegExp(privateFixture));
    f.sheets[1].resolve(f.sheets[1].options.indexOf("Importer les réglages et le QuickCSS"));
    await Promise.resolve();
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.equal(f.theme.css, ".ancien {}");
    const [{ filename, source, data }] = recoveries;
    assert.equal(filename, "midnightcord-avant-migration-vencord.json");
    assert.equal(source.settings.plugins.UnitConverter.myUnits, "imperial");
    assert.equal(source.quickCss, ".ancien {}");
    assert.equal(source.settings.plugins.Unlisted, undefined);
    completed.resolve("saved");
    await running;
    assert.ok(data.every(byte => byte === 0));
    assert.equal(f.values.unitConverterUnits, "metric");
    assert.equal(f.theme.css, ".nouveau {}");
    const recovering = f.run(JSON.stringify(source));
    f.sheets[2].resolve(f.sheets[2].options.indexOf("Importer les réglages et le QuickCSS"));
    await recovering;
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.equal(f.theme.css, ".ancien {}");
});

test("cancels the migration on a missing recovery, a stale setting or a switched foreground account", async () => {
    for (const result of ["exists", "cancelled", "changed", "account"]) {
        const open = Promise.withResolvers();
        const f = fixture({ foregroundAccount: account,
            async chooseLocalFiles() {
                return [{ filename: "settings.json", data: Buffer.from('{"plugins":{"UnitConverter":{"myUnits":"metric"}}}') }];
            },
            offerFileDownload() { return open.promise; }
        });
        const running = f.migrateVencord();
        f.sheets[0].resolve(0);
        await new Promise(resolve => setImmediate(resolve));
        f.sheets[1].resolve(0);
        await Promise.resolve();
        if (result === "changed") f.values.unitConverterUnits = "si";
        if (result === "account") f.setForeground(otherAccount);
        open.resolve(result === "changed" || result === "account" ? "saved" : result);
        await running;
        assert.equal(f.values.unitConverterUnits, result === "changed" ? "si" : "imperial");
        assert.deepEqual(f.callbacks, []);
        if (result === "exists") assert.match(f.toasts.at(-1), /Impossible d’enregistrer/);
        if (result === "changed") assert.match(f.toasts.at(-1), /ont changé/);
    }
});

test("requires both native pickers and rejects extra or duplicate source files before preview", async () => {
    const profiles = [() => fixture({ foregroundAccount: account, chooseLocalFiles() {} }),
        () => fixture({ foregroundAccount: account, offerFileDownload() {} })];
    for (const create of profiles) assert.equal(create().migrateVencord, undefined);
    const inputs = [
        ["quickCss.css"], ["settings.json", "Settings.json"], ["settings.json", "../quickCss.css"],
        ["settings.json", "extra.css"], ["settings.json", "quickCss.css", "extra.css"]
    ];
    for (const names of inputs) {
        const files = names.map(filename => ({ filename, data: Buffer.from('{"plugins":{}}') }));
        const f = fixture({ foregroundAccount: account,
            async chooseLocalFiles() { return files; },
            async offerFileDownload() { assert.fail("Invalid sources must never open the recovery picker"); }
        });
        const running = f.migrateVencord();
        f.sheets[0].resolve(0);
        await running;
        assert.equal(f.sheets.length, 1);
        assert.ok(files.every(({ data }) => data.every(byte => byte === 0)));
        assert.match(f.toasts.at(-1), /fichiers settings\.json et quickCss\.css valides/);
    }
});

test("installs selected Vencord themes independently, without activating or overwriting them", async () => {
    const calls = [], chosen = [];
    const files = ["orange.css", "olive.theme.css", "Ancien.css"].map(filename => ({ filename, data: Buffer.from("body {}") }));
    const f = fixture({ foregroundAccount: account,
        async chooseLocalFiles(options) { chosen.push(options); return files; },
        async offerFileDownload() { assert.fail("Adding a theme never replaces a local setting"); },
        async installLocalCssForForeground(owner, filename, data) {
            calls.push([owner, filename, Buffer.from(data).toString()]);
            if (filename === "olive.theme.css") return "exists";
            return filename === "Ancien.css" ? "invalid" : "installed";
        }
    });
    const running = f.migrateVencord();
    assert.deepEqual(f.sheets[0].options, ["Choisir les fichiers", "Installer des thèmes CSS", "Annuler"]);
    f.sheets[0].resolve(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(chosen, [{ maxFiles: 16, maxBytes: maxVencordExportBytes }]);
    assert.deepEqual(calls, []);
    assert.match(f.sheets[1].text, /orange.css.*olive.theme.css/s);
    f.sheets[1].resolve(0);
    await running;
    assert.deepEqual(calls, files.map(({ filename }) => [account, filename, "body {}"]));
    assert.deepEqual(f.theme.activations, []);
    assert.ok(files.every(({ data }) => data.every(byte => byte === 0)));
    assert.match(f.toasts.at(-1), /1 thème\(s\) installé.*1 fichier.*conservé.*1 thème\(s\) incompatible/);
});

test("rejects files that would install to the same Windows theme before confirming a migration", async () => {
    const files = ["Garden.css", "gArDeN.Theme.CSS"].map(filename => ({ filename, data: Buffer.from("body {}") }));
    const f = fixture({ foregroundAccount: account,
        async chooseLocalFiles() { return files; },
        async offerFileDownload() { assert.fail("No migration backup expected"); },
        async installLocalCssForForeground() { assert.fail("A collision must prevent every install"); }
    });
    const running = f.migrateVencord();
    f.sheets[0].resolve(1);
    await running;
    assert.equal(f.sheets.length, 1);
    assert.deepEqual(f.theme.activations, []);
    assert.ok(files.every(({ data }) => data.every(byte => byte === 0)));
    assert.match(f.toasts.at(-1), /thèmes distincts/);
});

test("stops a theme import on account change and rejects QuickCSS in the theme picker", async () => {
    for (const badFile of [false, true]) {
        const files = [
            { filename: badFile ? "quickCss.css" : "original.css", data: Buffer.from("body {}") },
            { filename: "next.css", data: Buffer.from("body {}") }
        ];
        let writes = 0;
        const inFlight = Promise.withResolvers();
        const f = fixture({ foregroundAccount: account,
            async chooseLocalFiles() { return files; },
            async offerFileDownload() { assert.fail("No migration backup expected"); },
            async installLocalCssForForeground() { writes++; return inFlight.promise; }
        });
        const work = f.migrateVencord();
        f.sheets[0].resolve(1);
        if (!badFile) {
            await new Promise(resolve => setImmediate(resolve));
            f.sheets[1].resolve(0);
            await Promise.resolve();
            f.setForeground(otherAccount);
            f.switchAccount(otherAccount);
            inFlight.resolve("installed");
        }
        await work;
        assert.equal(writes, badFile ? 0 : 1);
        assert.ok(files.every(({ data }) => data.every(byte => byte === 0)));
    }
});

test("the picker wipes stale input and rejects a foreground change during confirmation", async () => {
    const source = '{"plugins":{"UnitConverter":{"myUnits":"metric"}}}';
    const selected = Promise.withResolvers();
    const oldData = Buffer.from(source), nextData = Buffer.from(source);
    let opens = 0;
    const f = fixture({
        foregroundAccount: account,
        chooseLocalFile: () => ++opens === 1 ? selected.promise : Promise.resolve(nextData)
    });
    const stale = f.importExport();
    f.setForeground(otherAccount);
    selected.resolve(oldData);
    await stale;
    assert.ok(oldData.every(byte => byte === 0));
    assert.equal(f.sheets.length, 0);

    const current = f.importExport();
    await Promise.resolve();
    assert.equal(f.sheets.length, 1);
    assert.ok(nextData.every(byte => byte === 0));
    f.setForeground(account);
    f.sheets[0].resolve(0);
    await current;
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.deepEqual(f.toasts, []);
});

test("the native file picker rejects over-limit, malformed or unreadable exports without disclosing their contents", async () => {
    const malformed = Buffer.from("invalid " + privateFixture);
    const large = Buffer.alloc(maxVencordExportBytes + 1, 200);
    const inputs = [malformed, large];
    const f = fixture({ foregroundAccount: account, async chooseLocalFile() {
        if (inputs.length) return inputs.shift();
        throw new Error(privateFixture);
    } });
    await f.importExport();
    await f.importExport();
    await f.importExport();
    assert.equal(f.sheets.length, 0);
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.equal(malformed.every(byte => byte === 0), true);
    assert.equal(large.at(-1), 0);
    assert.match(f.toasts[0], /illisible/);
    assert.match(f.toasts[1], /8 Mio maximum/);
    assert.match(f.toasts[2], /Impossible d’ouvrir l’export JSON/);
    assert.doesNotMatch(f.toasts.join(" "), new RegExp(privateFixture));
});

test("restores a numeric latency threshold only when the host exposes its setter", async () => {
    const data = '{"plugins":{"MessageLatency":{"latency":0.75}}}';
    const stock = fixture();
    await stock.run(data);
    assert.equal(stock.values.messageLatencyThreshold, 2);
    assert.equal(stock.sheets.length, 0);
    assert.match(stock.replies.at(-1), /Seuil du délai des messages/);

    const compatible = fixture({ writableThreshold: true });
    const importSettings = compatible.run(data);
    assert.equal(compatible.values.messageLatencyThreshold, 2);
    assert.match(compatible.sheets[0].text, /2 → 0\.75/);
    compatible.sheets[0].resolve(0);
    await importSettings;
    assert.equal(compatible.values.messageLatencyThreshold, 0.75);
    assert.deepEqual(compatible.callbacks.map(({ key, value }) => ({ key, value })), [
        { key: "messageLatencyThreshold", value: 0.75 }
    ]);
});

const volumeBackup = '{"plugins":{"NotificationVolume":{"notificationVolume":0}}}';

function volumeRestoreFixture() {
    const calls = [];
    let finish;
    let unchanged = true;
    return {
        calls,
        finish(status) { finish(status); },
        changeLocal() { unchanged = false; },
        prepare(preferences) {
            const value = preferences.NotificationVolume?.notificationVolume;
            if (value === undefined) return [];
            calls.push(["preview", value]);
            return [{
                key: "sunbirdNotificationVolume",
                label: "Volume des notifications",
                preview: `Volume des notifications · 45 % → ${value} %`,
                previous: 45,
                isUnchanged: () => unchanged,
                begin() {
                    calls.push("request native approval");
                    return {
                        result: new Promise(resolve => { finish = resolve; }),
                        close() { calls.push("close"); }
                    };
                }
            }];
        }
    };
}

test("migrates only the chosen native setting after saving its exact portable recovery value", async () => {
    const nativeValues = { quietHoursEnabled: false, quietStart: 0, quietEnd: 480 };
    const nativeWrites = [];
    const wasm = registerWasmSettingsBackup({
        settings: {
            requestSidecarRead(id) {
                assert.equal(id, "Midnightcord-QuietHoursSounds");
                return { approved: Promise.resolve(true), read: () => ({ ...nativeValues }), close() {} };
            },
            requestSidecarWrite(...args) {
                const approval = Promise.withResolvers();
                nativeWrites.push({ args, approve: () => {
                    nativeValues[args[1]] = args[3];
                    approval.resolve("applied");
                } });
                return { result: approval.promise, close() {} };
            }
        },
        ui: { currentPlace: () => ({ currentUserId: account }) },
        onAccountSwitch() {},
        onUnload() {}
    });
    wasm.buttons.find(button => button.label === "Inclure les horaires du mode calme dans mes sauvegardes").onPress();
    await new Promise(resolve => setImmediate(resolve));

    const input = {
        QuietHours: { quietHoursEnabled: true, quietStart: "22:30", quietEnd: "07:00" },
        UnitConverter: { myUnits: "metric" }, Unlisted: { secret: privateFixture }
    };
    const saved = Promise.withResolvers();
    let recovery;
    let recoveryBytes;
    const f = fixture({ foregroundAccount: account, quickCss: ".ancien {}", prepareWasmRestore: wasm.prepareWasmRestore,
        async chooseLocalFiles() {
            return [
                { filename: "settings.json", data: Buffer.from(JSON.stringify({ plugins: input })) },
                { filename: "quickCss.css", data: Buffer.from(".nouveau {}") }
            ];
        },
        offerFileDownload({ filename, data }) {
            assert.equal(filename, "midnightcord-avant-migration-vencord.json");
            recoveryBytes = data;
            recovery = JSON.parse(new TextDecoder().decode(data));
            return saved.promise;
        }
    });
    const migration = f.migrateVencord();
    f.sheets[0].resolve(0);
    await new Promise(resolve => setImmediate(resolve));
    const preview = f.sheets[1];
    assert.match(preview.text, /Début · 00:00 → 22:30/u);
    preview.resolve(preview.options.indexOf("Heures calmes · Début"));
    await Promise.resolve();
    assert.deepEqual(recovery, { settings: { plugins: { QuietHours: { quietStart: "00:00" } } } });
    assert.deepEqual(nativeWrites, []);

    saved.resolve("saved");
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(recoveryBytes.length && recoveryBytes.every(byte => byte === 0));
    assert.deepEqual(nativeWrites[0].args, ["Midnightcord-QuietHoursSounds", "quietStart", 0, 1350]);
    nativeWrites[0].approve();
    await migration;
    assert.deepEqual(nativeValues, { quietHoursEnabled: false, quietStart: 1350, quietEnd: 480 });
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.deepEqual(f.theme.writes, []);

    const restoring = f.run(JSON.stringify(recovery));
    assert.deepEqual(f.sheets[2].options, ["Heures calmes · Début", "Annuler"]);
    f.sheets[2].resolve(0);
    await Promise.resolve();
    assert.deepEqual(nativeWrites[1].args, ["Midnightcord-QuietHoursSounds", "quietStart", 1350, 0]);
    nativeWrites[1].approve();
    await restoring;
    assert.equal(nativeValues.quietStart, 0);
});

test("Vencord recovery saves the Classic numeric server counter mode and restores its exact native token", async () => {
    const id = "Midnightcord-ServerListIndicators";
    const nativeValues = { mode: "friends", useCompact: false, showServerListIndicators: true };
    const writes = [];
    const wasm = registerWasmSettingsBackup({
        settings: {
            requestSidecarRead(peer) {
                assert.equal(peer, id);
                return { approved: Promise.resolve(true), read: () => ({ ...nativeValues }), close() {} };
            },
            requestSidecarWrite(...args) {
                const approval = Promise.withResolvers();
                writes.push({ args, approve() {
                    nativeValues[args[1]] = args[3];
                    approval.resolve("applied");
                } });
                return { result: approval.promise, close() {} };
            }
        },
        ui: { currentPlace: () => ({ currentUserId: account }) },
        onAccountSwitch() {},
        onUnload() {}
    }, true);
    wasm.buttons.find(button => button.label === "Inclure les réglages des compteurs de la liste des serveurs dans mes sauvegardes").onPress();
    await new Promise(resolve => setImmediate(resolve));

    const save = Promise.withResolvers();
    let recovery;
    const f = fixture({
        foregroundAccount: account,
        prepareWasmRestore: wasm.prepareWasmRestore,
        async chooseLocalFiles() {
            return [{ filename: "settings.json", data: Buffer.from(JSON.stringify({
                plugins: { ServerListIndicators: { enabled: false, mode: 3, useCompact: true } }
            })) }];
        },
        offerFileDownload({ filename, data }) {
            assert.equal(filename, "midnightcord-avant-migration-vencord.json");
            recovery = JSON.parse(new TextDecoder().decode(data));
            return save.promise;
        }
    });
    const migration = f.migrateVencord();
    f.sheets[0].resolve(0);
    await new Promise(resolve => setImmediate(resolve));
    const label = "Compteurs de la liste des serveurs · Compteurs affichés";
    assert.match(f.sheets[1].text, /Amis en ligne → Amis en ligne et serveurs/u);
    f.sheets[1].resolve(f.sheets[1].options.indexOf(label));
    await Promise.resolve();
    assert.deepEqual(recovery, { settings: { plugins: { ServerListIndicators: { mode: 2 } } } });
    assert.deepEqual(writes, []);
    save.resolve("saved");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(writes[0].args, [id, "mode", "friends", "both"]);
    writes[0].approve();
    await migration;

    const restoring = f.run(JSON.stringify(recovery));
    assert.deepEqual(f.sheets[2].options, [label, "Annuler"]);
    f.sheets[2].resolve(0);
    await Promise.resolve();
    assert.deepEqual(writes[1].args, [id, "mode", "both", "friends"]);
    writes[1].approve();
    await restoring;
    assert.deepEqual(nativeValues, { mode: "friends", useCompact: false, showServerListIndicators: true });
});

test("stale plans, account changes and unsaved recovery block the native migration write", async () => {
    for (const result of ["stale preview", "stale after save", "different account", "cancelled", "exists", "save error"]) {
        const volume = volumeRestoreFixture();
        const saved = Promise.withResolvers();
        let recoveryBytes;
        const f = fixture({ foregroundAccount: account, prepareWasmRestore: volume.prepare,
            async chooseLocalFiles() { return [{ filename: "settings.json", data: Buffer.from(volumeBackup) }]; },
            offerFileDownload({ data }) { recoveryBytes = data; return saved.promise; }
        });
        const migration = f.migrateVencord();
        f.sheets[0].resolve(0);
        await new Promise(resolve => setImmediate(resolve));
        if (result === "stale preview") volume.changeLocal();
        f.sheets[1].resolve(0);
        await Promise.resolve();
        if (result === "stale preview") {
            assert.equal(recoveryBytes, undefined);
        } else {
            assert.ok(recoveryBytes.length);
            if (result === "stale after save") volume.changeLocal();
            if (result === "different account") f.setForeground(otherAccount);
            if (result === "save error") saved.reject(new Error(privateFixture));
            else saved.resolve(result === "cancelled" || result === "exists" ? result : "saved");
        }
        await migration;
        assert.deepEqual(volume.calls, [["preview", 0]]);
        if (recoveryBytes) assert.ok(recoveryBytes.every(byte => byte === 0));
        if (result.startsWith("stale")) assert.match(f.toasts.at(-1), /réglage .*changé/u);
        if (result === "different account" || result === "cancelled") assert.deepEqual(f.toasts, []);
        assert.doesNotMatch(f.toasts.join("\n"), new RegExp(privateFixture));
    }
});

test("volume zero uses its own consent only and leaves other local restore actions untouched", async () => {
    const volume = volumeRestoreFixture();
    const f = fixture({ foregroundAccount: account, writableWasmVolume: true, quickCss: ".old {}", prepareWasmRestore: volume.prepare });
    const data = JSON.stringify({
        settings: { plugins: { NotificationVolume: { notificationVolume: 0 }, UnitConverter: { myUnits: "metric" } } },
        quickCss: ".new {}"
    });
    const running = f.run(data);
    assert.deepEqual(volume.calls, [["preview", 0]]);
    assert.match(f.sheets[0].text, /Volume des notifications · 45 % → 0 %/u);
    assert.deepEqual(f.sheets[0].options, [
        "Appliquer les réglages", "Importer les réglages et le QuickCSS", "Importer le QuickCSS", "Volume des notifications", "Annuler"
    ]);
    f.sheets[0].resolve(3);
    await Promise.resolve();
    assert.deepEqual(volume.calls, [["preview", 0], "request native approval"]);
    assert.deepEqual(f.replies, []);
    volume.finish("applied");
    await running;
    assert.deepEqual(f.replies, ["Le réglage du module Rust a été enregistré."]);
    assert.deepEqual(volume.calls, [["preview", 0], "request native approval", "close"]);
    assert.equal(f.values.sunbirdNotificationVolume, 45);
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.deepEqual(f.theme.writes, []);
    assert.deepEqual(f.callbacks, []);
});

test("volume remains outside the JS setter plan and requires a foreground account and a valid explicit value", async () => {
    const volume = volumeRestoreFixture();
    const noForeground = fixture({ writableWasmVolume: true, prepareWasmRestore: volume.prepare });
    await noForeground.run(volumeBackup);
    assert.equal(noForeground.values.sunbirdNotificationVolume, 45);
    assert.deepEqual(noForeground.sheets, []);
    const foreground = fixture({ foregroundAccount: account, prepareWasmRestore: volume.prepare });
    await foreground.run('{"plugins":{"NotificationVolume":{"notificationVolume":101}}}');
    await foreground.run('{"plugins":{"NotificationVolume":{"unrelated":5}}}');
    assert.deepEqual(foreground.sheets, []);
    assert.deepEqual(volume.calls, []);
});

test("cancel, local changes or a lost foreground block the native volume request", async () => {
    for (const scenario of ["cancel", "local change", "foreground change"]) {
        const volume = volumeRestoreFixture();
        const f = fixture({ foregroundAccount: account, prepareWasmRestore: volume.prepare });
        const running = f.run(volumeBackup);
        if (scenario === "local change") volume.changeLocal();
        if (scenario === "foreground change") f.setForeground(otherAccount);
        f.sheets[0].resolve(scenario === "cancel" ? 1 : 0);
        await running;
        assert.deepEqual(volume.calls, [["preview", 0]]);
        if (scenario === "local change") assert.match(f.replies.at(-1), /réglage a changé pendant l’aperçu/u);
        else assert.deepEqual(f.replies, []);
    }
});

test("denial and late results after an account switch or unload only close their own request", async () => {
    for (const scenario of ["denied", "switched account", "unloaded"]) {
        const volume = volumeRestoreFixture();
        const f = fixture({ foregroundAccount: account, prepareWasmRestore: volume.prepare });
        const running = f.run(volumeBackup);
        f.sheets[0].resolve(0);
        await Promise.resolve();
        assert.deepEqual(volume.calls, [["preview", 0], "request native approval"]);
        if (scenario === "switched account") f.switchAccount(otherAccount);
        if (scenario === "unloaded") f.unload();
        volume.finish(scenario === "denied" ? "denied" : "applied");
        await running;
        assert.deepEqual(volume.calls, [["preview", 0], "request native approval", "close"]);
        assert.deepEqual(f.replies, []);
    }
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

test("the restore command accepts formatted exports above the portable settings bound", async () => {
    const plugins = {};
    const textSettings = {
        ToneIndicators: "!", WriteUpperCase: "http, https, ok", CustomTimestamps: "[日] YYYY-MM-DD " + "時".repeat(60),
        MessageNotifier: "222222222222222221", PolishWording: "ok,brb", AnonymiseFileNames: "copie", AutoZipper: ".psd,.blend"
    };
    for (const field of portableSettingFields) {
        const value = field.validateText ? textSettings[field.plugin] : field.choices ? field.choices[0] : field.validateNumber ? 2 : false;
        writePortableSetting(plugins[field.plugin] ??= {}, field, value);
    }
    const data = JSON.stringify({ plugins }, null, 2);
    const size = Buffer.byteLength(data);
    assert.ok(size > 4_096 && size <= maxPortableSettingsBytes);
    const padded = data + " ".repeat(maxPortableSettingsBytes - size + 8_192);
    const local = fixture({ writableTimestamp: true });
    await local.run(" ".repeat(maxVencordExportBytes + 1));
    assert.equal(local.sheets.length, 0);
    assert.match(local.replies.at(-1), /8 Mio maximum/);
    const pending = local.run(padded);
    assert.match(local.sheets[0].text, /Format d’horodatage/);
    local.sheets[0].resolve(0);
    await pending;
    assert.equal(local.values.customTimestampsCozyFormat, plugins.CustomTimestamps.formats.cozyFormat);
});

const existingCss = ".existing {color: red}";
const importedCss = ".new {color: blue}";
const combinedExport = quickCss => JSON.stringify({
    settings: { plugins: { UnitConverter: { myUnits: "metric" }, MessageReminders: { enabled: true } } }, quickCss
});

test("a Vencord export can apply settings and QuickCSS together without applying either during preview", async () => {
    const f = fixture({ quickCss: existingCss, writableSwitches: ["messageRemindersEnabled"] });
    const pending = f.run(combinedExport(importedCss));
    assert.deepEqual(f.sheets[0].options, ["Appliquer les réglages", "Importer les réglages et le QuickCSS", "Importer le QuickCSS", "Annuler"]);
    assert.match(f.sheets[0].text, /impérial → métrique/);
    assert.ok(f.sheets[0].text.includes(importedCss));
    assert.equal(f.theme.css, existingCss);
    assert.equal(f.values.unitConverterUnits, "imperial");
    f.sheets[0].resolve(1);
    await pending;
    assert.deepEqual(f.theme.writes, [{ next: importedCss, expected: existingCss }]);
    assert.equal(f.values.unitConverterUnits, "metric");
    assert.match(f.replies.at(-1), /QuickCSS a été appliqué/);
});

test("CSS-only imports and explicit empty sheets are separate from settings", async () => {
    const f = fixture({ quickCss: existingCss });
    const onlyCss = f.run(combinedExport(importedCss));
    f.sheets[0].resolve(2);
    await onlyCss;
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.equal(f.theme.css, importedCss);
    const clearCss = f.run(JSON.stringify({ settings: { plugins: {} }, quickCss: "" }));
    assert.match(f.sheets[1].text, /effacera le QuickCSS/);
    assert.deepEqual(f.sheets[1].options, ["Importer le QuickCSS", "Annuler"]);
    f.sheets[1].resolve(0);
    await clearCss;
    assert.equal(f.theme.css, "");
});

test("unsupported or concurrently changed QuickCSS never causes a partial migration", async () => {
    const stock = fixture();
    const settingsOnly = stock.run(combinedExport(importedCss));
    assert.deepEqual(stock.sheets[0].options, ["Appliquer", "Annuler"]);
    assert.match(stock.sheets[0].text, /permet de le modifier/);
    stock.sheets[0].resolve(0);
    await settingsOnly;
    assert.equal(stock.values.unitConverterUnits, "metric");
    assert.deepEqual(stock.theme.writes, []);

    const f = fixture({ quickCss: existingCss });
    const stale = f.run(combinedExport(importedCss));
    f.theme.css = ".concurrent {}";
    f.sheets[0].resolve(1);
    await stale;
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.equal(f.theme.css, ".concurrent {}");
    assert.deepEqual(f.theme.writes, []);
});

test("a failed settings write rolls back the QuickCSS part of the same import", async () => {
    const f = fixture({ quickCss: existingCss, writableSwitches: ["messageRemindersEnabled"], failingKey: "messageRemindersEnabled" });
    const pending = f.run(combinedExport(importedCss));
    f.sheets[0].resolve(1);
    await pending;
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.equal(f.theme.css, existingCss);
    assert.deepEqual(f.theme.writes.map(({ next }) => next), [importedCss, existingCss]);
    assert.match(f.replies.at(-1), /QuickCSS précédent a été rétabli/);
});

const ocean = "Ocean.theme.css";
const forest = "Forest.theme.css";
const missing = "Absent.theme.css";
const themeExport = JSON.stringify({
    settings: {
        plugins: { UnitConverter: { myUnits: "metric" } },
        enabledThemes: ["Forest.css", forest, missing],
        themeLinks: ["https://themes.example.test/unused.theme.css?key=private-fixture"]
    },
    quickCss: importedCss
});

test("the file restore offers a separate opt-in theme selection while preserving the other action choices", async () => {
    const f = fixture({ installedThemes: [ocean, forest], activeTheme: ocean, quickCss: existingCss });
    const pending = f.run(themeExport);
    const initial = f.sheets[0];
    assert.deepEqual(initial.options, ["Appliquer les réglages", "Importer les réglages et le QuickCSS", "Importer le QuickCSS", "Choisir un thème installé", "Annuler"]);
    assert.match(initial.text, /1 référence\(s\) à un fichier absent/);
    assert.doesNotMatch(initial.text, /example\.test|private-fixture/);
    initial.resolve(3);
    await Promise.resolve();
    assert.deepEqual(f.theme.activations, []);
    assert.deepEqual(f.sheets[1].options, [`Activer ${forest}`, "Annuler"]);
    assert.match(f.sheets[1].text, /Thème de base actuel · Ocean\.theme\.css/);
    f.sheets[1].resolve(0);
    await pending;
    assert.deepEqual(f.theme.activations, [forest]);
    assert.equal(f.theme.css, existingCss);
    assert.equal(f.values.unitConverterUnits, "imperial");
    assert.match(f.replies.at(-1), /thème installé a été activé/);

    const combined = fixture({ installedThemes: [ocean, forest], activeTheme: ocean, quickCss: existingCss });
    const importingSettings = combined.run(themeExport);
    combined.sheets[0].resolve(1);
    await importingSettings;
    assert.deepEqual(combined.theme.activations, []);
    assert.equal(combined.theme.css, importedCss);
    assert.equal(combined.values.unitConverterUnits, "metric");
});

test("an installed theme can be activated with the stock API while missing or stale files are left untouched", async () => {
    const stock = fixture({ installedThemes: [ocean, forest], activeTheme: ocean });
    const pending = stock.run(themeExport);
    assert.match(stock.sheets[0].text, /QuickCSS nécessite une version Sunbird/);
    stock.sheets[0].resolve(1);
    await Promise.resolve();
    stock.theme.localThemes = [ocean];
    stock.sheets[1].resolve(0);
    await pending;
    assert.deepEqual(stock.theme.activations, []);
    assert.match(stock.replies.at(-1), /fichier choisi a changé/);

    const unavailable = fixture({ installedThemes: [ocean], activeTheme: ocean });
    const unmatched = unavailable.run(themeExport);
    assert.deepEqual(unavailable.sheets[0].options, ["Appliquer", "Annuler"]);
    assert.match(unavailable.sheets[0].text, /Aucun thème de cet export n’est installé/);
    unavailable.sheets[0].resolve(1);
    await unmatched;
    assert.deepEqual(unavailable.theme.activations, []);
});
