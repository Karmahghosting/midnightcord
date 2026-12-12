/*
 * Midnightcord port of the local WordBomb dictionary and alphabet workflow.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { decodeSunbirdCloudText } from "./cloud-crypto.mts";
import { isSnowflake } from "./portable-settings.mjs";
import lexicon from "./word-bomb-lexicon.mjs";

type Mode = "Normal" | "Noob" | "Pro";
type Word = { text: string; letters: string; mask: number; };
type Move = { word: Word; previous: number; query: string; };
type Match = { word: Word; score: number; };
type Session = {
    account: string; letters: number; moves: Move[]; used: Set<string>; rejected: Set<string>; skipped: Set<string>;
    dictionary: Word[]; custom: boolean; query: string; matches: Word[]; searched: boolean;
};
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };

interface Host {
    settings: { define(schema: {
        wordBombEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        wordBombMode: { type: "select"; title: string; default: Mode; options: { label: string; value: Mode; }[]; onChange(): void; };
        wordBombOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly wordBombEnabled: boolean; readonly wordBombMode: Mode; }; };
    ui: {
        supportsRevocablePageOnClose?: boolean;
        supportsRevocablePageInput?: boolean;
        currentPlace?(): { currentUserId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "WordBomb";
const openLabel = "Ouvrir WordBomb";
const alphabet = "abcdefghijklmnopqrstuvwxyz";
const allLetters = 0x3ffffff;
const maxBytes = 6 * 1024 * 1024;
const maxInputWords = 360_000;
const maxImportedWords = 100_000;
const maxQuery = 15;
const maxMatches = 5;
const maxRounds = 1_024;
const maxRejected = 512;
const defaultModes: { label: string; value: Mode; }[] = [
    { label: "Normal", value: "Normal" }, { label: "Mots courts", value: "Noob" }, { label: "Mots longs", value: "Pro" }
];

function normal(text: string) {
    return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/œ/g, "oe").replace(/æ/g, "ae");
}

function word(value: unknown): Word | undefined {
    if (typeof value !== "string" || value.length < 3 || value.length > 32) return;
    const text = value.normalize("NFC");
    if (!/^[a-zœæéèêëàâäîïôöùûüçÿ]{3,15}(?![\s\S])/u.test(text)) return;
    const letters = normal(text);
    return { text, letters, mask: maskOf(letters) };
}

function maskOf(letters: string) {
    let mask = 0;
    for (let index = 0; index < letters.length; index++) mask |= 1 << (letters.charCodeAt(index) - 97);
    return mask;
}

function bitCount(bits: number) {
    let count = 0;
    while (bits) { bits &= bits - 1; count++; }
    return count;
}

async function makeDictionary(lines: unknown[], maxWords: number, current: () => boolean, pause: () => Promise<void>) {
    if (lines.length > maxInputWords) throw new Error();
    const dictionary: Word[] = [];
    const found = new Set<string>();
    // Sample oversized imports across the whole file, preserving source ordering among samples.
    const stride = Math.max(1, Math.ceil(lines.length / maxWords));
    for (let index = 0; index < lines.length; index += stride) {
        if ((index / stride) % 2048 === 0 && index > 0) {
            await pause();
            if (!current()) return;
        }
        const candidate = word(lines[index]);
        if (!candidate || found.has(candidate.letters)) continue;
        found.add(candidate.letters);
        dictionary.push(candidate);
    }
    return dictionary;
}

async function importWords(data: Uint8Array, current: () => boolean, pause: () => Promise<void>) {
    try {
        if (!data.byteLength || data.byteLength > maxBytes) throw new Error();
        const chunks = [];
        for (let offset = 0; offset < data.byteLength;) {
            if (offset > 0) { await pause(); if (!current()) return; }
            const upper = Math.min(offset + 65_536, data.byteLength);
            let end = upper;
            while (end < data.byteLength && (data[end] & 0xc0) === 0x80 && end > upper - 3) end--;
            if (end < data.byteLength && (data[end] & 0xc0) === 0x80) throw new Error();
            chunks.push(decodeSunbirdCloudText(data.subarray(offset, end)));
            offset = end;
        }
        const text = chunks.join("").trim();
        const raw: unknown = text.startsWith("[") ? JSON.parse(text) : text.split(/\r\n?|\n/u, maxInputWords + 1);
        if (!Array.isArray(raw) || raw.length > maxInputWords) throw new Error();
        if (!text.startsWith("[")) {
            for (let index = 0; index < raw.length; index++) {
                if (index > 0 && index % 8_192 === 0) { await pause(); if (!current()) return; }
                raw[index] = raw[index].trim().split(/\s+/u, 1)[0];
            }
        }
        return await makeDictionary(raw, maxImportedWords, current, pause);
    } finally { data.fill(0); }
}

async function rank(session: Session, mode: Mode, current: () => boolean, pause: () => Promise<void>) {
    const matches: Match[] = [];
    const query = normal(session.query);
    for (let index = 0; index < session.dictionary.length; index++) {
        if (index > 0 && index % 4096 === 0) { await pause(); if (!current()) return; }
        const candidate = session.dictionary[index];
        const length = candidate.text.length;
        if ((mode === "Noob" && length > 7) || (mode === "Pro" && length < 13) || !candidate.letters.includes(query)
            || session.used.has(candidate.letters) || session.rejected.has(candidate.letters) || session.skipped.has(candidate.letters)) continue;
        const score = 100 * bitCount(candidate.mask & session.letters) + (mode === "Pro" ? 5 * length : mode === "Noob" ? -10 * length : 0);
        const before = matches.findIndex(match => match.score < score);
        if (before >= 0) matches.splice(before, 0, { word: candidate, score });
        else if (matches.length < maxMatches) matches.push({ word: candidate, score });
        if (matches.length > maxMatches) matches.pop();
    }
    return matches.map(match => match.word);
}

export function registerWordBomb(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (ui.supportsRevocablePageOnClose !== true || ui.supportsRevocablePageInput !== true
        || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const pick = ui.chooseLocalFile?.bind(ui);
    const sleep = host.sleep.bind(host);
    const pause = () => sleep(1);
    let loaded = true;
    let trackedAccount: string | null | undefined;
    let session: Session | undefined;
    let panel: { page?: Page; } | undefined;
    let work: object | undefined;
    let builtIn: Word[] | undefined;
    const settings = host.settings.define({
        wordBombEnabled: { type: "switch", default: defaults.enabled === true, title: "Activer la recherche WordBomb", onChange: reset },
        wordBombMode: { type: "select", default: "Normal",
            title: "Longueur des mots WordBomb", options: defaultModes, onChange() { session?.skipped.clear(); dismiss(); } },
        wordBombOpen: { type: "button", title: openLabel, onPress: openSearch }
    });

    function foreground() {
        if (!loaded || settings.wordBombEnabled !== true) return;
        try {
            const account = place().currentUserId;
            if (isSnowflake(account) && (trackedAccount === undefined || trackedAccount === account)) return account;
        } catch { }
    }

    function revoke() {
        const previous = panel;
        panel = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function dismiss() { work = undefined; revoke(); }
    function reset() { session = undefined; dismiss(); }

    function note(text: string) { try { ui.toast?.(text); } catch { } }

    function active(game: Session) {
        if (session !== game) return false;
        if (foreground() === game.account) return true;
        reset();
        return false;
    }

    function show(game: Session) {
        if (!active(game)) return;
        revoke();
        const opening: NonNullable<typeof panel> = panel = {};
        const valid = () => panel === opening && active(game);
        try {
            const page = open({ title, sections: sections(game, valid), onClose() { if (panel === opening) dismiss(); } });
            if (valid()) opening.page = page;
            else page.revoke();
        } catch { if (valid()) { dismiss(); note("Impossible d’ouvrir WordBomb."); } }
    }

    function openSearch() {
        const account = foreground();
        if (!account || work) return;
        if (session?.account !== account) {
            session = { account, letters: allLetters, moves: [], used: new Set(), rejected: new Set(), skipped: new Set(),
                dictionary: [], custom: false, query: "", matches: [], searched: false };
        }
        const game = session;
        if (game.searched) void search(game, () => active(game));
        else show(game);
    }

    async function search(game: Session, valid: () => boolean) {
        if (!valid()) return;
        const ticket = work = {};
        const current = () => work === ticket && valid();
        try {
            if (!game.custom && !builtIn) {
                const prepared = await makeDictionary(lexicon.split("\n"), maxImportedWords, current, pause);
                if (!prepared || !current()) return;
                builtIn = prepared;
            }
            if (!game.custom) game.dictionary = builtIn ?? [];
            const matches = await rank(game, settings.wordBombMode, current, pause);
            if (!matches || !current()) return;
            game.matches = matches;
            game.searched = true;
            show(game);
        } catch { if (current()) note("Impossible de rechercher dans le dictionnaire."); }
        finally { if (work === ticket) work = undefined; }
    }

    async function chooseDictionary(game: Session, valid: () => boolean) {
        if (!pick || work || !valid()) return;
        const ticket = work = {};
        const current = () => work === ticket && valid();
        try {
            const data = await pick({ maxBytes });
            if (!(data instanceof Uint8Array)) return;
            if (!current()) { data.fill(0); return; }
            const dictionary = await importWords(data, current, pause);
            if (!current()) return;
            if (!dictionary?.length) throw new Error();
            game.dictionary = dictionary;
            game.custom = true;
            game.skipped.clear();
            game.matches = [];
            game.searched = false;
            show(game);
            note(`Dictionnaire local chargé · ${dictionary.length} mots.`);
        } catch { if (current()) note("Le dictionnaire doit contenir des mots en texte UTF-8 ou dans une liste JSON."); }
        finally { if (work === ticket) work = undefined; }
    }

    function use(game: Session, selected: Word, valid: () => boolean) {
        if (!valid() || work || !game.matches.includes(selected)) return;
        if (game.moves.length >= maxRounds) return note("Termine la partie ou réinitialise l’alphabet pour continuer.");
        try { copy(selected.text); } catch { return note("Impossible de copier le mot."); }
        game.moves.push({ word: selected, previous: game.letters, query: game.query });
        game.used.add(selected.letters);
        const missing = game.letters & ~selected.mask;
        game.letters = missing || allLetters;
        note(`${selected.text} copié.`);
        void search(game, valid);
    }

    function sections(game: Session, valid: () => boolean): Section[] {
        const missing = [...alphabet].filter((_letter, index) => (game.letters & (1 << index)) !== 0).join(" ").toUpperCase();
        const content: Section[] = [{ type: "text", title: "Lettres restantes", text: missing }];
        content.push({ type: "input", label: "Syllabe à rechercher", initial: game.query, maxLength: maxQuery, onSubmit(input) {
            if (!valid() || typeof input !== "string" || input.length > maxQuery) return;
            const query = input.trim().normalize("NFC").toLowerCase();
            if (!/^[a-zœæéèêëàâäîïôöùûüçÿ]{1,15}(?![\s\S])/u.test(query)) return;
            if (normal(game.query) !== normal(query)) game.skipped.clear();
            game.query = query;
            void search(game, valid);
        } });
        if (game.searched) content.push(game.matches.length ? { type: "buttons", buttons: game.matches.map(candidate => ({
            label: `Copier ${candidate.text}`, onPress() { use(game, candidate, valid); }
        })) } : { type: "text", text: "Aucun mot trouvé dans ce dictionnaire." });
        const controls: Button[] = [];
        if (game.moves.length) controls.push({ label: "Écarter le dernier mot", onPress() {
            if (!valid() || work) return;
            if (game.rejected.size >= maxRejected) return note("Réinitialise l’alphabet pour écarter d’autres mots.");
            const last = game.moves.pop();
            if (!last) return;
            game.used.delete(last.word.letters);
            game.rejected.add(last.word.letters);
            game.letters = last.previous;
            if (game.query !== last.query) game.skipped.clear();
            game.query = last.query;
            void search(game, valid);
        } });
        if (game.matches.length) controls.push({ label: "Autres suggestions", onPress() {
            if (!valid() || work) return;
            if (game.skipped.size + game.matches.length > maxRejected) return note("Cherche une autre syllabe pour renouveler les suggestions.");
            for (const candidate of game.matches) game.skipped.add(candidate.letters);
            void search(game, valid);
        } });
        if (game.moves.length || game.rejected.size || game.skipped.size) controls.push({ label: "Réinitialiser la partie", onPress() {
            if (!valid() || work) return;
            game.used.clear(); game.rejected.clear(); game.skipped.clear(); game.moves = []; game.letters = allLetters;
            if (game.query) void search(game, valid);
            else show(game);
        } });
        if (pick) controls.push({ label: "Importer un dictionnaire", onPress() { void chooseDictionary(game, valid); } });
        if (game.custom) controls.push({ label: "Reprendre le dictionnaire inclus", onPress() {
            if (!valid() || work) return;
            game.custom = false;
            game.dictionary = [];
            game.skipped.clear();
            if (game.query) void search(game, valid);
            else show(game);
        } });
        if (controls.length) content.push({ type: "buttons", buttons: controls });
        return content;
    }

    host.onAccountSwitch(account => { trackedAccount = account; reset(); });
    host.onUnload(() => { loaded = false; builtIn = undefined; reset(); });
    return { title, description: "Trouve des mots en français et suis les lettres restantes avec un dictionnaire local.",
        get buttons() { return foreground() ? [{ label: openLabel, onPress: openSearch }] : []; }
    };
}
