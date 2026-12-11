/* SPDX-License-Identifier: GPL-3.0-or-later */

export const textReplaceFormats = {
    stringRules: {
        setting: "textReplaceStringRules", label: "Règles littérales TextReplace",
        maxRules: 32, maxRulesLength: 16_384, maxFindLength: 512, maxReplacementLength: 2_048
    },
    regexRules: {
        setting: "textReplaceRegexRules", label: "Règles regex TextReplace",
        maxRules: 16, maxRulesLength: 12_288, maxFindLength: 160, maxReplacementLength: 1_024
    }
} as const;

export type TextRuleList = keyof typeof textReplaceFormats;

export const textRuleFields = (Object.keys(textReplaceFormats) as TextRuleList[]).map(option => ({
    plugin: "TextReplace",
    option,
    key: textReplaceFormats[option].setting,
    textRules: option,
    label: textReplaceFormats[option].label
} as const));

type Rule = Record<"find" | "replace" | "onlyIfIncludes", string> & {
    scope: "myMessages" | "othersMessages" | "allMessages";
    name?: string;
    id?: string;
};

function record(value: unknown): Record<string, unknown> | undefined {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function boundedText(value: unknown, limit: number): value is string {
    return typeof value === "string" && value.length <= limit && !value.includes("\0");
}

function normalizeRules(value: unknown, kind: TextRuleList) {
    const { maxRules, maxRulesLength, maxFindLength, maxReplacementLength } = textReplaceFormats[kind];
    if (!Array.isArray(value) || value.length > maxRules) return;
    const rows: Rule[] = [];
    for (const item of value) {
        const input = record(item);
        if (!input) return;
        const { find, replace } = input;
        const onlyIfIncludes = input.onlyIfIncludes ?? "";
        const scope = input.scope ?? "myMessages";
        const name = input.name ?? undefined;
        const id = input.id ?? undefined;
        if (!boundedText(find, maxFindLength) || !boundedText(replace, maxReplacementLength)
            || !boundedText(onlyIfIncludes, maxFindLength) || (scope !== "myMessages" && scope !== "othersMessages" && scope !== "allMessages")
            || (name !== undefined && !boundedText(name, maxRulesLength)) || (id !== undefined && !boundedText(id, maxRulesLength))) return;
        rows.push({ find, replace, onlyIfIncludes, scope, ...(name !== undefined && { name }), ...(id !== undefined && { id }) });
    }
    const serialized = JSON.stringify(rows);
    if (serialized.length <= maxRulesLength) return { rows, serialized };
}

export function readTextReplaceFileSettings(input: unknown) {
    const data = record(input);
    const settings = data && Object.hasOwn(data, "settings") ? record(data.settings) : data;
    const plugin = record(record(settings?.plugins)?.TextReplace);
    const result = [];
    for (const { option, key, label } of textRuleFields) {
        if (!plugin || !Object.hasOwn(plugin, option)) continue;
        result.push({ kind: option, setting: key, label, incoming: normalizeRules(plugin[option], option) });
    }
    return result;
}

export function readNativeTextReplaceRules(value: unknown, kind: TextRuleList) {
    if (!boundedText(value, textReplaceFormats[kind].maxRulesLength)) return;
    try { return normalizeRules(JSON.parse(value), kind); } catch { }
}
