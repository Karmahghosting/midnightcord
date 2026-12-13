/* Midnightcord migration of Classic PinDMs categories. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import * as migration from "../../src/midnightcordplugins/vencordMigration/engine.ts";
import { decodeSunbirdCloudText, encodeSunbirdText } from "./cloud-crypto.mts";
import { isSnowflake } from "./portable-settings.mjs";

type ClassicCategory = { id: string; color: number; collapsed?: boolean; };
export type PinCategory = { name: string | null; ids: string[]; classic?: ClassicCategory; };
const { assertSafeTree, isObject, MAX_JSON_BYTES, parseBackupObject } =
    (Reflect.get(migration, "default") as typeof migration | undefined) ?? migration;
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

export function readClassicPinDmsAccount(perAccount: unknown, account: string) {
    if (!isSnowflake(account) || !isObject(perAccount) || !Object.hasOwn(perAccount, account)) return;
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
