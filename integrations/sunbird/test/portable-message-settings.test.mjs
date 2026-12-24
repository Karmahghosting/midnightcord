/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerCloudSettingsImport } from "../cloud-settings-import.mts";
import { encryptedMessageIterations } from "../encrypted-message-options.mjs";
import { ghostedAgeChoices } from "../ghosted-options.mjs";
import { registerMessageLatency } from "../message-latency.mts";
import { registerPolishWording } from "../polish-wording.mts";
import { isPortableSettingValue, maxPortableSettingsBytes, portableSettingFields, slowCallThresholds, writePortableSetting } from "../portable-settings.mjs";
import preferencesModule from "../preferences.ts";
import { registerSendTimestamps } from "../send-timestamps.mts";
import { registerShowMeYourName } from "../show-me-your-name.mts";
import { registerTextReplace } from "../text-replace.mts";
import { registerTextReplaceRegex } from "../text-replace-regex.mts";
import { registerToneIndicators } from "../tone-indicators.mts";
import { readClassicUrlPatterns, urlHighlighterLimits } from "../url-highlighter-settings.mjs";
import { registerWriteUpperCase } from "../write-upper-case.mts";

const { mergeSunbirdDirectPreferences, mergeSunbirdPreferences, readSunbirdDirectPreferences, readSunbirdPreferencesFromObject } = preferencesModule;
const account = "1290070000000000001";
const anotherAccount = "1290070000000000002";
const local = new Date(2026, 11, 12, 14, 30);
const sent = 375_000_000_000;
const snowflake = time => (BigInt(time) << 22n).toString();
const message = { id: snowflake(sent + 2_450), nonce: snowflake(sent), author: { id: account } };

function fixture(preferences = {}, { writableNumbers = true } = {}) {
    const definitions = {};
    const values = {};
    const settings = {};
    const commands = new Map();
    const copies = [];
    const previews = [];
    let accessory;
    const host = {
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) {
                    definitions[key] = spec;
                    values[key] = spec.default;
                    const number = spec.type === "number";
                    Object.defineProperty(settings, key, {
                        get: () => values[key],
                        ...((!number || (writableNumbers && spec.writable === true)) && { set(value) {
                            if (number) assert.ok(Number.isFinite(value) && value >= spec.min && value <= spec.max);
                            values[key] = value;
                        } })
                    });
                }
                return settings;
            }
        },
        commands: { register(command) { commands.set(command.name, command); } },
        ui: {
            addMessageAction() { },
            addMessageAccessory(options) { accessory = options; return { update() { } }; },
            copy(text) { copies.push(text); },
            showSheet(sheet) {
                const pending = Promise.withResolvers();
                previews.push({ sheet, confirm: pending.resolve });
                return pending.promise;
            }
        },
        onAccountSwitch() { },
        onUnload() { }
    };
    registerMessageLatency(host, preferences.MessageLatency);
    const latency = accessory;
    let tone;
    if (preferences.ToneIndicators) {
        registerToneIndicators(host, preferences.ToneIndicators);
        tone = accessory;
    }
    const upperCase = preferences.WriteUpperCase && registerWriteUpperCase(host, preferences.WriteUpperCase);
    const timestamps = registerSendTimestamps(host, preferences.SendTimestamps, () => local);
    const polish = registerPolishWording(host, preferences.PolishWording);
    if (preferences.ShowMeYourName) registerShowMeYourName(host, preferences.ShowMeYourName);
    const textReplace = preferences.TextReplace && registerTextReplace(host, preferences.TextReplace);
    const regex = textReplace && registerTextReplaceRegex(host, preferences.TextReplace, textReplace.enabled);
    const cloud = registerCloudSettingsImport(host, definitions, settings);
    return {
        definitions, previews,
        settings,
        replace: content => regex?.transform(textReplace.transform(content)),
        latency: (currentUserId, sample = message) => latency.render({ message: sample, currentUserId }),
        tone: content => tone.render({ message: { ...message, content }, messageId: message.id }),
        upperCase: upperCase?.transform,
        timestamp: timestamps.transform,
        polish: polish.transform,
        restore(plugins) {
            return commands.get("midnightcord-restaurer").execute("", {
                currentUserId: account, options: { fichier: { data: Buffer.from(JSON.stringify({ plugins })) } },
                reply() { return "fixture-reply"; }
            });
        },
        copy() {
            cloud.buttons[0].onPress();
            return JSON.parse(copies.at(-1)).plugins;
        },
        manualTimestamp() {
            commands.get("midnightcord-horodatage").execute("", { options: { date: "2026-12-12 16:00" }, reply() { } });
            return copies.at(-1);
        }
    };
}

