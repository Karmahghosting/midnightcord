/*
 * Midnightcord port of UrlHighlighter by prism.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { transformOutsideCode } from "./outgoing-text.mjs";
import { isSnowflake } from "./portable-settings.mjs";

type Setting = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Preview = { text: string; color: number; markup?: true; };
type Rule = { segments: (string | RegExp)[]; color: number; };
type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & {
    messageId: string;
    message?: { id?: unknown; channel_id?: unknown; guild_id?: unknown; type?: unknown; flags?: unknown; content?: unknown; };
};

interface Host {
    settings: { define(schema: {
        urlHighlighterEnabled: Setting;
        urlHighlighterBold: Setting;
        urlHighlighterPatterns: { type: "text"; title: string; description: string; default: string; multiline: true; onChange(): void; };
    }): {
        readonly urlHighlighterEnabled: boolean;
        readonly urlHighlighterBold: boolean;
        readonly urlHighlighterPatterns: string;
    }; };
    ui: {
        currentPlace?(): Place;
        addMessageAccessory?(options: { placement: "content"; render(context: Context): Preview | undefined; }): () => void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Mettre en évidence les liens correspondants";
const maxRules = 24;
const maxPatternLength = 128;
const maxSettingsLength = 6_144;
const maxMessageLength = 4_000;
const maxCandidates = 12;
const maxLinkLength = 1_024;
const maxPreviews = 3;
const rgbHex = /^#[\da-f]{6}(?![\s\S])/i;
const forbiddenCharacters = /[\p{Cc}\p{Cf}\p{Surrogate}]/u;
const linkTokens = /\\[^\r\n]|\|\||https?:\/\/[^\s<>`"'|\\]+/gi;
const authority = /^https?:\/\/([a-z\d-]+(?:\.[a-z\d-]+)+)(?::(\d{1,5}))?(?=[/?#]|$)/i;
const hiddenDestination = /\]\(\s*$/u;

function parsePatterns(raw: unknown) {
    if (typeof raw !== "string" || raw.length > maxSettingsLength) return [];
    try {
        const values: unknown = JSON.parse(raw);
        if (!Array.isArray(values) || values.length > maxRules) return [];
        return (values as unknown[]).flatMap(value => {
            if (!value || typeof value !== "object" || Array.isArray(value)) return [];
            const { pattern, color } = value as { pattern?: unknown; color?: unknown; };
            if (typeof pattern !== "string" || pattern.length > maxPatternLength || forbiddenCharacters.test(pattern)
                || !pattern.trim() || typeof color !== "string" || !rgbHex.test(color)) return [];
            // Stars are gaps between fixed-width segments. Never run a user-controlled regex.
            const segments = pattern.trim().toLowerCase().split("*").filter(Boolean).map(segment => segment.includes("?")
                ? new RegExp(segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\?/g, "."), "u")
                : segment);
            return [{ segments, color: 0xff000000 + Number.parseInt(color.slice(1), 16) }];
        });
    } catch { return []; }
}

function matches(url: string, { segments }: Rule) {
    let remaining = url;
    for (const segment of segments) {
        if (typeof segment === "string") {
            const index = remaining.indexOf(segment);
            if (index < 0) return false;
            remaining = remaining.slice(index + segment.length);
        } else {
            const found = segment.exec(remaining);
            if (!found) return false;
            remaining = remaining.slice(found.index + found[0].length);
        }
    }
    return true;
}

function maskedLinkRanges(source: string) {
    const brackets: number[] = [];
    const ranges: [number, number][] = [];
    let depth = 0;
    let start = 0;
    for (let cursor = 0; cursor < source.length; cursor++) {
        const character = source[cursor];
        if (character === "\\") { cursor++; continue; }
        if (depth) {
            if (character === "(") depth++;
            else if (character === ")" && --depth === 0) ranges.push([start, cursor + 1]);
        } else if (character === "[") brackets.push(cursor);
        else if (character === "]" && brackets.length) {
            const label = brackets.pop()!;
            let destination = cursor + 1;
            while (source[destination] === " " || source[destination] === "\t") destination++;
            if (source[destination] === "(") {
                start = label;
                depth = 1;
                cursor = destination;
            }
        }
    }
    if (depth) ranges.push([start, source.length]);
    return ranges;
}

function visibleMatches(source: string, rules: readonly Rule[], bold: boolean) {
    const previews: Preview[] = [];
    const seen = new Set<string>();
    const masked = maskedLinkRanges(source);
    let candidates = 0;
    let hidden = false;
    transformOutsideCode(source, (prose, offset) => {
        for (const token of prose.matchAll(linkTokens)) {
            const [text] = token;
            const start = offset + token.index;
            if (masked.some(([from, to]) => start >= from && start < to)) continue;
            if (text === "||") { hidden = !hidden; continue; }
            if (hidden || text.startsWith("\\")) continue;
            if (previews.length >= maxPreviews || candidates++ >= maxCandidates) break;
            const preceding = prose.slice(0, token.index);
            if ((preceding && !/[\s([{]$/u.test(preceding)) || hiddenDestination.test(preceding) || text.length > maxLinkLength
                || forbiddenCharacters.test(text)) continue;
            const url = text.replace(/[),.\];!:}]+$/u, "").toLowerCase();
            const parsed = authority.exec(url);
            if (!parsed) continue;
            const [, hostname, port] = parsed;
            if (hostname.length > 253 || (port && (Number(port) < 1 || Number(port) > 65_535))
                || hostname.split(".").some(label => label.length > 63 || label.startsWith("-") || label.endsWith("-"))) continue;
            const first = rules.find(rule => matches(url, rule));
            if (!first) continue;
            const key = `${first.color}:${hostname}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const label = "Lien correspondant · " + hostname;
            previews.push(bold ? { text: `**${label}**`, color: first.color, markup: true } : { text: label, color: first.color });
        }
        return prose;
    });
    return previews;
}

function initialPatterns(value: unknown) {
    if (typeof value === "string") return value.length <= maxSettingsLength ? value : "[]";
    if (!Array.isArray(value) || value.length > maxRules) return "[]";
    try {
        const raw = JSON.stringify(value);
        return raw.length <= maxSettingsLength ? raw : "[]";
    } catch { return "[]"; }
}

export function registerUrlHighlighter(host: Host, defaults: { enabled?: boolean; boldUrls?: boolean; patterns?: unknown; } = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAccessory !== "function" || typeof ui.currentPlace !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const attach = ui.addMessageAccessory.bind(ui);
    const currentPlace = ui.currentPlace.bind(ui);
    let active = true;
    let account: string | null | undefined;
    let removers: (() => void)[] = [];
    let rules: Rule[] = [];
    let content: string | undefined;
    let previews: Preview[] = [];

    const settings = host.settings.define({
        urlHighlighterEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: refresh },
        urlHighlighterBold: { type: "switch", title: "Afficher les liens correspondant en gras", default: defaults.boldUrls === true, onChange: refresh },
        urlHighlighterPatterns: {
            type: "text", title: "Motifs de liens et couleurs", multiline: true,
            description: 'Jusqu’à 24 motifs, avec * ou ?. Exemple [{"pattern":"*.example.com","color":"#eb7396"}].',
            default: initialPatterns(defaults.patterns), onChange: refresh
        }
    });

    function render(context: Context, index: number) {
        if (!active || settings.urlHighlighterEnabled !== true || !rules.length || !isSnowflake(context.messageId)) return;
        let place: Place;
        try { place = currentPlace(); } catch { return; }
        const { currentUserId, channelId, guildId } = place;
        const message = context.message;
        if (!isSnowflake(currentUserId) || !isSnowflake(channelId) || (guildId != null && !isSnowflake(guildId))
            || (account !== undefined && account !== currentUserId)
            || (context.currentUserId != null && context.currentUserId !== currentUserId)
            || (context.channelId != null && context.channelId !== channelId) || (context.guildId != null && context.guildId !== guildId)
            || message?.id !== context.messageId || message.channel_id !== channelId || (message.guild_id != null && message.guild_id !== guildId)
            || (message.type !== undefined && message.type !== 0 && message.type !== 19) || typeof message.content !== "string"
            || !message.content || message.content.length > maxMessageLength || !/https?:\/\//i.test(message.content)) return;
        const { flags } = message;
        if (flags != null && (typeof flags !== "number" || !Number.isInteger(flags) || flags < 0 || flags > 0xffffffff
            || (flags & (nonVisibleLogMessageFlags | (1 << 2))))) return;
        if (content !== message.content) {
            content = message.content;
            previews = visibleMatches(content, rules, settings.urlHighlighterBold === true);
        }
        return previews[index];
    }

    function removeAll() {
        const previous = removers;
        removers = [];
        for (const remove of previous) { try { remove(); } catch { } }
    }

    function refresh() {
        removeAll();
        content = undefined;
        previews = [];
        rules = active && settings.urlHighlighterEnabled === true ? parsePatterns(settings.urlHighlighterPatterns) : [];
        if (!rules.length) return;
        try {
            for (let index = 0; index < maxPreviews; index++) {
                removers.push(attach({ placement: "content", render: context => render(context, index) }));
            }
        } catch { removeAll(); }
    }

    host.onAccountSwitch(id => { account = isSnowflake(id) ? id : null; refresh(); });
    host.onUnload(() => { active = false; refresh(); });

    return { title, description: "Affiche sous les messages les domaines associés à tes motifs de liens.", refresh };
}
