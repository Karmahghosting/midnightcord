/*
 * Midnightcord port of the regex rules in TextReplace.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RE2JS } from "re2js";

import { transformOutsideCode } from "./outgoing-text.mjs";
import { replaceOutsideTokens } from "./text-replace.mjs";
import { readReplacementRule, readTextReplaceRows, textReplaceFormats, trackTextReplaceRules } from "./text-replace-rule-settings.mts";

interface Host {
    settings: {
        define(schema: {
            textReplaceRegexRules: { type: "text"; title: string; description: string; default: string; multiline: true; onChange(): void; };
        }): { readonly textReplaceRegexRules: string; };
    };
}

interface Rule {
    index: number;
    expression: RE2JS;
    global: boolean;
    sticky: boolean;
    replacement: string[];
    onlyIfIncludes: string;
}

type Span = { start: number; end: number; };

const { maxRulesLength } = textReplaceFormats.regexRules;
const maxProgramSize = 128;
const maxProgramTotal = 512;
const maxGroups = 16;
const maxMatches = 512;
const standardMessageLimit = 2000;
const extendedMessageLimit = 4000;

function boundedRepeats(pattern: string) {
    // Limit expansion before invoking the compiler. Quantifiers in classes
    // and escaped braces are literal.
    const counts = /\\[\s\S]|\[(?:\\[\s\S]|[^\]\\])*\]|\{(\d+)(?:,(\d*))?\}/gu;
    let expansion = 1;
    for (const token of pattern.matchAll(counts)) {
        if (token[1] === undefined) continue;
        const minimum = Number(token[1]);
        const maximum = token[2] === undefined ? minimum : token[2] === "" ? minimum + 1 : Number(token[2]);
        expansion *= Math.max(maximum, 1);
        if (maximum < minimum || maximum > 64 || expansion > 128) return false;
    }
    return true;
}

function readRules(rows: readonly unknown[], includeOthers = false): Rule[] {
    let size = 0;
    const rules: Rule[] = [];
    for (const [index, row] of rows.entries()) {
        const rule = readReplacementRule(row, "regexRules");
        if (!rule?.find || (!includeOthers && rule.scope === "othersMessages")) continue;
        const { find, replace, onlyIfIncludes } = rule;

        // Classic accepts bare expressions (global by default) and /pattern/flags.
        const match = /^(\/)?(.+?)(?:\/([gimsuyv]*))?$/.exec(find);
        const pattern = match?.[2] ?? find;
        const flags = match ? match[3] ?? "g" : "";
        if (flags.includes("v") || !boundedRepeats(pattern)) continue;
        try {
            const options = (flags.includes("i") ? RE2JS.CASE_INSENSITIVE : 0)
                | (flags.includes("m") ? RE2JS.MULTILINE : 0)
                | (flags.includes("s") ? RE2JS.DOTALL : 0);
            const expression = RE2JS.compile(RE2JS.translateRegExp(pattern), options);
            const cost = expression.programSize();
            if (cost > maxProgramSize || size + cost > maxProgramTotal || expression.groupCount() > maxGroups) continue;
            const replacement = replace.replaceAll("\\n", "\n").split(/(\$\$|\$&|\$`|\$'|\$\d{1,2}|\$<[^>]+>)/u);
            rules.push({
                index, expression, global: flags.includes("g"), sticky: flags.includes("y"),
                replacement, onlyIfIncludes
            });
            size += cost;
        } catch { }
    }
    return rules;
}

function editableSpans(text: string): Span[] {
    // Evaluate regexes on the entire message so anchors never see the
    // start/end of an artificial substring.
    const spans: Span[] = [];
    transformOutsideCode(text, (plain, offset) =>
        replaceOutsideTokens(plain, (value, start) => {
            if (value) spans.push({ start: offset + start, end: offset + start + value.length });
            return "";
        }));
    return spans;
}

function substitution(part: string, match: RegExpMatchArray, text: string, span: Span, start: number, end: number) {
    switch (part) {
        case "$$": return "$";
        case "$&": return match[0];
        case "$`": return text.slice(span.start, start);
        case "$'": return text.slice(end, span.end);
    }
    if (part.startsWith("$<") && part.endsWith(">") && match.groups) {
        const name = part.slice(2, -1);
        return Object.hasOwn(match.groups, name) ? match.groups[name] ?? "" : "";
    }
    if (/^\$\d{1,2}$/.test(part)) {
        const index = Number(part.slice(1));
        if (index && index < match.length) return match[index] ?? "";
        const first = Number(part[1]);
        if (part.length === 3 && first && first < match.length) return (match[first] ?? "") + part[2];
    }
    return part;
}

function applyRule(text: string, rule: Rule, limit: number, budget: { matches: number; }) {
    if (!rule.expression.test(text)) return text;

    const spans = editableSpans(text);
    let spanIndex = 0;
    let stickyStart = 0;
    let cursor = 0;
    let replacementTotal = 0;
    let result = "";
    for (const match of rule.expression.matchAll(text)) {
        if (--budget.matches < 0) return;
        const start = match.index;
        if (start === undefined) return;
        const end = start + match[0].length;
        if (rule.sticky && start !== stickyStart) break;
        stickyStart = end === start ? end + ((text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1) : end;

        while (spanIndex < spans.length && spans[spanIndex].end < start) spanIndex++;
        const span = spans[spanIndex];
        if (span && span.start <= start && end <= span.end) {
            let replacement = "";
            const available = limit - text.length - replacementTotal + match[0].length;
            for (const part of rule.replacement) {
                replacement += substitution(part, match, text, span, start, end);
                if (replacement.length > available) return;
            }
            result += text.slice(cursor, start) + replacement;
            replacementTotal += replacement.length - match[0].length;
            cursor = end;
        }
        if (!rule.global) break;
    }
    return result + text.slice(cursor);
}

function applyRules(text: string, rules: readonly Rule[]) {
    const limit = text.length > standardMessageLimit ? extendedMessageLimit : standardMessageLimit;
    const budget = { matches: maxMatches };
    let output = text;
    try {
        for (const rule of rules) {
            if (rule.onlyIfIncludes && !output.includes(rule.onlyIfIncludes)) continue;
            const next = applyRule(output, rule, limit, budget);
            if (next === undefined) return text;
            output = next;
        }
    } catch { return text; }
    return output === text ? text : output.trim();
}

export function registerTextReplaceRegex(host: Host, defaults: { regexRules?: string; }, isTextReplaceEnabled: () => boolean) {
    const changes = trackTextReplaceRules("regexRules", rows => new Set(readRules(rows).map(rule => rule.index)));
    const settings = host.settings.define({
        textReplaceRegexRules: {
            type: "text",
            title: "Règles de remplacement par expression régulière",
            description: 'Saisis un tableau JSON de 16 règles au plus. Exemple [{"find":"/\\\\bbrb\\\\b/gi","replace":"je reviens"}].',
            default: typeof defaults.regexRules === "string" && defaults.regexRules.length <= maxRulesLength ? defaults.regexRules : "[]",
            multiline: true,
            onChange: changes.onChange
        }
    });
    let previous: unknown;
    let rules: Rule[] = [];
    return {
        ruleList: changes.list(settings),
        testAllRules(text: string) {
            return text && text.length <= extendedMessageLimit
                ? applyRules(text, readRules(readTextReplaceRows(settings.textReplaceRegexRules, "regexRules") ?? [], true)) : text;
        },
        transform(text: string) {
            if (!isTextReplaceEnabled() || !text || text.length > extendedMessageLimit) return text;
            const source = settings.textReplaceRegexRules;
            if (source !== previous) {
                previous = source;
                rules = readRules(readTextReplaceRows(source, "regexRules") ?? []);
            }
            return applyRules(text, rules);
        }
    };
}