const selected = {
    MessageLatency: { enabled: true, showMillis: true, ignoreSelf: true, latency: 1, detectDiscordKotlin: false },
    SendTimestamps: { enabled: true, replaceMessageContents: false },
    PolishWording: {
        enabled: true, quickDisable: false, blockedWords: "", fixApostrophes: false, expandContractions: true,
        fixCapitalization: false, fixPunctuation: false, fixPunctuationFrequency: 25.5
    }
};

test("reads only matching Classic fields and applies the saved native startup behavior", () => {
    const preferences = readSunbirdPreferencesFromObject({
        plugins: {
            MessageLatency: selected.MessageLatency,
            SendTimestamps: selected.SendTimestamps,
            PolishWording: selected.PolishWording
        }
    });
    assert.deepEqual(preferences, selected);
    const tool = fixture(preferences);
    assert.equal(tool.latency(account), undefined);
    assert.match(tool.latency(anotherAccount), /2\.45 s$/);
    assert.match(tool.latency(anotherAccount, { ...message, id: snowflake(sent + 1_250) }), /1\.25 s$/);
    assert.equal(tool.latency(anotherAccount, { ...message, id: snowflake(sent - 1_471_228_928) }), undefined);
    assert.equal(tool.timestamp("Vers `16:00`"), "Vers `16:00`");
    const manual = Math.floor(new Date(2026, 11, 12, 16, 0).getTime() / 1000);
    assert.equal(tool.manualTimestamp(), `<t:${manual}:f>`);
    assert.equal(tool.polish("we dont agree"), "we do not agree");
    assert.deepEqual(tool.copy(), selected);
});

test("live restore changes the exact mapped options after confirmation and preserves absent options", async () => {
    const tool = fixture({
        MessageLatency: { enabled: true, showMillis: false },
        SendTimestamps: { enabled: true },
        PolishWording: { enabled: true, expandContractions: false }
    });
    const pending = tool.restore({
        MessageLatency: { showMillis: true, ignoreSelf: true, latency: 3.5, detectDiscordKotlin: false },
        SendTimestamps: { replaceMessageContents: false },
        PolishWording: { fixApostrophes: false, fixPunctuationFrequency: 25.5 }
    });
    assert.match(tool.latency(account), /2 s$/);
    assert.equal(tool.polish("we dont agree"), "we don't agree");
    assert.equal(tool.previews.length, 1);
    tool.previews[0].confirm(0);
    await pending;
    assert.equal(tool.latency(account), undefined);
    assert.equal(tool.latency(anotherAccount), undefined);
    assert.equal(tool.timestamp("Vers `16:00`"), "Vers `16:00`");
    assert.equal(tool.polish("we dont agree"), "we dont agree");
    assert.deepEqual(tool.copy(), {
        ...selected, MessageLatency: { ...selected.MessageLatency, latency: 3.5 },
        PolishWording: { ...selected.PolishWording, expandContractions: false }
    });
});

test("the native MessageLatency threshold keeps the full finite Classic range and its decimal boundary", async () => {
    const tool = fixture({ MessageLatency: { enabled: true, showMillis: true } });
    const def = tool.definitions.messageLatencyThreshold;
    assert.deepEqual([def.type, def.default, def.writable, def.min, def.max], ["number", 2, true, 0, Number.MAX_VALUE]);
    assert.match(tool.latency(anotherAccount), /2\.45 s$/);

    for (const [value, visible] of [[2.45, true], [2.45025, false], [Number.MAX_VALUE, false]]) {
        const pending = tool.restore({ MessageLatency: { latency: value } });
        tool.previews.at(-1).confirm(0);
        await pending;
        assert.equal(tool.copy().MessageLatency.latency, value);
        assert.equal(Boolean(tool.latency(anotherAccount)), visible);
        assert.equal(tool.settings.messageLatencyShowMillis, true);
    }

    await tool.restore({ MessageLatency: { latency: -0.01 } });
    assert.equal(tool.previews.length, 3);
    assert.equal(tool.settings.messageLatencyThreshold, Number.MAX_VALUE);
});

