/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";

import { startMidnightcord } from "../index.mjs";
import preferencesModule from "../preferences.ts";

const { readSunbirdPreferences } = preferencesModule;

test("the importer carries only supported non-secret preferences from an exported backup", () => {
    const backup = {
        settings: {
            cloud: { token: "fixture-private-placeholder" },
            plugins: {
                UnitConverter: { myUnits: "metric", enabled: true, credential: "fixture-private-placeholder" },
                NormalizeMessageLinks: { enabled: true },
                CustomTimestamps: {
                    enabled: true, formats: { cozyFormat: "[Date] DD/MM/YYYY", sameDayFormat: "\u202EHH:mm", tooltipFormat: "HH:mm", lastWeekFormat: "Y".repeat(81) }
                },
                ToneIndicators: { enabled: true, customIndicators: "custom=fixture-private-placeholder" },
                FontLoader: { enabled: false, selectedFont: "fixture-private-placeholder" },
                GifTeams: { enabled: true, teamName: "fixture-private-placeholder" }
            }
        },
        dataStore: { "Backpack.packed": ["some other plugin"] },
        quickCss: ".fixture{}"
    };
    const preferences = readSunbirdPreferences("\uFEFF" + JSON.stringify(backup));
    assert.deepEqual(preferences, {
        UnitConverter: { enabled: true, myUnits: "metric" },
        NormalizeMessageLinks: { enabled: true },
        CustomTimestamps: { enabled: true, formats: { cozyFormat: "[Date] DD/MM/YYYY" } },
        ToneIndicators: { enabled: true },
        FontLoader: { enabled: false }
    });
    assert.deepEqual(readSunbirdPreferences('{"plugins":{"UnitConverter":{"enabled":true}}}'), {
        UnitConverter: { enabled: true, myUnits: "imperial" }
    });
    assert.deepEqual(readSunbirdPreferences('{"plugins":{"UnitConverter":{"enabled":"false","myUnits":"unknown"}}}'), {});
    assert.throws(() => readSunbirdPreferences('{"plugins":{"__proto__":{}}}'), /clé interdite/);
});

test("the local build imports only the supported Classic role tint settings", () => {
    const source = JSON.stringify({ plugins: {
        RoleColorEverywhere: { enabled: true, colorChatMessages: true, messageSaturation: 40, colorPollResults: true }
    } });
    assert.deepEqual(readSunbirdPreferences(source), { RoleColorEverywhere: { messageSaturation: 40 } });
    assert.deepEqual(readSunbirdPreferences(source, { includeLocalRoleColor: true }), {
        RoleColorEverywhere: { enabled: true, colorChatMessages: true, messageSaturation: 40 }
    });
    const disabled = JSON.stringify({ plugins: {
        RoleColorEverywhere: { enabled: false, colorChatMessages: true, messageSaturation: 101 }
    } });
    assert.deepEqual(readSunbirdPreferences(disabled, { includeLocalRoleColor: true }), {
        RoleColorEverywhere: { enabled: false, colorChatMessages: true }
    });
});

test("Sunbird receives one live settings page for the native Backpack and its tools", async () => {
    let calls = 0;
    let schema;
    let page;
    let composer;
    const actions = new Map();
    const settings = {};
    const sheets = [];
    const host = {
        settings: {
            define(definitions) {
                calls++;
                schema = definitions;
                for (const [key, spec] of Object.entries(definitions)) settings[key] = spec.default;
                return settings;
            }
        },
        ui: {
            addComposerButton(options) { composer = options; },
            addMessageAction(options) { actions.set(options.label, options); },
            openPage(options) { page = options; },
            copy() {},
            async showSheet(options) {
                sheets.push(options);
                return options.options ? 0 : -1;
            }
        },
        onUnload() {}
    };
    startMidnightcord(host, { UnitConverter: { enabled: true, myUnits: "metric" }, NormalizeMessageLinks: { enabled: true } });

    assert.equal(calls, 1);
    assert.equal(schema.unitConverterUnits.default, "metric");
    assert.equal(schema.normalizeMessageLinksEnabled.default, true);
    assert.equal(page, undefined);
    composer.onPress();
    assert.equal(page.title, "Midnightcord Backpack");
    assert(page.sections.some(section => section.title === "Convertisseur d’unités"));

    const action = actions.get("Convertir les unités");
    const ctx = { message: { content: "0°C" } };
    assert.equal(action.visible(ctx), true);
    const configButton = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Choisir les unités");
    await configButton.onPress();
    assert.equal(settings.unitConverterUnits, "imperial");
    await action.onPress(ctx);
    assert.match(sheets.at(-1).text, /32\.00°F/);
    settings.unitConverterEnabled = false;
    assert.equal(action.visible(ctx), false);
});

