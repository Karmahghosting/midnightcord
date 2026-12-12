/* SPDX-License-Identifier: GPL-3.0-or-later */

export const tagField = {
    plugin: "CustomCommands", option: "tagsList", key: "customCommandsTagsList", label: "Modèles CustomCommands", tagList: true
} as const;

export interface SunbirdTagSettingsStore {
    read(accountId: string): string | undefined;
    compareAndSet(accountId: string, previous: string, next: string): boolean;
}

const maxTagListLength = 240 * 1024;

export interface Tag { name: string; body: string; }
export interface Placeholder { name: string; start: number; end: number; defaultValue?: string; }

export const maxTags = 32;
export const maxName = 32;
export const maxBody = 1_600;
export const maxParameter = 256;
const maxPreview = 2_000;
const maxPlaceholderOccurrences = 24;
export const maxDistinctPlaceholders = 12;
const tagNamePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const parameterPattern = /^[a-z][a-z0-9_-]{0,31}$/;

export function cleanName(value: unknown) {
    if (typeof value !== "string" || value.length > maxName) return;
    const name = value.trim().toLowerCase();
    return tagNamePattern.test(name) ? name : undefined;
}

export function parseTemplate(body: unknown) {
    if (typeof body !== "string" || body.length > maxBody || !body.trim() || body.includes("\0")) return;
    const placeholders: Placeholder[] = [];
    const names = new Set<string>();
    let end = 0;
    for (const match of body.matchAll(/{{([^{}\r\n]*)}}/g)) {
        if (placeholders.length >= maxPlaceholderOccurrences || body.slice(end, match.index).includes("{{")) return;
        const [expression, raw] = match;
        const name = raw.split("=", 1)[0].trim().toLowerCase();
        if (!parameterPattern.test(name)) return;
        const equals = raw.indexOf("=");
        const defaultValue = equals === -1 ? undefined : raw.slice(equals + 1).trim();
        if (defaultValue !== undefined && defaultValue.length > maxParameter) return;
        end = match.index + expression.length;
        placeholders.push({ name, start: match.index, end, defaultValue });
        names.add(name);
    }

    return names.size <= maxDistinctPlaceholders && !body.slice(end).includes("{{") ? placeholders : undefined;
}

export function tagParameters(placeholders: readonly Placeholder[]) {
    const parameters = new Map<string, boolean>();
    for (const { name, defaultValue } of placeholders) {
        parameters.set(name, parameters.get(name) === true || defaultValue === undefined);
    }
    return parameters;
}

export function renderTag(
    tag: Tag, placeholders: readonly Placeholder[], values: ReadonlyMap<string, string>
): { preview: string; } | { error: string; } {
    const names = new Set(placeholders.map(placeholder => placeholder.name));
    for (const name of values.keys()) {
        if (!names.has(name)) return { error: `Paramètre inconnu \`${name}\`.` };
    }
    const missing = new Set(placeholders
        .filter(placeholder => placeholder.defaultValue === undefined && !values.has(placeholder.name))
        .map(placeholder => placeholder.name));
    if (missing.size) return { error: `Renseigne ${[...missing].map(name => `\`${name}\``).join(", ")} avant l’aperçu.` };

    let output = "";
    let offset = 0;
    for (const placeholder of placeholders) {
        output += tag.body.slice(offset, placeholder.start) + (values.get(placeholder.name) ?? placeholder.defaultValue ?? "");
        offset = placeholder.end;
    }
    const preview = (output + tag.body.slice(offset)).replaceAll("\\n", "\n");
    if (preview.length > maxPreview) return { error: "L’aperçu dépasse 2 000 caractères." };
    return preview.trim() ? { preview } : { error: "L’aperçu du modèle est vide." };
}

export function readTags(value: unknown): Tag[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > maxTags) throw new Error();
    const tags: Tag[] = [];
    for (const row of value) {
        if (row === null || typeof row !== "object") throw new Error();
        const { name, body } = row as Partial<Tag>;
        if (typeof name !== "string" || cleanName(name) !== name || typeof body !== "string"
            || !parseTemplate(body) || tags.some(tag => tag.name === name)) throw new Error();
        tags.push({ name, body });
    }
    return tags;
}

function record(value: unknown): Record<string, unknown> | undefined {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function canonicalTags(tags: Tag[]) {
    const ordered = [...tags].sort((a, b) => (a.name > b.name ? 1 : a.name === b.name ? 0 : -1));
    const serialized = JSON.stringify(ordered);
    if (serialized.length <= maxTagListLength) return { serialized, tags: ordered };
}

export function readNativeTagSettings(value: unknown) {
    if (typeof value !== "string" || value.length > maxTagListLength) return;
    try { return canonicalTags(readTags(JSON.parse(value))); } catch { }
}

export function serializeTagSettings(value: unknown) {
    try { return canonicalTags(readTags(value))?.serialized; } catch { }
}

export function readClassicTagSettings(value: unknown, forLocalImport = false) {
    const envelope = record(value);
    const settings = envelope && Object.hasOwn(envelope, "settings") ? record(envelope.settings) : envelope;
    const plugins = record(settings?.plugins);
    const current = record(plugins?.CustomCommands);
    const legacy = record(plugins?.MessageTags);
    if (!forLocalImport && plugins && Object.hasOwn(plugins, "CustomCommands") && !current) return {};
    const hasCurrent = current && Object.hasOwn(current, "tagsList") && !(forLocalImport && current.tagsList == null);
    const owner = hasCurrent ? current : legacy;
    if (!owner || !Object.hasOwn(owner, "tagsList")) return;
    const list = record(owner.tagsList);
    const entries = list && Object.entries(list);
    if (!entries || entries.length > maxTags) return {};
    try {
        const tags = readTags(entries.map(([key, item]) => {
            const tag = record(item);
            if (!tag || key !== tag.name || (!forLocalImport && Object.keys(tag).length !== 2)) throw new Error();
            return { name: forLocalImport ? cleanName(tag.name) : tag.name, body: tag.message };
        }));
        return { tags, incoming: canonicalTags(tags) };
    } catch { return {}; }
}

export function classicTagList(tags: readonly Tag[]) {
    return Object.fromEntries(tags.map(({ name, body }) => [name, { name, message: body }]));
}
