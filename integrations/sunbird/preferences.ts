/*
 * Midnightcord Sunbird settings migration
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isObject, parseBackup, parseBackupObject, type JsonObject } from "../../src/midnightcordplugins/vencordMigration/engine";
import { isPortableSettingValue, portableSettingFields, readPortableSetting, writePortableSetting } from "./portable-settings.mjs";
import { readNativeTextReplaceRules, readTextReplaceFileSettings, textRuleFields } from "./text-replace-rule-settings.mts";

export type SunbirdPreferenceValue = boolean | number | string;
export type SunbirdPreferences = Record<string, Record<string, SunbirdPreferenceValue | Record<string, SunbirdPreferenceValue>>>;
export interface SunbirdPreferenceOptions { preserveMissing?: boolean; }

export function includesSunbirdPreferences(preferences: SunbirdPreferences, patch: SunbirdPreferences) {
    return Object.entries(patch).every(([plugin, fields]) => {
        if (!Object.hasOwn(preferences, plugin)) return false;
        const remote = preferences[plugin];
        return Object.entries(fields).every(([key, value]) => {
            if (!Object.hasOwn(remote, key)) return false;
            const current = remote[key];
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

function selectSunbirdPreferences(settings: ReturnType<typeof parseBackup>["settings"], { preserveMissing = false }: SunbirdPreferenceOptions = {}) {
    const preferences: SunbirdPreferences = {};

    for (const field of portableSettingFields) {
        const { plugin } = field;
        if (!Object.hasOwn(settings.plugins, plugin)) continue;
        const value = readPortableSetting(settings.plugins[plugin], field);
        if (isPortableSettingValue(field, value)) writePortableSetting(preferences[plugin] ??= {}, field, value);
    }

    if (!preserveMissing && preferences.UnitConverter) {
        preferences.UnitConverter.enabled ??= false;
        preferences.UnitConverter.myUnits ??= "imperial";
    }

    return preferences;
}

// Sync compares canonical native text settings. The encrypted Classic backup stores the arrays themselves.
export function readSunbirdDirectPreferences(data: unknown, serializedRules = false): SunbirdPreferences {
    const { settings } = parseBackupObject(data);
    const preferences = selectSunbirdPreferences(settings, { preserveMissing: true });
    const textReplace = settings.plugins.TextReplace;
    if (serializedRules) {
        if (isObject(textReplace)) for (const { option } of textRuleFields) {
            const rules = readNativeTextReplaceRules(textReplace[option], option);
            if (rules) (preferences.TextReplace ??= {})[option] = rules.serialized;
        }
    } else for (const { kind, incoming } of readTextReplaceFileSettings({ plugins: settings.plugins })) {
        if (incoming) (preferences.TextReplace ??= {})[kind] = incoming.serialized;
    }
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
    return changes;
}

export function mergeSunbirdPreferences(plugins: JsonObject, preferences: SunbirdPreferences) {
    let changed = 0;
    for (const field of portableSettingFields) {
        const { plugin } = field;
        if (!Object.hasOwn(preferences, plugin)) continue;
        const value = readPortableSetting(preferences[plugin], field);
        if (!isPortableSettingValue(field, value)) continue;
        const current = Object.hasOwn(plugins, plugin) ? plugins[plugin] : undefined;
        if (readPortableSetting(current, field) === value) continue;
        const settings = isObject(current) ? current : (plugins[plugin] = {});
        writePortableSetting(settings, field, value);
        changed++;
    }
    return changed;
}
