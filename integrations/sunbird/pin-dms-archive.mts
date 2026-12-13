/* Midnightcord migration of Classic PinDMs categories. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import * as classicDefaults from "../../src/midnightcordplugins/pinDms/constants.ts";
import * as migration from "../../src/midnightcordplugins/vencordMigration/engine.ts";
import { checksumSunbirdBytes, decodeSunbirdCloudText, encodeSunbirdText } from "./cloud-crypto.mts";
import { isSnowflake } from "./portable-settings.mjs";

type ClassicCategory = { id: string; color: number; collapsed?: boolean; };
export type PinCategory = { name: string | null; ids: string[]; classic?: ClassicCategory; };
const { assertSafeTree, isObject, MAX_JSON_BYTES, parseBackupObject } =
    (Reflect.get(migration, "default") as typeof migration | undefined) ?? migration;
const { DEFAULT_COLOR } = (Reflect.get(classicDefaults, "default") as typeof classicDefaults | undefined) ?? classicDefaults;
export const maxPinDmsBackupBytes = MAX_JSON_BYTES;
export const maxCategories = 8;
export const maxPins = 48;
export const maxName = 36;
export const defaultCategory = "Sans catégorie";
export const pinDmsCloudField = {
    plugin: "PinDMs", option: "userBasedCategoryList", key: "pinDmsCategories",
    label: "Conversations épinglées", pinList: true
} as const;
export const emptyPinDmsCategories = '[{"name":null,"ids":[]}]';
const maxSerializedPinList = 8 * 1024;
export interface SunbirdPinDmsCloudStore {
    read(accountId: string): string | undefined;
    acceptsAutomaticReceive(accountId: string): boolean;
    acceptsAutomaticSend(accountId: string): boolean;
    canApply(accountId: string, next: string): boolean;
    compareAndSet(accountId: string, previous: string, next: string): boolean;
}
const format = "midnightcord-pin-dms";
const unsafeText = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;

export function categoryName(input: unknown) {
    if (typeof input !== "string" || input.length > maxName || unsafeText.test(input)) return;
    const name = input.normalize("NFC").trim().replace(/\s+/gu, " ");
    if (name.length && name.length <= maxName && name.toLowerCase() !== defaultCategory.toLowerCase()) return name;
}

function readClassicCategory(value: unknown): ClassicCategory {
    if (!isObject(value) || typeof value.id !== "string" || !value.id || value.id.length > 64 || unsafeText.test(value.id)
        || !Number.isInteger(value.color) || value.color < 0 || value.color > 0xffffff
        || (value.collapsed !== undefined && typeof value.collapsed !== "boolean")) throw new Error();
    const { id, color, collapsed } = value;
    return { id, color, ...(collapsed !== undefined && { collapsed }) };
}

export function readPinDmsCategories(data: unknown): PinCategory[] {
    if (data === undefined || data === null) return [{ name: null, ids: [] }];
    if (!Array.isArray(data) || data.length < 1 || data.length > maxCategories) throw new Error();
    const ids = new Set<string>();
    const names = new Set<string>();
    const classicIds = new Set<string>();
    return (data as unknown[]).map((category, index) => {
        if (!isObject(category) || !Array.isArray(category.ids) || category.ids.length > maxPins) throw new Error();
        const name = index === 0 && category.name === null ? null : categoryName(category.name);
        if (name === undefined || name !== category.name || (index === 0 && name !== null) || (name && names.has(name.toLowerCase()))) throw new Error();
        if (name) names.add(name.toLowerCase());
        const pins: string[] = [];
        for (const id of category.ids as unknown[]) {
            if (!isSnowflake(id) || ids.has(id) || ids.size >= maxPins) throw new Error();
            ids.add(id);
            pins.push(id);
        }
        const classic = category.classic === undefined ? undefined : readClassicCategory(category.classic);
        if (classic) {
            if (index === 0 || classicIds.has(classic.id)) throw new Error();
            classicIds.add(classic.id);
        }
        return { name, ids: pins, ...(classic && { classic }) };
    });
}

export function readNativePinDmsSetting(input: unknown) {
    if (typeof input !== "string" || input.length > maxSerializedPinList) return;
    try {
        const categories = readPinDmsCategories(JSON.parse(input));
        if (input === JSON.stringify(categories)) return { categories, serialized: input };
    } catch { }
}

export function withClassicPinDmsIds(categories: readonly PinCategory[], account: string) {
    const ids = new Set(categories.flatMap(category => category.classic ? [category.classic.id] : []));
    return categories.map(category => {
        if (category.name === null || category.classic) return category;
        const seed = encodeSunbirdText(account + "\0" + category.name, 512);
        if (!seed) throw new Error("Nom de catégorie PinDMs invalide.");
        const base = "midnightcord-" + checksumSunbirdBytes(seed).slice(0, 24);
        let id = base;
        for (let suffix = 2; ids.has(id); suffix++) id = base + "-" + suffix;
        ids.add(id);
        return { ...category, classic: { id, color: DEFAULT_COLOR, collapsed: false } };
    });
}

export function projectCloudPinDms(categories: readonly PinCategory[], account: string) {
    return JSON.stringify(withClassicPinDmsIds([{ name: null, ids: [] }, ...categories.slice(1)], account));
}

export function readCloudPinDmsSetting(value: unknown) {
    const pins = readNativePinDmsSetting(value);
    if (pins && pins.categories[0].ids.length === 0 && pins.categories.slice(1).every(category => category.classic)) return pins;
}

export function mergeClassicPinDmsAccount(plugins: Record<string, unknown>, account: string, serialized: string) {
    const incoming = isSnowflake(account) && readCloudPinDmsSetting(serialized);
    if (!incoming) throw new Error("Liste PinDMs invalide.");
    const plugin = Object.hasOwn(plugins, "PinDMs") ? plugins.PinDMs : {};
    if (!isObject(plugin)) throw new Error("Liste PinDMs Cloud incompatible.");
    const accounts = Object.hasOwn(plugin, "userBasedCategoryList") ? plugin.userBasedCategoryList : {};
    if (!isObject(accounts)) throw new Error("Liste PinDMs Cloud incompatible.");
    const existing = readClassicPinDmsAccount(accounts, account);
    if (existing && "invalid" in existing) throw new Error("Liste PinDMs Cloud incompatible pour ce compte.");
    if (existing?.serialized === serialized) return false;
    const prior = new Map((existing ? accounts[account] as Record<string, unknown>[] : []).map(row => [row.id, row]));
    accounts[account] = incoming.categories.slice(1).map(({ name, ids, classic }) => {
        if (!classic) throw new Error("Identifiant de catégorie PinDMs manquant.");
        const { id, color, collapsed } = classic;
        const previous = prior.get(id);
        const originalName = previous?.name;
        const row: Record<string, unknown> = {
            ...previous, id, name: categoryName(originalName) === name ? originalName : name, color, channels: ids
        };
        if (collapsed === undefined) delete row.collapsed;
        else row.collapsed = collapsed;
        return row;
    });
    plugin.userBasedCategoryList = accounts;
    plugins.PinDMs = plugin;
    return true;
}

export function readClassicPinDmsAccount(perAccount: unknown, account: string) {
    if (!isSnowflake(account) || perAccount === undefined) return;
    if (!isObject(perAccount)) return { invalid: true } as const;
    if (!Object.hasOwn(perAccount, account)) return;
    const selected = perAccount[account];
    if (!Array.isArray(selected) || selected.length > maxCategories - 1) return { invalid: true } as const;
    try {
        const categories = readPinDmsCategories([{ name: null, ids: [] }, ...(selected as unknown[]).map(category => {
            if (!isObject(category) || !Array.isArray(category.channels)) throw new Error();
            return { name: categoryName(category.name), ids: category.channels, classic: readClassicCategory(category) };
        })]);
        const serialized = JSON.stringify(categories);
        if (serialized.length <= maxSerializedPinList) return { categories, serialized } as const;
    } catch { }
    return { invalid: true } as const;
}

export function readPinDmsBackup(data: Uint8Array, account: string) {
    if (!isSnowflake(account) || !data.length || data.length > maxPinDmsBackupBytes) throw new Error();
    const raw: unknown = JSON.parse(decodeSunbirdCloudText(data).replace(/^\uFEFF/u, ""));
    if (isObject(raw) && raw.format === format) {
        assertSafeTree(raw);
        if (raw.version !== 1 || raw.accountId !== account || !Array.isArray(raw.categories)) throw new Error();
        return readPinDmsCategories(raw.categories);
    }

    const { settings } = parseBackupObject(raw);
    const matching = readClassicPinDmsAccount(settings.plugins.PinDMs?.userBasedCategoryList, account);
    if (!matching || "invalid" in matching) throw new Error();
    return matching.categories;
}

export function encodePinDmsBackup(categories: readonly PinCategory[], account: string) {
    if (!isSnowflake(account)) return;
    const payload = { format, version: 1, accountId: account, categories: readPinDmsCategories(categories) };
    return encodeSunbirdText(JSON.stringify(payload, null, 2) + "\n", maxPinDmsBackupBytes);
}
