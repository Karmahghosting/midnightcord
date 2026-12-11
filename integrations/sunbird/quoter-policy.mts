/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake, portableChoices } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mjs";

export const quoteCardPort = 43924;
export const quoteCardRoute = "/v1/quote";
export const maxQuoteAvatarBytes = 256 * 1024;
export const maxQuoteCardBytes = 2 * 1024 * 1024;
export const quoteCardCode = /^mcq1\.[A-Za-z0-9_-]{43}(?![\s\S])/u;
export const quoteFonts = portableChoices.Quoter.quoteFont;

type QuoteFont = typeof quoteFonts[number];
type QuoteSettings = { quoteFont: QuoteFont; grayscale: boolean; showWatermark: boolean; watermark: string; saveAsGif: boolean; };
type User = { id?: unknown; username?: unknown; global_name?: unknown; avatar?: unknown; };
type Message = { content: string; author: User; mentions?: unknown; };

const avatarHash = /^(?:a_)?[0-9a-f]{32}(?![\s\S])/u;
const control = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/gu;
const userTags = /<@!?([1-9]\d{16,19})>/gu;

export function isQuoteFont(value: unknown): value is QuoteFont {
    return typeof value === "string" && quoteFonts.some(font => font === value);
}

function safeLabel(value: unknown, length: number) {
    if (typeof value !== "string" || value.length > length) return;
    const label = value.replace(control, "").trim();
    if (label && label.length === value.trim().length) return label;
}

export function prepareQuoteCard(message: Message, settings: QuoteSettings) {
    if (typeof message?.content !== "string" || message.content.length > 4_000 || !isSnowflake(message.author?.id)) return;
    const username = safeLabel(message.author.username, 80);
    if (!username) return;
    const displayName = safeLabel(message.author.global_name, 128) ?? username;

    const withoutSpoilers = message.content.replace(/\|\|[\s\S]*?\|\|/gu, "[spoiler]");
    if (withoutSpoilers.includes("||")) return;
    const mentions = new Map<string, string>();
    if (Array.isArray(message.mentions)) for (const mention of message.mentions.slice(0, 100)) {
        const name = safeLabel(mention?.username, 80);
        if (isSnowflake(mention?.id) && name) mentions.set(mention.id, name);
    }
    const text = withoutSpoilers.normalize("NFC").replace(/\r\n?/gu, "\n")
        .replace(control, character => character === "\n" ? character : character === "\t" ? " " : "")
        .replace(userTags, (_, user: string) => "@" + (mentions.get(user) ?? "utilisateur"))
        .replace(/<@&[1-9]\d{16,19}>/gu, "@rôle")
        .replace(/<#[1-9]\d{16,19}>/gu, "#salon")
        .replace(/<a?:(\w{1,32}):[1-9]\d{16,19}>/gu, ":$1:")
        .trim();
    if (!text || text.length > 1_600 || text.split("\n").length > 24) return;
    const secrets = inspectSecretText(text);
    if (secrets === "tooLong" || secrets.length) return;
    const avatar = typeof message.author.avatar === "string" && avatarHash.test(message.author.avatar)
        ? "https://cdn.discordapp.com/avatars/" + message.author.id + "/" + message.author.avatar + ".png?size=512" : undefined;

    return {
        settings: {
            text, displayName, username, quoteFont: settings.quoteFont, grayScale: settings.grayscale,
            watermark: settings.showWatermark ? safeLabel(settings.watermark, 32) ?? "" : "",
            format: settings.saveAsGif ? "gif" as const : "png" as const
        },
        avatar
    };
}

export function isQuotePng(bytes: Uint8Array, maxBytes: number) {
    if (bytes.length < 33 || bytes.length > maxBytes) return false;
    const header = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
    return header.every((byte, index) => byte === bytes[index]);
}

export function isQuoteAvatar(bytes: Uint8Array) {
    if (!isQuotePng(bytes, maxQuoteAvatarBytes)) return false;
    const dimensions = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = dimensions.getUint32(16);
    const height = dimensions.getUint32(20);
    return width >= 1 && width <= 512 && height >= 1 && height <= 512;
}

export function isRenderedQuoteCard(bytes: Uint8Array, format: "png" | "gif") {
    if (bytes.length < 33 || bytes.length > maxQuoteCardBytes) return false;
    const dimensions = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (format === "png") {
        const trailer = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];
        return isQuotePng(bytes, maxQuoteCardBytes) && dimensions.getUint32(16) === 1200 && dimensions.getUint32(20) === 600
            && trailer.every((byte, index) => byte === bytes[bytes.length - trailer.length + index]);
    }
    return bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 56 && bytes[4] === 57 && bytes[5] === 97
        && dimensions.getUint16(6, true) === 1200 && dimensions.getUint16(8, true) === 600 && bytes[bytes.length - 1] === 59;
}