test("exports the native latency threshold when the host only provides a getter", async () => {
    const tool = fixture({ MessageLatency: { enabled: true, latency: 1.5 } }, { writableNumbers: false });
    const pending = tool.restore({ MessageLatency: { latency: 0, detectDiscordKotlin: false } });
    assert.match(tool.previews[0].sheet.text, /Réglages indisponibles pour cet import\nSeuil du délai en secondes/);
    tool.previews[0].confirm(0);
    await pending;
    assert.equal(tool.copy().MessageLatency.latency, 1.5);
    assert.equal(tool.copy().MessageLatency.detectDiscordKotlin, false);

    const threshold = portableSettingFields.find(field => field.key === "messageLatencyThreshold");
    assert.equal(isPortableSettingValue(threshold, 0), true);
    for (const invalid of [-1, Infinity, NaN, "0", true]) assert.equal(isPortableSettingValue(threshold, invalid), false);
});

test("merges sparse message preferences without overwriting unsupported or invalid Classic values", () => {
    const remote = {
        MessageLatency: { showMillis: false, ignoreSelf: false, latency: 1, detectDiscordKotlin: true },
        SendTimestamps: { replaceMessageContents: true },
        PolishWording: { fixApostrophes: true, expandContractions: false, quickDisable: true, blockedWords: "sample", fixPunctuationFrequency: 25 }
    };
    const patch = readSunbirdPreferencesFromObject({
        plugins: {
            MessageLatency: { showMillis: true, ignoreSelf: "true", latency: -1, detectDiscordKotlin: false },
            SendTimestamps: { replaceMessageContents: false },
            PolishWording: { fixApostrophes: false, expandContractions: true, quickDisable: false, blockedWords: "other" }
        }
    }, { preserveMissing: true });
    assert.equal(mergeSunbirdPreferences(remote, patch), 7);
    assert.deepEqual(remote, {
        MessageLatency: { showMillis: true, ignoreSelf: false, latency: 1, detectDiscordKotlin: false },
        SendTimestamps: { replaceMessageContents: false },
        PolishWording: { fixApostrophes: false, expandContractions: true, quickDisable: false, blockedWords: "other", fixPunctuationFrequency: 25 }
    });
    assert.equal(mergeSunbirdPreferences(remote, patch), 0);
});

test("sparse Cloud settings round-trip the Classic punctuation frequency and omit invalid numbers", () => {
    const plugins = { PolishWording: { enabled: true, fixPunctuation: true, fixPunctuationFrequency: 87.5 } };
    const sparse = value => ({ settings: { plugins: { PolishWording: { fixPunctuationFrequency: value } } } });
    for (const invalid of [-0.01, 100.01, Infinity, -Infinity, NaN, "12.5", true, null]) {
        assert.deepEqual(readSunbirdDirectPreferences(sparse(invalid)), {});
        assert.equal(mergeSunbirdDirectPreferences(plugins, sparse(invalid).settings.plugins), 0);
    }
    assert.equal(plugins.PolishWording.fixPunctuationFrequency, 87.5);
    for (const valid of [0, 12.5, 100]) {
        const patch = readSunbirdDirectPreferences(sparse(valid));
        assert.deepEqual(patch, { PolishWording: { fixPunctuationFrequency: valid } });
        assert.equal(mergeSunbirdDirectPreferences(plugins, patch), 1);
        assert.deepEqual(plugins.PolishWording, { enabled: true, fixPunctuation: true, fixPunctuationFrequency: valid });
        assert.equal(mergeSunbirdDirectPreferences(plugins, patch), 0);
    }
});