test("modules can be enabled from the native Midnightcord settings without a slash command", () => {
    for (const writable of [true, false]) {
        const pages = [];
        const actions = new Map();
        const value = new Map();
        let definitions;
        let writes = 0;
        const host = {
            settings: { define(schema) {
                definitions = schema;
                const settings = {};
                for (const [key, spec] of Object.entries(schema)) {
                    value.set(key, spec.default);
                    Object.defineProperty(settings, key, {
                        get: () => value.get(key),
                        ...((writable || spec.type === "select") && { set(next) { writes++; value.set(key, next); } })
                    });
                }
                return settings;
            } },
            ui: {
                addComposerButton() { return () => {}; },
                addMessageAction(action) { actions.set(action.label, action); return () => {}; },
                openPage(spec) { pages.push(spec); return { close() {} }; },
                copy() {}, async showSheet() { return -1; }
            },
            onUnload() {}
        };
        startMidnightcord(host);
        assert.equal(definitions.midnightcordPlugins.type, "button");
        assert.equal(definitions.unitConverterEnabled.type, "switch");
        assert.equal(value.get("unitConverterEnabled"), false);
        definitions.midnightcordPlugins.onPress();
        const catalog = pages.at(-1);
        assert.ok(catalog.sections.some(section => section.title === "Convertisseur d’unités" && /Désactivé/.test(section.text)));
        const activate = catalog.sections.flatMap(section => section.buttons ?? []).find(
            button => button.label.startsWith("Activer") && button.label.includes("Convertisseur d’unités")
        );
        assert.equal(writes, 0);
        const context = { message: { content: "0°C" } };
        if (writable) {
            assert.ok(activate, "the native writable switch appears in the settings catalog");
            activate.onPress();
            assert.equal(value.get("unitConverterEnabled"), true);
            assert.equal(writes, 1);
            assert.equal(actions.get("Convertir les unités").visible(context), true);
            activate.onPress();
            assert.equal(writes, 1, "the old page cannot toggle the setting");
        } else {
            assert.equal(activate, undefined);
            value.set("unitConverterEnabled", true);
            definitions.unitConverterEnabled.onChange?.(true);
            assert.equal(actions.get("Convertir les unités").visible(context), true, "the native switch works on older runtimes");
        }
    }
});

test("the saved StealthMode setting conceals Backpack at startup and the shortcut restores it", () => {
    const buttons = new Map();
    const shortcuts = new Map();
    const unload = [];
    let mounts = 0;
    let closed = 0;
    let page;
    const settings = { stealthModeVisibility: "hidden", compactModeLayout: "compact" };
    startMidnightcord({
        settings: {
            define(definitions) {
                for (const [key, spec] of Object.entries(definitions)) if (!Object.hasOwn(settings, key)) settings[key] = spec.default;
                return settings;
            }
        },
        ui: {
            addComposerButton(options) {
                buttons.set(options.label, options);
                mounts++;
                return () => buttons.delete(options.label);
            },
            addShortcut(options) { shortcuts.set(options.key, options); return () => shortcuts.delete(options.key); },
            addMessageAction() { return () => {}; },
            openPage(spec) { page = spec; return { close() { closed++; } }; },
            async showSheet() { return -1; },
            async choose() { return -1; },
            copy() {}
        },
        onAccountSwitch() {},
        onUnload(handler) { unload.push(handler); }
    });
    assert.equal(mounts, 0);
    const shortcut = shortcuts.get("h");
    assert.ok(shortcut.ctrl && shortcut.shift);
    shortcut.run();
    const backpack = buttons.get("Backpack");
    assert.ok(backpack);
    backpack.onPress({ currentUserId: "123456789012345678", channelId: null });
    assert.equal(page.title, "Midnightcord Backpack");
    const hide = page.sections.flatMap(section => section.buttons ?? []).find(item => item.label === "Masquer les boutons Midnightcord");
    hide.onPress();
    assert.equal(settings.stealthModeVisibility, "hidden");
    assert.equal(buttons.has("Backpack"), false);
    assert.equal(closed, 1);
    shortcut.run();
    assert.ok(buttons.has("Backpack"));
    hide.onPress();
    assert.equal(settings.stealthModeVisibility, "visible");
    unload.forEach(handler => handler());
    assert.equal(buttons.has("Backpack"), false);
    assert.equal(shortcuts.has("h"), false);
});

