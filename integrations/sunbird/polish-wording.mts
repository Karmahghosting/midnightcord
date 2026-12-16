/*
 * Midnightcord port of the PolishWording plugin.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { transformOutsideCode } from "./outgoing-text.mjs";
import { isPolishPunctuationFrequency, isPortablePolishBlockedWords, polishPunctuationFrequencyBounds } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; };
interface Host {
    settings: {
        define(schema: {
            polishWordingEnabled: Switch;
            polishWordingQuickDisable: Switch;
            polishWordingFixApostrophes: Switch;
            polishWordingExpandContractions: Switch;
            polishWordingFixCapitalization: Switch;
            polishWordingFixPunctuation: Switch;
            polishWordingFixPunctuationFrequency: { type: "number"; title: string; default: number; writable: true; min: number; max: number; };
            polishWordingBlockedWords: { type: "text"; title: string; default: string; };
        }): {
            readonly polishWordingEnabled: boolean;
            readonly polishWordingQuickDisable: boolean;
            readonly polishWordingFixApostrophes: boolean;
            readonly polishWordingExpandContractions: boolean;
            readonly polishWordingFixCapitalization: boolean;
            readonly polishWordingFixPunctuation: boolean;
            readonly polishWordingFixPunctuationFrequency: number;
            readonly polishWordingBlockedWords: string;
        };
    };
}

interface Formatting {
    fixApostrophes: boolean;
    expand: boolean;
    capitalise: boolean;
    punctuate: boolean;
    blocked: ReadonlySet<string>;
}

// Keep the Electron plugin's English expansions. Its entry point depends on
// Electron/Discord settings, so importing it would also load that runtime.
const expansions = new Map(Object.entries({
    "wasn't": "was not",
    "can't": "cannot",
    "don't": "do not",
    "won't": "will not",
    "isn't": "is not",
    "aren't": "are not",
    "haven't": "have not",
    "hasn't": "has not",
    "hadn't": "had not",
    "doesn't": "does not",
    "didn't": "did not",
    "shouldn't": "should not",
    "wouldn't": "would not",
    "couldn't": "could not",
    "that's": "that is",
    "what's": "what is",
    "there's": "there is",
    "how's": "how is",
    "where's": "where is",
    "when's": "when is",
    "who's": "who is",
    "why's": "why is",
    "you'll": "you will",
    "i'll": "I will",
    "they'll": "they will",
    "it'll": "it will",
    "i'm": "I am",
    "you're": "you are",
    "they're": "they are",
    "he's": "he is",
    "she's": "she is",
    "i've": "I have",
    "you've": "you have",
    "we've": "we have",
    "they've": "they have",
    "you'd": "you would",
    "he'd": "he would",
    "she'd": "she would",
    "it'd": "it would",
    "we'd": "we would",
    "they'd": "they would",
    "y'all": "you all",
    "here's": "here is"
}));
const missingApostrophes = new Map([...expansions.keys()].map(word => [word.replace("'", ""), word]));
for (const ambiguous of ["ill", "shed", "wed"]) missingApostrophes.delete(ambiguous);

const abbreviations = new Set(["mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs"]);
const maxMessageLength = 4_000;
const tokens = new RegExp([
    /\\[^\r\n]/.source,
    /!?\[(?:\\[^\r\n]|[^\[\]\\\r\n]|\[[^\[\]\r\n]{0,1024}\]){0,1024}\]\((?:\\[^\r\n]|[^()\\\r\n]|\([^()\r\n]{0,2048}\)){0,2048}\)/.source,
    /<[^<>\r\n]{1,2048}>/.source,
    /\b(?:[a-z][a-z0-9+.-]{0,20}:\/\/|www\.|discord\.(?:gg|com)\/)[^\s<>`]+/.source,
    /[\p{L}\p{N}_.+-]{1,64}@[\p{L}\p{N}.-]{1,253}\.[a-z]{2,63}\b/u.source,
    /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}[a-z]{2,63}(?:[/?#][^\s<>`]*)?\b/i.source,
    /[@#][\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_-]|\.(?=[\p{L}\p{N}_])){0,80}|:[a-z0-9_]{2,32}:/u.source,
    /\b(?:[a-z]\.){2,}/i.source,
    /([.?!…！？。]+['"’”»\])}*_~|]*)(?=\s|$)/u.source,
    /([\p{L}\p{N}_][\p{L}\p{M}\p{N}_'’-]*)/u.source,
    /(\r\n|\n|\r)/.source
].join("|"), "giu");
const barePronoun = /^i(?:['’](?:m|ll|ve|d))?$/;
const wordEnd = /[\p{L}\p{M}\p{N}]$/u;
const onlyHorizontalSpace = /^[ \t]*$/;

function fold(word: string) {
    return word.normalize("NFC").toLowerCase();
}

function restoreCase(text: string, from: string) {
    const letters = from.match(/[a-z]/gi) ?? [];
    let index = 0;
    return text.replace(/[a-z]/gi, letter => {
        const casing = letters[Math.min(index++, letters.length - 1)];
        return casing && casing === casing.toUpperCase() ? letter.toUpperCase() : letter.toLowerCase();
    });
}

function fixWord(word: string, formatting: Formatting, start: boolean, after: string) {
    if (formatting.fixApostrophes || formatting.expand) {
        const corrected = missingApostrophes.get(word.toLowerCase());
        if (corrected) word = restoreCase(corrected, word);
    }

    if (formatting.capitalise) {
        const newSentence = start && !formatting.blocked.has(fold(word));
        const pronoun = barePronoun.test(word) && (word !== "i" || !/^\s+is\b/.test(after));
        if (newSentence || pronoun) word = word.replace(/^\p{L}/u, letter => letter.toUpperCase());
    }

    if (formatting.expand) {
        const expanded = expansions.get(word.toLowerCase().replace("’", "'"));
        if (expanded) word = restoreCase(expanded, word);
    }
    return word;
}

function formatProse(text: string, formatting: Formatting, startOfMessage: boolean) {
    let start = startOfMessage;
    let result = "";
    let offset = 0;
    let previousWord = "";
    for (const match of text.matchAll(tokens)) {
        const [part, punctuation, word, newline] = match;
        const gap = text.slice(offset, match.index);
        const endOfLine = newline && formatting.punctuate && wordEnd.test(previousWord) && onlyHorizontalSpace.test(gap);
        if (endOfLine) result += ".";
        result += gap;
        offset = match.index + part.length;

        if (word) {
            result += fixWord(word, formatting, start, text.slice(offset, offset + 16));
            previousWord = word;
            start = false;
        } else {
            result += part;
            const abbreviation = part.startsWith(".") && !gap
                && (previousWord.length === 1 || abbreviations.has(previousWord.toLowerCase()));
            start = Boolean(newline || (punctuation && !abbreviation));
            previousWord = "";
        }
    }
    return result + text.slice(offset);
}

interface Preferences {
    enabled?: boolean;
    quickDisable?: boolean;
    blockedWords?: string;
    fixApostrophes?: boolean;
    expandContractions?: boolean;
    fixCapitalization?: boolean;
    fixPunctuation?: boolean;
    fixPunctuationFrequency?: number;
}

export function registerPolishWording(host: Host, defaults: Preferences = {}) {
    const settings = host.settings.define({
        polishWordingEnabled: {
            type: "switch", title: "Activer la mise en forme de mes messages", default: defaults.enabled === true
        },
        polishWordingQuickDisable: {
            type: "switch", title: "Mettre la mise en forme en pause", default: defaults.quickDisable === true
        },
        polishWordingFixApostrophes: {
            type: "switch", title: "Rétablir les apostrophes des contractions anglaises", default: defaults.fixApostrophes !== false
        },
        polishWordingExpandContractions: {
            type: "switch", title: "Développer les contractions anglaises", default: defaults.expandContractions === true
        },
        polishWordingFixCapitalization: {
            type: "switch", title: "Commencer les phrases par une majuscule", default: defaults.fixCapitalization === true
        },
        polishWordingBlockedWords: {
            type: "text", title: "Mots à laisser en minuscules, séparés par des virgules",
            default: isPortablePolishBlockedWords(defaults.blockedWords) ? defaults.blockedWords : ""
        },
        polishWordingFixPunctuation: {
            type: "switch", title: "Ajouter un point à la fin des lignes de texte", default: defaults.fixPunctuation === true
        },
        polishWordingFixPunctuationFrequency: {
            type: "number", title: "Fréquence d’ajout de points (0 à 100 %)",
            default: isPolishPunctuationFrequency(defaults.fixPunctuationFrequency)
                ? defaults.fixPunctuationFrequency : polishPunctuationFrequencyBounds.max,
            writable: true, ...polishPunctuationFrequencyBounds
        }
    });

    let blockedSource: unknown;
    let blocked = new Set<string>();
    return {
        module: {
            title: "Mise en forme du texte",
            description: "Corrige les contractions anglaises et applique les majuscules et la ponctuation choisies à l’envoi."
        },
        transform(text: string) {
            if (settings.polishWordingEnabled !== true || settings.polishWordingQuickDisable === true
                || !text || text.length > maxMessageLength) return text;
            const blockedWords = settings.polishWordingBlockedWords;
            if (blockedWords !== blockedSource) {
                blockedSource = blockedWords;
                const values = typeof blockedWords === "string" ? blockedWords.slice(0, 2048).split(",") : [];
                blocked = new Set(values.map(value => fold(value.trim())).filter(Boolean));
            }

            const rawFrequency = settings.polishWordingFixPunctuationFrequency;
            const frequency = Number.isFinite(rawFrequency) ? Math.min(100, Math.max(0, rawFrequency)) : 100;
            const formatting: Formatting = {
                fixApostrophes: settings.polishWordingFixApostrophes === true,
                expand: settings.polishWordingExpandContractions === true,
                capitalise: settings.polishWordingFixCapitalization === true,
                punctuate: settings.polishWordingFixPunctuation === true && frequency > 0
                    && (frequency === 100 || Math.random() * 100 < frequency),
                blocked
            };
            if (!formatting.fixApostrophes && !formatting.expand && !formatting.capitalise && !formatting.punctuate) return text;

            let firstSpan = true;
            // Treat the end as a newline without adding punctuation beside protected code spans.
            const formatted = transformOutsideCode(text + "\n", plain => {
                const result = formatProse(plain, formatting, firstSpan);
                firstSpan = false;
                return result;
            }).slice(0, -1);
            const limit = text.length <= 2_000 ? 2_000 : maxMessageLength;
            return formatted.length <= limit ? formatted : text;
        }
    };
}