test("the matching text tools preserve validated startup, live restore and Classic backup values", async () => {
    const backup = {
        PolishWording: {
            enabled: true, quickDisable: false, blockedWords: "toto", fixApostrophes: false, expandContractions: false,
            fixCapitalization: true, fixPunctuation: true, fixPunctuationFrequency: 100
        },
        ToneIndicators: { enabled: true, prefix: "~" },
        WriteUpperCase: { enabled: true, blockedWords: "bonjour, ok" }
    };
    const tool = fixture(readSunbirdPreferencesFromObject({ plugins: backup }, { preserveMissing: true }));
    assert.equal(tool.polish("bonjour"), "Bonjour.");
    assert.equal(tool.tone("~j"), "~j — Joking");
    assert.equal(tool.upperCase("bonjour. tant mieux"), "bonjour. Tant mieux");

    const patch = {
        PolishWording: { quickDisable: true, blockedWords: "bonjour, salut", fixCapitalization: false, fixPunctuation: false },
        ToneIndicators: { prefix: "!" },
        WriteUpperCase: { blockedWords: "tant, bravo" }
    };
    const pending = tool.restore(patch);
    assert.equal(tool.previews.length, 1);
    tool.previews[0].confirm(0);
    await pending;
    assert.equal(tool.polish("bonjour"), "bonjour");
    assert.equal(tool.tone("!j"), "!j — Joking");
    assert.equal(tool.upperCase("bonjour. tant mieux"), "Bonjour. tant mieux");
    const copied = tool.copy();
    assert.deepEqual(copied.PolishWording, { ...backup.PolishWording, ...patch.PolishWording });
    assert.deepEqual(copied.ToneIndicators, { ...backup.ToneIndicators, ...patch.ToneIndicators });
    assert.deepEqual(copied.WriteUpperCase, { ...backup.WriteUpperCase, ...patch.WriteUpperCase });

    const classic = structuredClone(backup);
    classic.PolishWording.fixPunctuationFrequency = 25;
    assert.equal(mergeSunbirdPreferences(classic, patch), 6);
    assert.equal(classic.PolishWording.fixPunctuationFrequency, 25);
    assert.deepEqual(classic.ToneIndicators, copied.ToneIndicators);
    assert.deepEqual(classic.WriteUpperCase, copied.WriteUpperCase);
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: {
        ToneIndicators: { prefix: "bad prefix" }, WriteUpperCase: { blockedWords: "bonjour,ok" },
        PolishWording: { fixCapitalization: "true", quickDisable: "true", blockedWords: "hello world, no" }
    } }, { preserveMissing: true }), {});
});

test("restores and exports Classic TextReplace lists through the confirmed local file path", async () => {
    const tool = fixture({ TextReplace: { enabled: true } });
    const literal = [{ find: "draft", replace: "native-marker", onlyIfIncludes: "", scope: "myMessages", name: "Literal", id: "fixture-1" }];
    const regex = [
        { find: "/^native-marker$/i", replace: "result", onlyIfIncludes: "", scope: "allMessages", name: "Pattern", id: "fixture-2" },
        { find: "unused", replace: "kept for Classic", onlyIfIncludes: "", scope: "othersMessages", id: "fixture-3" }
    ];
    const incoming = { TextReplace: { enabled: true, stringRules: literal, regexRules: regex } };
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: incoming }), { TextReplace: { enabled: true } });
    const restore = tool.restore(incoming);
    assert.equal(tool.replace("draft"), "draft");
    assert.match(tool.previews[0].sheet.text, /TextReplace · 0 → 2 règle/);
    assert.doesNotMatch(tool.previews[0].sheet.text, /native-marker|kept for Classic/);
    tool.previews[0].confirm(0);
    await restore;
    assert.equal(tool.replace("draft"), "result");
    assert.deepEqual(tool.copy().TextReplace, incoming.TextReplace);

    // Updating while a second file is pending must preserve the newer local rules.
    const empty = tool.restore({ TextReplace: { regexRules: [] } });
    tool.settings.textReplaceRegexRules = JSON.stringify([regex[1]]);
    tool.previews.at(-1).confirm(0);
    await empty;
    assert.deepEqual(tool.copy().TextReplace.regexRules, [regex[1]]);
    assert.deepEqual(tool.copy().TextReplace.stringRules, literal);

    const malformed = tool.restore({ TextReplace: { stringRules: [{ find: { unexpected: true }, replace: "bad" }] } });
    await malformed;
    assert.equal(tool.previews.length, 2);
    assert.deepEqual(tool.copy().TextReplace.stringRules, literal);
});

