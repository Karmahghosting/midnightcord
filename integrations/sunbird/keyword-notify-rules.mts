/*
 * Midnightcord port of KeywordNotify by camila314, x3rt, benjas333 and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RE2JS } from "re2js";

import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mjs";

interface Rule {
    matcher: RE2JS;
    regex: string;
    ignoreCase: boolean;
    whitelist: Set<string>;
    blacklist: Set<string>;
    preferWhitelist: boolean;
    ignoreBots: boolean;
    ignoreBotsOverride?: boolean;
}
interface RuleContext { authorId: string; channelId: string; guildId?: string; bot: boolean; }

export const maxRules = 24;
export const maxPatternLength = 160;
export const maxRuleListLength = 16_384;
export const maxListIds = 32;
const maxMatchText = 4_096;
const controls = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/gu;

export function readKeywordIdList(value: unknown) {
    if (value === undefined) return new Set<string>();
    if (!Array.isArray(value) || value.length > maxListIds) return;
    const ids = value.map(id => typeof id === "string" ? id.trim() : null);
    if (ids.every(isSnowflake)) return new Set(ids as string[]);
}

export function readKeywordRule(source: unknown, ignoreBots: boolean): Rule | undefined {
    if (!source || typeof source !== "object" || Array.isArray(source)) return;
    const rule = source as Record<string, unknown>;
    if (typeof rule.regex !== "string" || !rule.regex || rule.regex.length > maxPatternLength) return;
    const whitelist = readKeywordIdList(rule.whitelist ?? (rule.listType === "Whitelist" ? rule.listIds : undefined));
    const blacklist = readKeywordIdList(rule.blacklist ?? (rule.listType === "BlackList" ? rule.listIds : undefined));
    if (!whitelist || !blacklist) return;
    const ignoreCase = rule.ignoreCase === true;
    const ignoreBotsOverride = typeof rule.ignoreBots === "boolean" ? rule.ignoreBots : undefined;
    try {
        return {
            matcher: RE2JS.compile(rule.regex, ignoreCase ? RE2JS.CASE_INSENSITIVE : 0),
            regex: rule.regex, ignoreCase,
            whitelist, blacklist, preferWhitelist: rule.listPriority === "Whitelist",
            ignoreBots: ignoreBotsOverride ?? ignoreBots, ignoreBotsOverride
        };
    } catch { }
}

export function readKeywordRuleRows(source: unknown): unknown[] | undefined {
    if (typeof source !== "string" || source.length > maxRuleListLength) return;
    try {
        const entries: unknown = JSON.parse(source);
        if (Array.isArray(entries) && entries.length <= maxRules) return entries;
    } catch { }
}

export function parseKeywordRules(source: unknown, ignoreBots: boolean) {
    const entries = readKeywordRuleRows(source);
    if (!entries) return { rules: [], rejected: 1 };
    const rules = entries.flatMap(entry => {
        const rule = readKeywordRule(entry, ignoreBots);
        return rule ? [rule] : [];
    });
    return { rules, rejected: entries.length - rules.length };
}

export function readableKeywordText(value: unknown, maxLength = maxMatchText) {
    if (typeof value !== "string" || value.length > maxLength) return "";
    const text = value.replace(/\|\|[\s\S]*?\|\|/gu, "")
        .replace(controls, character => character === "\n" ? character : " ");
    if (text.includes("||")) return "";
    const secrets = inspectSecretText(text);
    return secrets === "tooLong" || secrets.length ? "" : text.trim();
}

export function keywordEmbedText(serialized: unknown) {
    if (typeof serialized !== "string" || serialized.length > 12_288) return [];
    let embeds;
    try { embeds = JSON.parse(serialized); } catch { return []; }
    if (!Array.isArray(embeds)) return [];
    const text: string[] = [];
    let remaining = maxMatchText;
    function add(value: unknown) {
        const line = readableKeywordText(value, remaining);
        if (!line) return;
        remaining -= line.length;
        text.push(line);
    }
    for (const embed of embeds.slice(0, 10)) {
        add(embed?.title);
        add(embed?.description);
        if (Array.isArray(embed?.fields)) for (const field of embed.fields.slice(0, 25)) {
            add(field?.name);
            add(field?.value);
        }
        if (!remaining) break;
    }
    return text;
}

export function matchingKeywordText(rules: readonly Rule[], context: RuleContext, texts: readonly string[]) {
    const identities = [context.authorId, context.channelId, context.guildId];
    for (const rule of rules) {
        const includes = (list: Set<string>) => identities.some(id => id !== undefined && list.has(id));
        if ((rule.whitelist.size && !includes(rule.whitelist))
            || (includes(rule.blacklist) && !(rule.preferWhitelist && includes(rule.whitelist)))
            || (context.bot && rule.ignoreBots && !rule.whitelist.has(context.authorId))) continue;
        for (const text of texts) {
            if (text && rule.matcher.test(text)) return text;
        }
    }
}
