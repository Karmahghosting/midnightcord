/*
 * Midnightcord port of the TextReplace plugin.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { transformOutsideCode } from "./outgoing-text.mjs";
import { readReplacementRule, readTextReplaceRows, trackTextReplaceRules } from "./text-replace-rule-settings.mts";

interface Host {
    settings: {
        define(schema: {
            textReplaceEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            textReplaceStringRules: {
                type: "text";
                title: string;
                description: string;
                default: string;
                multiline: true;
                onChange(): void;
            };
        }): {
            readonly textReplaceEnabled: boolean;
            readonly textReplaceStringRules: string;
        };
    };
}

interface Rule {
    find: string;
    replacement: string[];
    onlyIfIncludes: string;
}

const standardMessageLimit = 2_000;
const extendedMessageLimit = 4_000;
const protectedTokens = new RegExp([
    /!?\[(?:\\[^\r\n]|[^\[\]\\\r\n]|\[[^\[\]\r\n]{0,1024}\]){0,1024}\]\((?:\\[^\r\n]|[^()\\\r\n]|\([^()\r\n]{0,2048}\)){0,2048}\)/.source,
    /<(?:[!@#:/][^<>\r\n]{1,2048}|[a-z][a-z0-9+.-]{0,20}:[^<>\r\n]{1,2048})>|@(?:everyone|here)\b/.source,
    /\b(?:[a-z][a-z0-9+.-]{0,20}:\/\/|www\.|discord\.(?:gg|com)\/)[^\s<>`]+/.source
].join("|"), "giu");

function outgoingRule(value: unknown) {
    const rule = readReplacementRule(value, "stringRules");
    if (rule?.find && rule.scope !== "othersMessages") return rule;
}

function readRules(value: unknown, includeOthers = false): Rule[] {
    const rules: Rule[] = [];
    for (const row of readTextReplaceRows(value, "stringRules") ?? []) {
        const rule = includeOthers ? readReplacementRule(row, "stringRules") : outgoingRule(row);
        if (!rule?.find) continue;
        const { find, replace, onlyIfIncludes } = rule;
        const replacement = replace.replaceAll("\\n", "\n").split(/(\$\$|\$&|\$`|\$')/);
        rules.push({ find, replacement, onlyIfIncludes });
    }
    return rules;
}

export function replaceOutsideTokens(text: string, replace: (value: string, offset: number) => string) {
    let cursor = 0;
    let result = "";
    for (const token of text.matchAll(protectedTokens)) {
        result += replace(text.slice(cursor, token.index), cursor) + token[0];
        cursor = token.index + token[0].length;
    }
    return result + replace(text.slice(cursor), cursor);
}

function replaceWithLimit(text: string, rule: Rule, limit: number) {
    let length = text.length;
    let overflow = false;
    function replace(segment: string) {
        if (overflow) return segment;
        return segment.replaceAll(rule.find, (match, index: number) => {
            if (overflow) return match;
            const available = limit - length + match.length;
            let replacement = "";
            for (const token of rule.replacement) {
                // Prefix/suffix substitutions stay inside editable prose.
                switch (token) {
                    case "$$": replacement += "$"; break;
                    case "$&": replacement += match; break;
                    case "$`": replacement += segment.slice(0, index); break;
                    case "$'": replacement += segment.slice(index + match.length); break;
                    default: replacement += token;
                }
                if (replacement.length > available) {
                    overflow = true;
                    return match;
                }
            }
            length += replacement.length - match.length;
            return replacement;
        });
    }

    const result = transformOutsideCode(text, plain => replaceOutsideTokens(plain, replace));
    return overflow ? undefined : result;
}

function applyRules(text: string, rules: readonly Rule[]) {
    const limit = text.length > standardMessageLimit ? extendedMessageLimit : standardMessageLimit;
    let content = text;
    for (const rule of rules) {
        if (rule.onlyIfIncludes && !content.includes(rule.onlyIfIncludes)) continue;
        // The original plugin permits matches that include the space at either edge.
        const padded = " " + content + " ";
        if (!padded.includes(rule.find)) continue;
        const replaced = replaceWithLimit(padded, rule, limit + 2);
        if (replaced === undefined) return text;
        if (replaced !== padded) content = replaced.replace(/^\s|\s$/g, "");
    }
    if (content === text) return text;
    const trimmed = content.trim();
    return trimmed.length <= limit ? trimmed : text;
}

export function registerTextReplace(host: Host, defaults: { enabled?: boolean; } = {}) {
    const changes = trackTextReplaceRules("stringRules", rows => new Set(rows.flatMap((row, index) => outgoingRule(row) ? [index] : [])));
    const settings = host.settings.define({
        textReplaceEnabled: {
            type: "switch", title: "Remplacer du texte dans mes messages envoyés", default: defaults.enabled === true,
            onChange: changes.onChange
        },
        textReplaceStringRules: {
            type: "text",
            title: "Règles de remplacement de texte",
            description: 'Colle jusqu’à 32 règles dans un tableau JSON. Exemple [{"find":"rdv","replace":"rendez-vous"}].',
            default: "[]",
            multiline: true,
            onChange: changes.onChange
        }
    });

    let previousRules: unknown;
    let rules: Rule[] = [];
    return {
        module: {
            title: "Remplacement de texte",
            description: "Applique tes règles de remplacement à l’envoi. Les liens et les blocs de code sont préservés."
        },
        ruleList: changes.list(settings),
        enabled() { return settings.textReplaceEnabled === true; },
        testAllRules(text: string) {
            return text && text.length <= extendedMessageLimit ? applyRules(text, readRules(settings.textReplaceStringRules, true)) : text;
        },
        transform(text: string) {
            if (settings.textReplaceEnabled !== true || !text || text.length > extendedMessageLimit) return text;
            const rawRules = settings.textReplaceStringRules;
            if (rawRules !== previousRules) {
                rules = readRules(rawRules);
                previousRules = rawRules;
            }

            return applyRules(text, rules);
        }
    };
}
