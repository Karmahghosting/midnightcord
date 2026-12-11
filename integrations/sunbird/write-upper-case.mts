/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isPortableUpperCaseBlockedWords } from "./portable-settings.mjs";

interface Host {
    settings: {
        define(schema: {
            writeUpperCaseEnabled: { type: "switch"; title: string; default: boolean; };
            writeUpperCaseBlockedWords: { type: "text"; title: string; description: string; default: string; };
        }): { readonly writeUpperCaseEnabled: boolean; readonly writeUpperCaseBlockedWords: string; };
    };
}

const defaultBlockedWords = "http, https, ok";
const messageLengthLimit = 32_000;
const firstLetter = /^\p{L}/u;
const urlEnd = /[.!?…！？。]+['"’”»\])}*_~|]*$/u;
const tokens = [
    /\\[^\r\n]|`+/.source,
    /!?\[(?:\\.|[^\[\]\\\r\n]){0,1024}\]\((?:\\.|[^()\\\r\n]|\([^()\r\n]*\)){1,2048}\)/.source,
    /<[^<>\r\n]+>|@(?:everyone|here)\b/.source,
    /((?:(?:https?|ftp):\/\/|www\.|discord\.(?:gg|com)\/)[^\s<>`]+|[\p{L}\p{N}_.+-]{1,64}@[\p{L}\p{N}.-]{1,253}\.[a-z]{2,})/u.source,
    /([.!?…！？。]+['"’”»\])}*_~|]*(?=\s|$))/.source,
    /([\p{L}\p{N}][\p{L}\p{M}\p{N}_'’-]*)/u.source
].join("|");

function endOfCode(text: string, start: number, width: number) {
    const delimiters = /`+/g;
    delimiters.lastIndex = start;
    let delimiter: RegExpExecArray | null;
    while ((delimiter = delimiters.exec(text)) !== null) {
        if (delimiter[0].length === width || (width >= 3 && delimiter[0].length >= width)) return delimiters.lastIndex;
    }
    return text.length;
}

function fold(text: string) {
    return text.normalize("NFC").toLowerCase();
}

function capitalise(text: string, exclusions: string) {
    const blockedWords = exclusions.slice(0, 2048).split(",").map(word => fold(word.trim())).filter(Boolean);
    const maxPrefixLength = blockedWords.reduce((longest, word) => Math.max(longest, word.length), 0);
    const parts = new RegExp(tokens, "giu");
    let atStart = true;
    let result = "";
    let offset = 0;
    let match: RegExpExecArray | null;

    while ((match = parts.exec(text)) !== null) {
        const [part, url, boundary, word] = match;
        if (part.startsWith("`")) {
            parts.lastIndex = endOfCode(text, parts.lastIndex, part.length);
            atStart = false;
            continue;
        }
        if (boundary || (url && urlEnd.test(url))) {
            atStart = true;
            continue;
        }
        if (atStart && word) {
            const first = firstLetter.exec(word)?.[0];
            const prefix = maxPrefixLength ? fold(text.slice(match.index, match.index + maxPrefixLength + 8)) : "";
            if (first && !blockedWords.some(blocked => prefix.startsWith(blocked))) {
                const upper = first.toUpperCase();
                if (upper !== first) {
                    result += text.slice(offset, match.index) + upper;
                    offset = match.index + first.length;
                }
            }
        }
        atStart = false;
    }

    return offset ? result + text.slice(offset) : text;
}

export function registerWriteUpperCase(host: Host, preferences: { enabled?: boolean; blockedWords?: string; } = {}) {
    const settings = host.settings.define({
        writeUpperCaseEnabled: {
            type: "switch", title: "Commencer les phrases par une majuscule", default: preferences.enabled === true
        },
        writeUpperCaseBlockedWords: {
            type: "text", title: "Préfixes à laisser tels quels",
            description: "Sépare les préfixes par des virgules. La casse est ignorée.",
            default: isPortableUpperCaseBlockedWords(preferences.blockedWords) ? preferences.blockedWords : defaultBlockedWords
        }
    });

    return {
        module: { title: "Majuscules automatiques", description: "Ajoute une majuscule au début des phrases à l’envoi." },
        transform(text: string) {
            if (!settings.writeUpperCaseEnabled || text.length > messageLengthLimit) return text;
            const blocked = settings.writeUpperCaseBlockedWords;
            return capitalise(text, typeof blocked === "string" ? blocked : defaultBlockedWords);
        }
    };
}