test("the full current portable schema fits the bounded companion envelope", () => {
    const plugins = {};
    const mixedPrefix = '\\"'.repeat(19) + '"🌙';
    const urlPatterns = Array.from({ length: urlHighlighterLimits.rules }, (_, index) => {
        const prefix = index === 0 ? mixedPrefix : "";
        return { pattern: prefix + "時".repeat(urlHighlighterLimits.patternLength - prefix.length), color: "#aabbcc" };
    });
    const urlPatternText = readClassicUrlPatterns(urlPatterns).serialized;
    assert.equal(Buffer.byteLength(JSON.stringify(urlPatternText)), urlHighlighterLimits.companionBytes);
    urlPatterns[0].pattern = urlPatterns[0].pattern.replace("時", '"');
    assert.equal(readClassicUrlPatterns(urlPatterns), undefined);
    const longestText = {
        ToneIndicators: "時".repeat(16),
        WriteUpperCase: Array(5).fill("a".repeat(24)).join(", "),
        PolishWording: Array(5).fill("a".repeat(24)).join(", "),
        CustomTimestamps: "時".repeat(80),
        MessageNotifier: Array(32).fill("18446744073709551615").join(", "),
        MessageTranslate: Array(48).fill("18446744073709551615").join(",") + "\n".repeat(17),
        NoReplyMention: Array(48).fill("18446744073709551615").join("\n") + "\n".repeat(17),
        OnePingPerDM: Array(48).fill("18446744073709551615").join("\n") + "\n".repeat(17),
        ReplyPingControl: Array(48).fill("18446744073709551615").join("\n") + "\n".repeat(17),
        ToastNotifications: Array(48).fill("18446744073709551615").join("\n") + "\n".repeat(17),
        Quoter: "時".repeat(32),
        Title: "時".repeat(64),
        AnonymiseFileNames: "時".repeat(64),
        AutoZipper: Array(28).fill("." + "時".repeat(16)).join(","),
        MessageFetchTimer: "#ffffff",
        UrlHighlighter: urlPatternText,
        QuietHours: "23:59"
    };
    for (const field of portableSettingFields) {
        let value = false;
        if (field.key === "signatureName") value = "時".repeat(256);
        else if (field.key === "signatureHeader") value = "時".repeat(32);
        else if (field.key === "showMeYourNameIncludedNames") value = "{nick}" + "　".repeat(244) + "{user}";
        else if (field.key === "showMeYourNameNameSeparator") value = "時".repeat(16);
        else if (field.key === "smartPingFiltersBlockedKeywords") value = [...Array(12).fill("時".repeat(80)), "時".repeat(52)].join(",");
        else if (field.key === "smartPingFiltersBlockedUsers") value = longestText.ReplyPingControl;
        else if (field.validateText) value = longestText[field.plugin];
        else if (field.key === "anonymiseFileNamesMethod") value = 3;
        else if (field.key === "anonymiseFileNamesRandomisedLength") value = 32;
        else if (field.key === "midnightcordAITemperature") value = 0.7;
        else if (field.key === "betterSessionsCheckInterval") value = 1440;
        else if (field.key === "ghostedMaxInactiveTimeMs") value = Math.max(...ghostedAgeChoices.map(({ value }) => value));
        else if (field.key === "quickReplyShouldMention") value = 2;
        else if (field.key === "messageLoggerPageSize") value = 20;
        else if (field.key === "messageLoggerCacheLimit") value = 128;
        else if (field.key === "newGuildSettingsMessages") value = 3;
        else if (field.key === "permissionsViewerSortOrder" || field.key === "pinDmsPinOrder") value = 1;
        else if (field.key === "recentDmSwitcherHistoryLimit") value = 50;
        else if (field.key === "clientDiagnosticsSlowThreshold") value = Math.max(...slowCallThresholds);
        else if (field.key === "roleColorEverywhereIntensity") value = 100;
        else if (field.nativeNumericSelect) value = Math.max(...encryptedMessageIterations);
        else if (field.key === "sunbirdIrcLightness") value = 99.12345678901234;
        else if (field.key === "sunbirdNotificationVolume") value = 100;
        else if (field.key === "sunbirdVoiceLogVolume") value = 0.9999999999999999;
        else if (field.key === "sunbirdQuickReactionCount") value = 20;
        else if (field.key === "keywordNotifyAmount") value = 200;
        else if (field.key === "toastNotificationsTimeout") value = 15;
        else if (field.key === "toastNotificationsMax") value = 5;
        else if (field.key === "stateChangeCooldownMs") value = 10_000;
        else if (field.key === "sunbirdServerListIndicatorsMode") value = 3;
        else if (field.key === "musicControlsLyricsDelay") value = -2500;
        else if (field.key === "polishWordingFixPunctuationFrequency") value = 0.0000012345678901234567;
        else if (field.key === "unlockedAvatarZoomMultiplier") value = 16;
        else if (field.key === "imageZoomFactor") value = 49.99999999999999;
        else if (field.key === "imageZoomDiameter") value = 999.9999999999999;
        else if (field.key === "imageZoomSpeed") value = 0.10000000000000002;
        else if (field.validateNumber) value = Number.MAX_VALUE;
        else if (field.choices) value = field.choices.reduce((a, b) =>
            Buffer.byteLength(JSON.stringify(a)) >= Buffer.byteLength(JSON.stringify(b)) ? a : b);
        assert.ok(isPortableSettingValue(field, value), field.key);
        writePortableSetting(plugins[field.plugin] ??= {}, field, value);
    }
    const revision = '"9007199254740991-' + "A".repeat(43) + '"';
    const envelope = JSON.stringify({ schema: 1, write: true, revision, plugins });
    assert.ok(Buffer.byteLength(envelope) <= maxPortableSettingsBytes, `companion envelope is ${Buffer.byteLength(envelope)} bytes`);
});

