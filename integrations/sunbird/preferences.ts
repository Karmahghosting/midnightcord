/*
 * Midnightcord Sunbird settings migration
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isObject, parseBackup, parseBackupObject, type JsonObject } from "../../src/midnightcordplugins/vencordMigration/engine";
import { readMidnightcordLanguage } from "./auto-translate-midnightcord.mts";
import { classicTagList, readClassicTagSettings, readNativeTagSettings, tagField } from "./custom-command-tags.mts";
import { messageLoggerExclusionFields, parseMessageLoggerExclusions } from "./message-logger-exclusions.mts";
import { isPortableSettingValue, parseVoiceJoinFriends, portableSettingFields, readPortableSetting, writePortableSetting } from "./portable-settings.mjs";
import { readNativeTextReplaceRules, readTextReplaceFileSettings, textRuleFields } from "./text-replace-rule-settings.mts";
import { readClassicUrlPatternSetting, readNativeUrlPatterns, urlPatternField } from "./url-highlighter-settings.mjs";

export type SunbirdPreferenceValue = boolean | number | string;
export type SunbirdPreferences = Record<string, Record<string, SunbirdPreferenceValue | Record<string, SunbirdPreferenceValue>>>;
export interface SunbirdPreferenceOptions {
    preserveMissing?: boolean; includeLocalLoggerExclusions?: boolean; includeLocalLanguage?: boolean; includeLocalRoleColor?: boolean;
    includeLocalVoiceJoin?: boolean;
}

export function includesSunbirdPreferences(preferences: SunbirdPreferences, patch: SunbirdPreferences) {
    return Object.entries(patch).every(([plugin, fields]) => {
        if (!Object.hasOwn(preferences, plugin)) return false;
        const remote = preferences[plugin];
        return Object.entries(fields).every(([key, value]) => {
            if (!Object.hasOwn(remote, key)) return false;
            const current = remote[key];
            if (plugin === urlPatternField.plugin && key === urlPatternField.option) {
                const patterns = readNativeUrlPatterns(value);
                return patterns !== undefined && readNativeUrlPatterns(current)?.serialized === patterns.serialized;
            }
            if (!isObject(value)) return current === value;
            return isObject(current) && Object.entries(value).every(([option, setting]) =>
                Object.hasOwn(current, option) && current[option] === setting);
        });
    });
}

export function readSunbirdPreferences(text: string, options?: SunbirdPreferenceOptions) {
    return selectSunbirdPreferences(parseBackup(text.replace(/^\uFEFF/, "")).settings, options);
}

export function readSunbirdPreferencesFromObject(data: unknown, options?: SunbirdPreferenceOptions) {
    return selectSunbirdPreferences(parseBackupObject(data).settings, options);
}

function selectSunbirdPreferences(settings: ReturnType<typeof parseBackup>["settings"], {
    preserveMissing = false, includeLocalLoggerExclusions = false, includeLocalLanguage = false, includeLocalRoleColor = false,
    includeLocalVoiceJoin = false
}: SunbirdPreferenceOptions = {}) {
    const preferences: SunbirdPreferences = {};

    for (const field of portableSettingFields) {
        const { plugin } = field;
        if (!Object.hasOwn(settings.plugins, plugin)) continue;
        const value = readPortableSetting(settings.plugins[plugin], field);
        if (isPortableSettingValue(field, value)) writePortableSetting(preferences[plugin] ??= {}, field, value);
    }

    const logSettings = settings.plugins.MessageLogger;
    if (includeLocalLoggerExclusions && isObject(logSettings)) {
        for (const { key } of messageLoggerExclusionFields) {
            if (!Object.hasOwn(logSettings, key)) continue;
            const list = parseMessageLoggerExclusions(logSettings[key]);
            if (!list) throw new Error("Liste d’exclusions MessageLogger invalide dans l’export local.");
            (preferences.MessageLogger ??= {})[key] = list.value;
        }
    }

    const voiceJoin = settings.plugins.VoiceJoinMessages;
    if (includeLocalVoiceJoin && isObject(voiceJoin)) {
        for (const key of ["enabled", "friendDirectMessages"] as const) {
            const value = voiceJoin[key];
            if (typeof value === "boolean") (preferences.VoiceJoinMessages ??= {})[key] = value;
        }
        for (const key of ["allowedFriends", "ignoredFriends"] as const) {
            const value = voiceJoin[key];
            if (typeof value === "string" && parseVoiceJoinFriends(value)) (preferences.VoiceJoinMessages ??= {})[key] = value;
        }
    }

    if (includeLocalLanguage) {
        const language = readMidnightcordLanguage(settings.language);
        if (language) preferences.AutoTranslateMidnightcord = { language };
    }

    const roleColor = settings.plugins.RoleColorEverywhere;
    if (includeLocalRoleColor && isObject(roleColor)) {
        const { enabled, colorChatMessages, messageSaturation } = roleColor;
        const validIntensity = typeof messageSaturation === "number" && messageSaturation >= 0
            && messageSaturation <= 100 && messageSaturation % 10 === 0;
        preferences.RoleColorEverywhere = {
            enabled: enabled === true, colorChatMessages: colorChatMessages === true,
            ...(validIntensity && { messageSaturation })
        };
    }

    if (!preserveMissing && preferences.UnitConverter) {
        preferences.UnitConverter.enabled ??= false;
        preferences.UnitConverter.myUnits ??= "imperial";
    }

    return preferences;
}

// Sync compares canonical text while the encrypted backup keeps Classic's structured values.
export function readSunbirdDirectPreferences(data: unknown, serialized = false): SunbirdPreferences {
    const { settings } = parseBackupObject(data);
    const preferences = selectSunbirdPreferences(settings, { preserveMissing: true });
    const textReplace = settings.plugins.TextReplace;
    if (serialized) {
        if (isObject(textReplace)) for (const { option } of textRuleFields) {
            const rules = readNativeTextReplaceRules(textReplace[option], option);
            if (rules) (preferences.TextReplace ??= {})[option] = rules.serialized;
        }
    } else for (const { kind, incoming } of readTextReplaceFileSettings({ plugins: settings.plugins })) {
        if (incoming) (preferences.TextReplace ??= {})[kind] = incoming.serialized;
    }
    const customCommands = settings.plugins[tagField.plugin];
    const tags = serialized ? readNativeTagSettings(isObject(customCommands) ? customCommands[tagField.option] : undefined)
        : readClassicTagSettings({ settings })?.incoming;
    if (tags) (preferences[tagField.plugin] ??= {})[tagField.option] = tags.serialized;
    return preferences;
}

export function mergeSunbirdDirectPreferences(plugins: JsonObject, preferences: SunbirdPreferences) {
    const previous = readTextReplaceFileSettings({ plugins });
    let changes = mergeSunbirdPreferences(plugins, preferences);
    for (const { option } of textRuleFields) {
        const rules = readNativeTextReplaceRules(preferences.TextReplace?.[option], option);
        if (!rules) continue;
        const existing = previous.find(({ kind }) => kind === option);
        if (existing && !existing.incoming) throw new Error("Liste TextReplace Cloud incompatible.");
        if (existing?.incoming?.serialized === rules.serialized) continue;
        const plugin = isObject(plugins.TextReplace) ? plugins.TextReplace : (plugins.TextReplace = {});
        plugin[option] = rules.rows;
        changes++;
    }
    const tags = readNativeTagSettings(preferences[tagField.plugin]?.[tagField.option]);
    if (tags) {
        const existing = readClassicTagSettings({ plugins });
        if (existing && !existing.incoming) throw new Error("Liste CustomCommands Cloud incompatible.");
        if (existing?.incoming?.serialized !== tags.serialized) {
            const value = plugins[tagField.plugin];
            const current = isObject(value) ? value : (plugins[tagField.plugin] = {});
            current[tagField.option] = classicTagList(tags.tags);
            changes++;
        }
    }
    return changes;
}

export function mergeSunbirdPreferences(plugins: JsonObject, preferences: SunbirdPreferences) {
    const patterns = readNativeUrlPatterns(readPortableSetting(preferences[urlPatternField.plugin], urlPatternField));
    const previousPatterns = patterns && readClassicUrlPatternSetting({ plugins });
    if (previousPatterns && !previousPatterns.incoming) throw new Error("Liste UrlHighlighter Cloud incompatible.");
    let changed = 0;
    for (const field of portableSettingFields) {
        const { plugin } = field;
        if (field.key === urlPatternField.key || !Object.hasOwn(preferences, plugin)) continue;
        const value = readPortableSetting(preferences[plugin], field);
        if (!isPortableSettingValue(field, value)) continue;
        const current = Object.hasOwn(plugins, plugin) ? plugins[plugin] : undefined;
        if (readPortableSetting(current, field) === value) continue;
        const settings = isObject(current) ? current : (plugins[plugin] = {});
        writePortableSetting(settings, field, value);
        changed++;
    }
    if (patterns && previousPatterns?.incoming?.serialized !== patterns.serialized) {
        const plugin = plugins[urlPatternField.plugin];
        const settings = isObject(plugin) ? plugin : (plugins[urlPatternField.plugin] = {});
        settings[urlPatternField.option] = patterns.rows;
        changed++;
    }
    return changed;
}
