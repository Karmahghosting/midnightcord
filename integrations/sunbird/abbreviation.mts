/*
 * Midnightcord port of Abbreviation using the public pre-send callback.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { transformOutsideCode } from "./outgoing-text.mjs";

type MatchMode = "word" | "exact";
interface Host {
    settings: {
        define(schema: {
            abbreviationEnabled: { type: "switch"; title: string; default: boolean; };
            abbreviationMatchMode: { type: "select"; title: string; default: MatchMode; options: { value: MatchMode; label: string; }[]; };
            abbreviationCaseSensitive: { type: "switch"; title: string; default: boolean; };
            abbreviationEntries: { type: "text"; title: string; description: string; default: string; multiline: true; };
        }): {
            readonly abbreviationEnabled: boolean;
            readonly abbreviationMatchMode: MatchMode;
            readonly abbreviationCaseSensitive: boolean;
            readonly abbreviationEntries: string;
        };
    };
}

const maximumEntries = 64;
const maximumEntriesLength = 16_384;
const maximumMessageLength = 4_000;
const standardMessageLength = 2_000;
const abbreviationPattern = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]{0,31}$/u;

function readEntries(raw: unknown, caseSensitive: boolean) {
    const entries = new Map<string, string>();
    if (typeof raw !== "string" || raw.length > maximumEntriesLength) return entries;
    let rows: unknown;
    try { rows = JSON.parse(raw); } catch { return entries; }
    if (!Array.isArray(rows) || rows.length > maximumEntries) return entries;
    for (const row of rows) {
        if (!row || typeof row !== "object" || typeof row.abbrev !== "string" || typeof row.phrase !== "string") continue;
        const spelling = row.abbrev.trim().normalize("NFC");
        const phrase = row.phrase.trim();
        if (!abbreviationPattern.test(spelling) || !phrase || phrase.length > 512 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(phrase)) continue;
        const key = caseSensitive ? spelling : spelling.toLowerCase();
        if (!entries.has(key)) entries.set(key, phrase);
    }
    return entries;
}

export function registerAbbreviation(host: Host, defaults: { enabled?: boolean; matchMode?: string; caseSensitive?: boolean; } = {}) {
    const settings = host.settings.define({
        abbreviationEnabled: { type: "switch", title: "Développer les abréviations à l’envoi", default: defaults.enabled === true },
        abbreviationMatchMode: {
            type: "select", title: "Appliquer les abréviations", default: defaults.matchMode === "exact" ? "exact" : "word",
            options: [{ value: "word", label: "Mot par mot" }, { value: "exact", label: "Au message entier" }]
        },
        abbreviationCaseSensitive: { type: "switch", title: "Distinguer les majuscules des minuscules", default: defaults.caseSensitive === true },
        abbreviationEntries: {
            type: "text", title: "Liste des abréviations", default: "[]", multiline: true,
            description: 'Un tableau JSON de 64 entrées au maximum, comme [{"abbrev":"rdv","phrase":"rendez-vous"}].'
        }
    });

    let source: unknown;
    let previousCase = false;
    let entries = new Map<string, string>();

    return {
        module: { title: "Abréviations", description: "Développe tes abréviations dans les messages envoyés." },
        transform(text: string) {
            if (settings.abbreviationEnabled !== true || !text || text.length > maximumMessageLength) return text;
            const caseSensitive = settings.abbreviationCaseSensitive === true;
            const raw = settings.abbreviationEntries;
            if (raw !== source || caseSensitive !== previousCase) {
                source = raw;
                previousCase = caseSensitive;
                entries = readEntries(raw, caseSensitive);
            }
            if (!entries.size) return text;
            const limit = text.length <= standardMessageLength ? standardMessageLength : maximumMessageLength;
            function lookup(word: string) {
                const normalized = word.normalize("NFC");
                return entries.get(caseSensitive ? normalized : normalized.toLowerCase());
            }
            if (settings.abbreviationMatchMode === "exact") {
                const match = lookup(text.trim());
                return match && match.length <= limit ? match : text;
            }

            let size = text.length;
            let overflow = false;
            const output = transformOutsideCode(text, prose => prose.replace(/\S+/gu, word => {
                const replacement = overflow ? undefined : lookup(word);
                if (!replacement) return word;
                size += replacement.length - word.length;
                if (size > limit) { overflow = true; return word; }
                return replacement;
            }));
            return overflow ? text : output;
        }
    };
}
