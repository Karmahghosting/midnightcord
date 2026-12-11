/*
 * Midnightcord Sunbird settings migration
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isObject, parseBackup, parseBackupObject, type JsonObject } from "../../src/midnightcordplugins/vencordMigration/engine";
import { isPortableSettingValue, portableSettingFields, readPortableSetting, writePortableSetting } from "./portable-settings.mjs";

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