test("restores and exports the Classic role message intensity independently of activation", () => {
    const original = { RoleColorEverywhere: { enabled: true, colorChatMessages: false, reactorsList: true, messageSaturation: 40 } };
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: original }), { RoleColorEverywhere: { reactorsList: true, messageSaturation: 40 } });
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: original }, { includeLocalRoleColor: true }),
        { RoleColorEverywhere: { enabled: true, colorChatMessages: false, reactorsList: true, messageSaturation: 40 } });
    for (const invalid of [-10, 45, 110, "50"]) {
        assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: { RoleColorEverywhere: { messageSaturation: invalid } } }), {});
    }
    assert.equal(mergeSunbirdPreferences(original, { RoleColorEverywhere: { messageSaturation: 0 } }), 1);
    assert.deepEqual(original.RoleColorEverywhere, { enabled: true, colorChatMessages: false, reactorsList: true, messageSaturation: 0 });
});

test("saves the compatible reaction count and general typing options without rewriting other Classic settings", () => {
    const plugins = {
        MoreQuickReactions: { reactionCount: 34, rows: 4 },
        SilentTyping: { enabledGlobally: false, defaultHidden: true, enabledLocations: "123456789012345678" }
    };
    const compatible = readSunbirdPreferencesFromObject({ plugins }, { preserveMissing: true });
    assert.deepEqual(compatible, { SilentTyping: { enabledGlobally: false, defaultHidden: true } });
    assert.equal(mergeSunbirdPreferences(plugins, compatible), 0);
    assert.equal(plugins.MoreQuickReactions.reactionCount, 34);
    const native = { MoreQuickReactions: { reactionCount: 18 }, SilentTyping: { defaultHidden: false } };
    assert.equal(mergeSunbirdPreferences(plugins, native), 2);
    assert.deepEqual(plugins, {
        MoreQuickReactions: { reactionCount: 18, rows: 4 },
        SilentTyping: { enabledGlobally: false, defaultHidden: false, enabledLocations: "123456789012345678" }
    });
});

