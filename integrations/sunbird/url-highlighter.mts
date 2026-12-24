/*
 * Midnightcord port of UrlHighlighter by prism.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { transformOutsideCode } from "./outgoing-text.mjs";
import { isSnowflake } from "./portable-settings.mjs";
import { readClassicUrlPatterns, readNativeUrlPatterns } from "./url-highlighter-settings.mjs";

type Setting = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Preview = { text: string; color: number; markup?: true; textColor?: number; };
type Rule = { segments: (string | RegExp)[]; color: number; };
type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & {
    messageId: string;
    message?: { id?: unknown; channel_id?: unknown; guild_id?: unknown; type?: unknown; flags?: unknown; content?: unknown; embed_links?: unknown; };
};

interface Host {
    settings: { define(schema: {
        urlHighlighterEnabled: Setting;
        urlHighlighterBold: Setting;
        urlHighlighterSingleLink: Setting;
        urlHighlighterEmbeds?: Setting;
        urlHighlighterPatterns: { type: "text"; title: string; description: string; default: string; multiline: true; onChange(): void; };
    }): {
        readonly urlHighlighterEnabled: boolean;
        readonly urlHighlighterBold: boolean;
        readonly urlHighlighterSingleLink?: boolean;
        readonly urlHighlighterEmbeds?: boolean;
        readonly urlHighlighterPatterns: string;
    }; };
    ui: {
        currentPlace?(): Place;
        addMessageAccessory?(options: {
            placement: "content";
            shouldHydrate?(): boolean;
            render(context: Context): Preview | undefined;
        }): () => void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Mettre en évidence les liens correspondants";
const maxMessageLength = 4_000;
const maxCandidates = 12;
const maxLinkLength = 1_024;
const maxPreviews = 3;
const maxEmbedLinks = 10;
const suppressEmbeds = 1 << 2;
const forbiddenCharacters = /[\p{Cc}\p{Cf}\p{Surrogate}]/u;
const linkTokens = /\\[^\r\n]|\|\||https?:\/\/[^\s<>`"'|\\]+/gi;
const authority = /^https?:\/\/([a-z\d-]+(?:\.[a-z\d-]+)+)(?::(\d{1,5}))?(?=[/?#]|$)/i;
const hiddenDestination = /\]\(\s*$/u;

function parsePatterns(raw: unknown) {
    return (readNativeUrlPatterns(raw)?.rows ?? []).flatMap(({ pattern, color }) => {
        if (!pattern) return [];
        // Stars are gaps between fixed-width segments. Never run a user-controlled regex.
        const segments = pattern.split("*").filter(Boolean).map(segment => segment.includes("?")
            ? new RegExp(segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\?/g, "."), "u")
            : segment);
        return [{ segments, color: 0xff000000 + Number.parseInt(color.slice(1), 16) }];
    });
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

function visibleMatches(source: string, embedLinks: readonly unknown[], rules: readonly Rule[], bold: boolean, tintSingle: boolean) {
    const previews: Preview[] = [];
    const seen = new Set<string>();
    const masked = maskedLinkRanges(source);
    let candidates = 0;
    let hidden = false;

    function addLink(text: string, fromContent = false) {
        if (text.length > maxLinkLength || forbiddenCharacters.test(text)) return;
        const url = text.toLowerCase();
        const parsed = authority.exec(url);
        if (!parsed) return;
        const [, hostname, port] = parsed;
        if (hostname.length > 253 || (port && (Number(port) < 1 || Number(port) > 65_535))
            || hostname.split(".").some(label => label.length > 63 || label.startsWith("-") || label.endsWith("-"))) return;
        const first = rules.find(rule => matches(url, rule));
        if (!first) return;
        const key = `${first.color}:${hostname}`;
        if (seen.has(key)) return;
        seen.add(key);
        const label = "Lien correspondant · " + hostname;
        const preview: Preview = bold ? { text: `**${label}**`, color: first.color, markup: true } : { text: label, color: first.color };
        // Sunbird tints the whole body. Never apply the tint to surrounding prose or an embed.
        if (tintSingle && fromContent && source.trim() === text) preview.textColor = first.color;
        previews.push(preview);
    }

    transformOutsideCode(source, (prose, offset) => {
        for (const token of prose.matchAll(linkTokens)) {
            const [text] = token;
            const start = offset + token.index;
            if (masked.some(([from, to]) => start >= from && start < to)) continue;
            if (text === "||") { hidden = !hidden; continue; }
            if (hidden || text.startsWith("\\")) continue;
            if (previews.length >= maxPreviews || candidates++ >= maxCandidates) break;
            const preceding = prose.slice(0, token.index);
            if ((preceding && !/[\s([{]$/u.test(preceding)) || hiddenDestination.test(preceding) || text.length > maxLinkLength) continue;
            addLink(text.replace(/[),.\];!:}]+$/u, ""), true);
        }
        return prose;
    });
    for (const url of embedLinks) {
        if (previews.length >= maxPreviews || candidates++ >= maxCandidates) break;
        if (typeof url === "string" && !/[\s<>`"'|\\]/u.test(url)) addLink(url);
    }
    return previews;
}

export function registerUrlHighlighter(host: Host,
    defaults: { enabled?: boolean; boldUrls?: boolean; highlightEmbeds?: boolean; patterns?: unknown; } = {}, embedUi?: Host["ui"]) {
    const { ui } = host;
    if (typeof ui.addMessageAccessory !== "function" || typeof ui.currentPlace !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const attach = ui.addMessageAccessory.bind(ui);
    const attachEmbeds = embedUi?.addMessageAccessory?.bind(embedUi);
    const currentPlace = ui.currentPlace.bind(ui);
    let active = true;
    let account: string | null | undefined;
    let removers: (() => void)[] = [];
    let rules: Rule[] = [];
    let content: string | undefined;
    let embedLinks: unknown[] = [];
    let previews: Preview[] = [];
    let registration: object;

    const settings = host.settings.define({
        urlHighlighterEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: refresh },
        urlHighlighterSingleLink: {
            type: "switch", title: "Colorer le texte si le message contient uniquement un lien", default: false, onChange: refresh
        },
        urlHighlighterBold: { type: "switch", title: "Afficher les liens correspondant en gras", default: defaults.boldUrls === true, onChange: refresh },
        ...(attachEmbeds && { urlHighlighterEmbeds: {
            type: "switch", title: "Surligner aussi les liens des aperçus", default: defaults.highlightEmbeds === true, onChange: refresh
        } }),
        urlHighlighterPatterns: {
            type: "text", title: "Motifs de liens et couleurs", multiline: true,
            description: 'Jusqu’à 24 motifs, avec * ou ?. Exemple [{"pattern":"*.example.com","color":"#eb7396"}].',
            default: (readNativeUrlPatterns(defaults.patterns) ?? readClassicUrlPatterns(defaults.patterns))?.serialized ?? "[]", onChange: refresh
        }
    });

    function render(context: Context, index: number, includeEmbeds: boolean) {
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
            || message.content.length > maxMessageLength) return;
        const { flags } = message;
        if (flags != null && (typeof flags !== "number" || !Number.isInteger(flags) || flags < 0 || flags > 0xffffffff
            || (flags & nonVisibleLogMessageFlags))) return;
        const embedsHidden = typeof flags === "number" && (flags & suppressEmbeds);
        const links = includeEmbeds && !embedsHidden && Array.isArray(message.embed_links)
            ? message.embed_links.slice(0, maxEmbedLinks) : [];
        if (!links.length && !/https?:\/\//i.test(message.content)) return;
        if (content !== message.content || links.length !== embedLinks.length || links.some((link, index) => link !== embedLinks[index])) {
            content = message.content;
            embedLinks = links;
            previews = visibleMatches(content, links, rules, settings.urlHighlighterBold === true, settings.urlHighlighterSingleLink === true);
        }
        return previews[index];
    }

    function removeAll() {
        const previous = removers;
        removers = [];
        for (const remove of previous) { try { remove(); } catch { } }
    }

    function refresh() {
        const current = registration = {};
        removeAll();
        content = undefined;
        embedLinks = [];
        previews = [];
        rules = active && settings.urlHighlighterEnabled === true ? parsePatterns(settings.urlHighlighterPatterns) : [];
        if (!rules.length) return;
        const embedMount = settings.urlHighlighterEmbeds === true ? attachEmbeds : undefined;
        const mount = embedMount ?? attach;
        const currentRegistration = () => registration === current;
        try {
            for (let index = 0; index < maxPreviews; index++) {
                removers.push(mount({ placement: "content", shouldHydrate: currentRegistration,
                    render: context => currentRegistration() ? render(context, index, Boolean(embedMount)) : undefined }));
            }
        } catch { registration = {}; removeAll(); }
    }

    host.onAccountSwitch(id => { account = isSnowflake(id) ? id : null; refresh(); });
    host.onUnload(() => { active = false; refresh(); });

    return { title, description: "Affiche sous les messages les domaines associés à tes motifs de liens.", refresh };
}