test("the composer eye, compact layout and StealthMode keep the right native buttons reachable", async () => {
    const buttons = new Set();
    const shortcuts = new Map();
    const unload = [];
    const settings = {};
    let schema;
    let page;
    const context = { currentUserId: "123456789012345678", channelId: "223456789012345678" };
    startMidnightcord({
        settings: {
            define(definitions) {
                schema = definitions;
                for (const [key, spec] of Object.entries(definitions)) settings[key] = spec.default;
                return settings;
            }
        },
        messages: { onSend() { return () => {}; } },
        ui: {
            addComposerButton(options) {
                const button = { ...options };
                buttons.add(button);
                return Object.assign(() => buttons.delete(button), { update(patch) { Object.assign(button, patch); } });
            },
            addShortcut(options) { shortcuts.set(options.key, options); return () => shortcuts.delete(options.key); },
            addMessageAction() { return () => {}; },
            openPage(spec) { page = spec; return { close() {} }; },
            async showSheet() { return -1; },
            async choose() { return 0; },
            copy() {}
        },
        onAccountSwitch() {},
        onUnload(handler) { unload.push(handler); }
    }, { HideChatButtons: { enabled: true, open: false, color: true }, Signature: { enabled: true } });
    const find = label => [...buttons].find(button => button.label === label);
    const signatureLabel = "Mettre la signature en pause";
    assert.ok(find("Backpack"));
    assert.equal(find(signatureLabel), undefined);
    assert.equal(buttons.size, 2);
    const eye = find("Afficher les boutons du composeur");
    assert.ok(eye);
    eye.onPress(context);
    assert.ok(find(signatureLabel));

    shortcuts.get("h").run();
    assert.equal(buttons.size, 0);
    shortcuts.get("h").run();
    assert.ok(find("Backpack"));
    assert.ok(find(signatureLabel));

    settings.compactModeLayout = "compact";
    schema.compactModeLayout.onChange();
    assert.deepEqual([...buttons].map(button => button.label), ["Backpack"]);
    find("Backpack").onPress(context);
    assert.ok(page.sections.flatMap(section => section.buttons ?? []).some(button => button.label === "Ouvrir les actions regroupées"));
    unload.forEach(handler => handler());
    assert.equal(buttons.size, 0);
});

test("a host without the native interfaces fails before registering anything", () => {
    assert.throws(() => startMidnightcord({ ui: {}, settings: {} }), /interfaces requises/);
});