test("the Signature settings retain Classic text, prefix and separate startup and icon switches", () => {
    const source = { Signature: { name: "Équipe Phoenix", textHeader: "", isEnabled: false, showIcon: true, contextMenu: true } };
    const settings = { Signature: { name: "Équipe Phoenix", textHeader: "", isEnabled: false, showIcon: true } };
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: source }, { preserveMissing: true }), settings);
    const previous = { Signature: { contextMenu: false } };
    assert.equal(mergeSunbirdPreferences(previous, settings), 4);
    assert.deepEqual(previous, { Signature: { ...settings.Signature, contextMenu: false } });
});

test("keeps the fixed search engine and leaves custom search destinations local", () => {
    const plugin = { enabled: true, replacementEngine: "DuckDuckGo", customEngineName: "Interne",
        customEngineURL: "https://search.invalid/?token=test-value&q=" };
    const selected = readSunbirdPreferencesFromObject({ plugins: { ReplaceGoogleSearch: plugin } }, { preserveMissing: true });
    assert.deepEqual(selected, { ReplaceGoogleSearch: { enabled: true, replacementEngine: "DuckDuckGo" } });
    const previous = { ReplaceGoogleSearch: { ...plugin, replacementEngine: "custom" } };
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: previous }, { preserveMissing: true }),
        { ReplaceGoogleSearch: { enabled: true } });
    assert.equal(mergeSunbirdPreferences(previous, selected), 1);
    assert.deepEqual(previous.ReplaceGoogleSearch, plugin);
});

test("round-trips the author-name format and supported switches while preserving other Classic settings", async () => {
    const format = { includedNames: "{custom, friend, nick} [{display}] (@{user})", nameSeparator: " · " };
    const classic = { ShowMeYourName: { enabled: true, discriminators: false, ...format, messages: true } };
    const preferences = readSunbirdPreferencesFromObject({ plugins: classic }, { preserveMissing: true });
    assert.deepEqual(preferences, { ShowMeYourName: { enabled: true, discriminators: false, ...format } });
    const tool = fixture(preferences);
    assert.deepEqual(tool.copy().ShowMeYourName, {
        enabled: true, discriminators: false, removeDuplicates: true, ...format
    });

    const change = { removeDuplicates: false, nameSeparator: "", includedNames: "{display, user} ({nick})" };
    const patch = readSunbirdPreferencesFromObject({
        plugins: { ShowMeYourName: { discriminators: "true", ...change } }
    }, { preserveMissing: true });
    assert.deepEqual(patch, { ShowMeYourName: change });
    const pending = tool.restore(patch);
    assert.equal(tool.previews.length, 1);
    tool.previews[0].confirm(0);
    await pending;
    assert.deepEqual(tool.copy().ShowMeYourName, { enabled: true, discriminators: false, ...change });
    assert.equal(mergeSunbirdPreferences(classic, patch), 3);
    assert.deepEqual(classic.ShowMeYourName, { enabled: true, discriminators: false, ...change, messages: true });

    assert.deepEqual(readSunbirdPreferencesFromObject({
        plugins: { ShowMeYourName: { includedNames: "{unknown}", nameSeparator: "\u202e" } }
    }, { preserveMissing: true }), {});
});

test("restores translation filters and imports the voice friend lists from local Classic backups", () => {
    const author = "234567890123456789";
    const recipient = "345678901234567890";
    const translation = { skipOwnMessages: false, skipBotMessages: true, showIndicator: false, ignoredUsers: author };
    const voice = { enabled: true, friendDirectMessages: false, friendDirectMessagesSelf: true, allowedFriends: recipient, ignoredFriends: author };
    const backup = { plugins: { MessageTranslate: translation, VoiceJoinMessages: voice } };
    assert.deepEqual(readSunbirdPreferencesFromObject(backup), {
        MessageTranslate: translation, VoiceJoinMessages: { friendDirectMessagesSelf: true }
    });
    assert.deepEqual(readSunbirdPreferencesFromObject(backup, { includeLocalVoiceJoin: true }), {
        MessageTranslate: translation, VoiceJoinMessages: voice
    });
});
