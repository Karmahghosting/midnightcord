/*
 * Midnightcord port of the ToneIndicators plugin.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import indicatorsSource from "../../src/plugins/toneIndicators/indicators.ts";

import { isPortableToneIndicatorPrefix } from "./portable-settings.mjs";

// Node's source loader may wrap the original TS module as CommonJS in tests.
const originalIndicators: Map<string, string> = indicatorsSource instanceof Map
    ? indicatorsSource
    : Reflect.get(indicatorsSource, "default");

interface MessageContext {
    messageId: string;
    channelId?: string | null;
    message?: { id: string; channel_id?: string; content?: string; };
}

interface Accessory {
    (): void;
    update?(id?: string): void;
}

type SwitchSpec = { type: "switch"; title: string; default: boolean; onChange(): void; };
type TextSpec = { type: "text"; title: string; description?: string; default: string; onChange(): void; };
interface Host {
    settings: {
        define(schema: {
            toneIndicatorsEnabled: SwitchSpec;
            toneIndicatorsPrefix: TextSpec;
            toneIndicatorsCustomIndicators: TextSpec;
        }): {
            readonly toneIndicatorsEnabled: boolean;
            readonly toneIndicatorsPrefix: string;
            readonly toneIndicatorsCustomIndicators: string;
        };
    };
    ui: {
        addMessageAccessory?(options: {
            placement: "content";
            render(context: MessageContext): string | undefined;
        }): Accessory;
    };
}

interface Defaults {
    enabled?: boolean;
    prefix?: string;
    customIndicators?: string;
}

const defaultPrefix = "/";
const maxMessageLength = 8_000;
const maxCustomLength = 8_192;
const maxCustomEntries = 64;
const maxDefinitionsShown = 8;
const markdownPrefix = /[*_~`|]/;
const protectedSyntax = [
    /\\[^\r\n]|`+|\|\|/.source,
    /!?\[(?:\\[^\r\n]|[^\[\]\\\r\n]|\[[^\[\]\r\n]{0,1024}\]){0,1024}\]\((?:\\[^\r\n]|[^()\\\r\n]|\([^()\r\n]{0,2048}\)){0,2048}\)/.source,
    /<[^<>\r\n]{1,2048}>/.source,
    /\b(?:[a-z][a-z0-9+.-]{0,20}:\/\/|www\.|discord\.(?:gg|com)\/)[^\s<>`]+/.source
].join("|");

function validPrefix(value: unknown) {
    return isPortableToneIndicatorPrefix(value) ? value : defaultPrefix;
}

function readCustom(value: unknown) {
    const custom = new Map<string, string>();
    if (typeof value !== "string" || value.length > maxCustomLength) return custom;
    for (const entry of value.split(";", maxCustomEntries)) {
        const equals = entry.indexOf("=");
        if (equals < 1) continue;
        const name = entry.slice(0, equals).trim().toLowerCase();
        const meaning = entry.slice(equals + 1).trim();
        if (!name || name === "_" || name.length > 48 || !meaning || meaning.length > 120
            || /[\s\p{C}]/u.test(name) || /[\p{C}\u2028\u2029]/u.test(meaning)) continue;
        custom.set(name, meaning);
    }
    return custom;
}

function escapeRegex(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileRule(prefix: string, rawCustom: unknown) {
    const custom = readCustom(rawCustom);
    const names = new Set([...originalIndicators.keys(), ...custom.keys()].map(name => name.replace(/^_/, "")));
    const definitions = new Map<string, string>();
    for (const name of names) {
        const meaning = custom.get(name) ?? custom.get("_" + name)
            ?? originalIndicators.get(name) ?? originalIndicators.get("_" + name);
        if (meaning) definitions.set(name, meaning);
    }

    const escaped = escapeRegex(prefix);
    const start = markdownPrefix.test(prefix) ? "(?:\\\\)?" + escaped : escaped;
    const alternatives = [...definitions.keys()].sort((a, b) => b.length - a.length).map(escapeRegex).join("|");
    const pattern = new RegExp("(^|\\s)" + start + "(" + alternatives + ")(?![\\p{L}\\p{M}\\p{N}_/])", "giu");
    return { prefix, definitions, pattern };
}

function endOfCode(text: string, start: number, width: number) {
    const nextLine = text.indexOf("\n", start);
    const delimiters = /`+/g;
    delimiters.lastIndex = start;
    let delimiter: RegExpExecArray | null;
    while ((delimiter = delimiters.exec(text))) {
        if (delimiter[0].length === width && (width < 3 || nextLine < 0 || delimiter.index < nextLine)) {
            return delimiters.lastIndex;
        }
        if (width >= 3 && delimiter[0].length >= width && nextLine >= 0) {
            const lineStart = text.lastIndexOf("\n", delimiter.index - 1) + 1;
            if (/^[ \t]*$/.test(text.slice(lineStart, delimiter.index))) return delimiters.lastIndex;
        }
    }
    return width >= 3 ? text.length : start;
}

function endOfSpoiler(text: string, start: number) {
    let close = text.indexOf("||", start);
    while (close !== -1) {
        let before = close;
        while (before > start && text[before - 1] === "\\") before--;
        if ((close - before) % 2 === 0) return close + 2;
        close = text.indexOf("||", close + 1);
    }
    return text.length;
}

function* protectedRanges(text: string) {
    const tokens = new RegExp(protectedSyntax, "giu");
    let symbol: RegExpExecArray | null;
    while ((symbol = tokens.exec(text))) {
        const [part] = symbol;
        if (part.startsWith("\\")) continue;
        const start = tokens.lastIndex;
        const end = part === "||" ? endOfSpoiler(text, start)
            : part.startsWith("`") ? endOfCode(text, start, part.length) : start;
        if (part.startsWith("`") && start === end) continue;
        tokens.lastIndex = end;
        yield { start: symbol.index, end };
    }
}

function formatIndicators(text: string, { prefix, definitions, pattern }: ReturnType<typeof compileRule>) {
    const labels = new Map<string, string>();
    const ranges = protectedRanges(text);
    let masked: ReturnType<typeof ranges.next> | undefined;
    for (const match of text.matchAll(pattern)) {
        const start = match.index + match[1].length;
        const end = match.index + match[0].length;
        masked ??= ranges.next();
        while (!masked.done && masked.value.end <= start) masked = ranges.next();
        if (!masked.done && masked.value.start < end) continue;

        const key = match[2].toLowerCase();
        const definition = definitions.get(key);
        if (definition && !labels.has(key)) labels.set(key, prefix + match[2] + " — " + definition);
        if (labels.size >= maxDefinitionsShown) break;
    }
    return labels.size ? [...labels.values()].join(" · ") : undefined;
}

export function registerToneIndicators(host: Host, defaults: Defaults = {}) {
    if (typeof host.ui.addMessageAccessory !== "function") return;
    let accessory: Accessory | undefined;
    let rule: ReturnType<typeof compileRule> | undefined;
    let previousCustom: unknown;
    const refresh = () => { accessory?.update?.(); };
    const settings = host.settings.define({
        toneIndicatorsEnabled: {
            type: "switch", title: "Afficher les indicateurs de ton", default: defaults.enabled === true, onChange: refresh
        },
        toneIndicatorsPrefix: {
            type: "text", title: "Préfixe des indicateurs de ton", default: validPrefix(defaults.prefix), onChange: refresh
        },
        toneIndicatorsCustomIndicators: {
            type: "text",
            title: "Indicateurs de ton personnalisés",
            description: "Écris les indicateurs au format nom=définition et sépare-les par des points-virgules.",
            default: defaults.customIndicators ?? "",
            onChange: refresh
        }
    });

    accessory = host.ui.addMessageAccessory({
        placement: "content",
        render({ message, messageId, channelId }) {
            if (settings.toneIndicatorsEnabled !== true || !messageId || message?.id !== messageId
                || (channelId && message.channel_id !== channelId)) return;
            const { content } = message;
            if (typeof content !== "string" || !content || content.length > maxMessageLength) return;
            const prefix = validPrefix(settings.toneIndicatorsPrefix);
            const custom = settings.toneIndicatorsCustomIndicators;
            if (!rule || rule.prefix !== prefix || previousCustom !== custom) {
                rule = compileRule(prefix, custom);
                previousCustom = custom;
            }
            return formatIndicators(content, rule);
        }
    });

    return {
        title: "Indicateurs de ton",
        description: "Affiche la signification des indicateurs comme /j et /srs sous les messages.",
        refresh
    };
}