test("the compiled plugin runs the new adapters with imported settings and no browser globals", async () => {
    const preferences = readSunbirdPreferences(JSON.stringify({
        plugins: {
            MessageReminders: { enabled: true },
            SecretGuard: { enabled: true },
            CopyEmojiMarkdown: { enabled: true },
            UncompressedImages: { enabled: true }
        }
    }));
    const { outputFiles } = await build({
        entryPoints: [fileURLToPath(new URL("../entry.mjs", import.meta.url))],
        bundle: true,
        write: false,
        format: "iife",
        platform: "neutral",
        target: "es2020",
        define: { MIDNIGHTCORD_SUNBIRD_PREFERENCES: JSON.stringify(preferences) }
    });

    const actions = new Map();
    const settings = {};
    const pages = [];
    const clipboard = [];
    const notices = [];
    const commands = new Map();
    const switchHandlers = [];
    const unloadHandlers = [];
    const opened = [];
    const reads = [];
    let currentPlace;
    let selectedMessage;
    let composer;
    let preSend;

    const phoenix = {
        gateway: { messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        on() {},
        discord: {
            async getForForeground(account, route) {
                reads.push([account, route]);
                return { ok: true, status: 200, text: () => JSON.stringify(selectedMessage) };
            }
        },
        storage: { get() {}, set() {} },
        sleep: () => new Promise(() => {}),
        onAccountSwitch(handler) { switchHandlers.push(handler); },
        onUnload(handler) { unloadHandlers.push(handler); },
        commands: { register(command) { commands.set(command.name, command); } },
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                let units = settings.unitConverterUnits;
                Object.defineProperty(settings, "unitConverterUnits", { get: () => units, set: value => { units = value; } });
                return settings;
            }
        },
        messages: {
            onSend(handler) { preSend = handler; return () => {}; }
        },
        ui: {
            addComposerButton(options) { composer = options; },
            addMessageAction(options) {
                actions.set(options.label, options);
                return () => actions.delete(options.label);
            },
            openPage(options) { pages.push(options); return { close() {} }; },
            currentPlace: () => currentPlace,
            openUrl(url) { opened.push(url); },
            copy(text) { clipboard.push(text); },
            async showSheet({ title }) { return title === "Restauration Cloud" ? 0 : -1; },
            notify() { return () => {}; },
            toast(text) { notices.push(text); }
        }
    };
    const realm = { phoenix };
    runInNewContext(outputFiles[0].text, realm);
    assert.equal(settings.messageRemindersEnabled, true);
    assert.equal(settings.secretGuardEnabled, true);
    assert.equal(settings.copyEmojiMarkdownEnabled, true);

    const context = {
        currentUserId: "123456789012345678",
        channelId: "123456789012345679",
        guildId: "123456789012345681",
        messageId: "123456789012345680",
        message: {
            id: "123456789012345680",
            channel_id: "123456789012345679",
            guild_id: "123456789012345681",
            content: "<a:wave:123456789012345682>"
        }
    };
    currentPlace = context;
    composer.onPress(context);
    assert(pages[0].sections.some(section => /rappel/i.test(section.title ?? "")));
    assert([...actions.keys()].some(label => /rappel/i.test(label)));

    await commands.get("midnightcord-restaurer").execute("", {
        ...context,
        options: { fichier: { data: runInNewContext('Uint8Array.from(\'{"plugins":{"UnitConverter":{"myUnits":"metric"}}}\', char => char.charCodeAt(0))', realm) } },
        reply() {}
    });
    assert.equal(settings.unitConverterUnits, "metric");

    const copy = actions.get("Copier les émojis en Markdown");
    assert.equal(copy.visible(context), true);
    copy.onPress(context);
    assert.deepEqual(clipboard, ["<a:wave:123456789012345682>"]);

    const attachmentId = "123456789012345751";
    const original = `https://cdn.discordapp.com/attachments/${context.channelId}/${attachmentId}/example.png`;
    selectedMessage = { ...context.message, attachments: [{
        id: attachmentId, filename: "example.png", url: original, width: 1200, height: 800, content_type: "image/png"
    }] };
    const imageContext = { ...context, message: selectedMessage };
    const imageAction = [...actions.values()].find(action => action.label.includes("l’image originale"));
    assert.equal(settings.uncompressedImagesEnabled, true);
    assert.equal(imageAction?.visible(imageContext), true);
    imageAction.onPress(imageContext);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads, [[context.currentUserId, `/channels/${context.channelId}/messages/${context.messageId}`]]);
    assert.deepEqual(opened, [original]);
    switchHandlers.forEach(handler => handler("123456789012345683"));
    copy.onPress(context);
    assert.equal(clipboard.length, 1);

    assert.equal(preSend("Bonjour"), undefined);
    const demoKey = "ghp_aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY";
    assert.equal(preSend(demoKey), false);
    settings.textReplaceEnabled = true;
    settings.textReplaceStringRules = JSON.stringify([{ find: "draftMarker", replace: "native-marker" }]);
    settings.textReplaceRegexRules = JSON.stringify([{ find: "/^native-marker$/i", replace: demoKey }]);
    assert.equal(preSend("draftMarker", context), false, "SecretGuard checks the final transformed draft");
    assert.equal(preSend("draftMarker", { ...context, channelId: "1102784112584040479" }), undefined);
    assert.match(notices.at(-1), /clé API/);
    assert(!notices.at(-1).includes(demoKey));
    settings.secretGuardEnabled = false;
    assert.equal(preSend(demoKey), undefined);
    unloadHandlers.forEach(handler => handler());
});
