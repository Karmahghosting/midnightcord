/*
 * Midnightcord port of Abbreviation using the public pre-send callback.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { transformOutsideCode } from "./outgoing-text.mjs";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

type MatchMode = "word" | "exact";
type Entry = { abbrev: string; phrase: string; };
type Place = { currentUserId?: string | null; channelId?: string | null; };
type Scope = { account: string; channel: string | null; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type Option = { name: string; description: string; type: "text"; maxLength: number; required: true; };
type Context = Place & { subcommand?: string[]; options?: Record<string, unknown>; reply(text: string): void; };
type Settings = {
    readonly abbreviationEnabled: boolean;
    readonly abbreviationMatchMode: MatchMode;
    readonly abbreviationCaseSensitive: boolean;
    readonly abbreviationEntries: string;
};

interface Host {
    settings: {
        define(schema: {
            abbreviationEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            abbreviationMatchMode: { type: "select"; title: string; default: MatchMode; options: { value: MatchMode; label: string; }[]; };
            abbreviationCaseSensitive: { type: "switch"; title: string; default: boolean; onChange(): void; };
            abbreviationEntries: { type: "text"; title: string; description: string; default: string; multiline: true; onChange(): void; };
            abbreviationOpen?: { type: "button"; title: string; onPress(): void; };
        }): Settings;
    };
    commands?: { register(command: {
        name: string;
        description: string;
        subcommands: { name: string; description: string; options?: Option[]; }[];
        execute(args: string, context: Context): void;
    }): (() => void) | void; };
    ui?: {
        currentPlace?(): Place;
        supportsRevocablePageInput?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Abréviations";
const manageLabel = "Gérer les abréviations";
const shortcutError = "Indique un raccourci de 1 à 32 lettres, chiffres, tirets ou underscores.";
const duplicateError = "Ce raccourci est déjà enregistré.";
export const abbreviationDataStoreKey = "abreviation_entries";

const maximumEntries = 64;
const maximumEntriesLength = 16_384;
const maximumMessageLength = 4_000;
const standardMessageLength = 2_000;
const maximumSpellingLength = 32;
const maximumPhraseLength = 512;
const pageSize = 8;
const abbreviationPattern = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]{0,31}(?![\s\S])/u;
const phraseControls = /[\u0000-\u0008\u000b-\u001f\u007f]/u;

function parseRows(raw: unknown): unknown[] | undefined {
    if (typeof raw !== "string" || raw.length > maximumEntriesLength) return;
    try {
        const rows: unknown = JSON.parse(raw);
        if (Array.isArray(rows) && rows.length <= maximumEntries) return rows;
    } catch { }
}

function spelling(value: unknown) {
    if (typeof value !== "string") return;
    const text = value.trim().normalize("NFC");
    if (abbreviationPattern.test(text)) return text;
}

function entry(value: unknown): Entry | undefined {
    if (!value || typeof value !== "object") return;
    const row = value as Partial<Entry>;
    const abbrev = spelling(row.abbrev);
    const phrase = typeof row.phrase === "string" ? row.phrase.trim() : "";
    if (abbrev && phrase && phrase.length <= maximumPhraseLength && !phraseControls.test(phrase)) return { abbrev, phrase };
}

function keyFor(spelling: string, caseSensitive: boolean) {
    return caseSensitive ? spelling : spelling.toLowerCase();
}

function entryMap(rows: readonly unknown[], caseSensitive: boolean) {
    const entries = new Map<string, string>();
    for (const row of rows) {
        const item = entry(row);
        if (!item) continue;
        const key = keyFor(item.abbrev, caseSensitive);
        if (!entries.has(key)) entries.set(key, item.phrase);
    }
    return entries;
}

function containsSecret(value: string) {
    const findings = inspectSecretText(value);
    return findings === "tooLong" || findings.length > 0;
}

function boundedAbbreviationBackup(rows: unknown, caseSensitive: boolean) {
    if (!Array.isArray(rows) || rows.length > maximumEntries) return;
    const entries: Entry[] = [];
    const spellings = new Set<string>();
    for (const raw of rows) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)
            || Object.keys(raw).length !== 2 || !Object.hasOwn(raw, "abbrev") || !Object.hasOwn(raw, "phrase")) return;
        const item = entry(raw);
        if (!item || containsSecret(item.phrase) || containsSecret(item.abbrev)) return;
        const key = keyFor(item.abbrev, caseSensitive);
        if (spellings.has(key)) return;
        spellings.add(key);
        entries.push(item);
    }
    const serialized = JSON.stringify(entries);
    if (serialized.length <= maximumEntriesLength) return { entries, serialized };
}

export function readClassicAbbreviationBackup(data: unknown) {
    if (!data || typeof data !== "object" || Array.isArray(data) || !Object.hasOwn(data, "dataStore")) return;
    const { dataStore } = data as { dataStore: unknown; };
    if (!Array.isArray(dataStore) || dataStore.length > 10_000) return;
    const matching = dataStore.filter(row => Array.isArray(row) && row[0] === abbreviationDataStoreKey);
    if (!matching.length) return;
    const [row] = matching;
    return {
        dataOnly: Object.keys(data).length === 1,
        entriesFor(caseSensitive: boolean) {
            if (matching.length === 1 && row.length === 2) return boundedAbbreviationBackup(row[1], caseSensitive);
        }
    };
}

export function readNativeAbbreviationBackup(value: unknown, caseSensitive: boolean) {
    return boundedAbbreviationBackup(parseRows(value), caseSensitive);
}

function canOpenEditor(host: Host) {
    return typeof host.ui?.currentPlace === "function" && typeof host.ui.openRevocablePage === "function"
        && typeof host.onUnload === "function" && typeof host.onAccountSwitch === "function";
}

function abbreviationEditor(host: Host, settings: Settings) {
    const { ui, commands } = host;
    if (typeof ui?.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const nativeUi = ui;
    const currentPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    let active = true;
    let page: Page | undefined;
    let view = 0;

    function scope(context?: Place): Scope | undefined {
        if (!active || settings.abbreviationEnabled !== true) return;
        try {
            const here = currentPlace();
            const account = context ? resolveSunbirdCommandAccount(nativeUi, context) : here.currentUserId;
            const channel = isSnowflake(here.channelId) ? here.channelId : null;
            if (isSnowflake(account) && account === here.currentUserId && (!context || channel)) return { account, channel };
        } catch { }
    }

    function valid(selected: Scope) {
        const here = scope();
        return here?.account === selected.account && here.channel === selected.channel;
    }

    function close() {
        view++;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function notice(text: string) { try { nativeUi.toast?.(text); } catch { } }

    function setter() {
        return Object.getOwnPropertyDescriptor(settings, "abbreviationEntries")?.set;
    }

    function present(selected: Scope, heading: string, render: (guard: () => boolean) => Section[]) {
        close();
        const ticket = view;
        const raw = settings.abbreviationEntries;
        const caseSensitive = settings.abbreviationCaseSensitive;
        const current = () => view === ticket && valid(selected) && settings.abbreviationEntries === raw
            && settings.abbreviationCaseSensitive === caseSensitive;
        if (!current()) return;
        try {
            const shown = open({ title: heading, sections: render(current) });
            if (current()) page = shown;
            else shown.revoke();
        } catch { if (current()) notice("Impossible d’ouvrir les abréviations."); }
    }

    function guardedButton(current: () => boolean, label: string, action: () => void): Button {
        return { label, onPress() { if (current()) action(); } };
    }

    function safeLabel(abbrev: string) {
        return containsSecret(abbrev) ? "Raccourci masqué" : abbrev;
    }

    function newPhrase(selected: Scope, abbrev: string, position: number) {
        present(selected, "Ajouter une abréviation", current => [
            { type: "text", title: "Raccourci", text: abbrev },
            { type: "input", label: "Texte de remplacement", maxLength: maximumPhraseLength, onSubmit(phrase) {
                if (current() && update(selected, { raccourci: abbrev, phrase }, "ajouter", notice)) list(selected, position);
            } },
            { type: "buttons", buttons: [guardedButton(current, "Retour aux abréviations", () => list(selected, position))] }
        ]);
    }

    function confirmRemoval(selected: Scope, abbrev: string, position: number) {
        present(selected, "Supprimer une abréviation", current => [
            { type: "text", title: "Raccourci", text: safeLabel(abbrev) },
            { type: "buttons", buttons: [
                guardedButton(current, "Supprimer", () => {
                    if (update(selected, { raccourci: abbrev }, "supprimer", notice)) list(selected, position);
                }),
                guardedButton(current, "Annuler", () => list(selected, position))
            ] }
        ]);
    }

    function list(selected: Scope, offset = 0) {
        present(selected, title, current => {
            const rows = parseRows(settings.abbreviationEntries);
            const caseSensitive = settings.abbreviationCaseSensitive;
            const entries = [...entryMap(rows ?? [], caseSensitive)];
            const position = Math.min(offset, Math.max(0, Math.ceil(entries.length / pageSize) - 1) * pageSize);
            const sections: Section[] = [];
            const canEdit = Boolean(rows && setter() && nativeUi.supportsRevocablePageInput === true);
            if (canEdit && rows && rows.length < maximumEntries) sections.push({
                type: "input", label: "Ajouter une abréviation", maxLength: maximumSpellingLength,
                onSubmit(value) {
                    if (!current()) return;
                    const abbrev = newShortcut(value);
                    if (!abbrev) return notice(shortcutError);
                    const key = keyFor(abbrev, caseSensitive);
                    if (entries.some(([existing]) => existing === key)) return notice(duplicateError);
                    newPhrase(selected, abbrev, position);
                }
            });
            for (const [abbrev, phrase] of entries.slice(position, position + pageSize)) {
                const label = safeLabel(abbrev);
                sections.push({ type: "text", title: label, text: containsSecret(phrase) ? "[valeur sensible masquée]" : phrase });
                if (canEdit) sections.push({
                    type: "buttons", buttons: [guardedButton(current, `Supprimer « ${label} »`, () => confirmRemoval(selected, abbrev, position))]
                });
            }
            if (!entries.length) sections.push({
                type: "text", text: rows ? "Aucune abréviation enregistrée." : "La liste d’abréviations est invalide."
            });
            const navigation: Button[] = [];
            if (position > 0) navigation.push(guardedButton(current, "Page précédente", () => list(selected, position - pageSize)));
            if (position + pageSize < entries.length) navigation.push(guardedButton(current, "Page suivante", () => list(selected, position + pageSize)));
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
            return sections;
        });
    }

    function openFromSettings() {
        if (!active) return;
        if (settings.abbreviationEnabled !== true) return notice("Active les abréviations dans les réglages Midnightcord.");
        const selected = scope();
        if (selected) list(selected);
        else notice("Compte Discord actif indisponible.");
    }

    function newShortcut(value: unknown) {
        const abbrev = spelling(spelling(value)?.toLowerCase());
        if (abbrev && !containsSecret(abbrev)) return abbrev;
    }

    function update(selected: Scope, options: Record<string, unknown> | undefined, action: "ajouter" | "supprimer", report: (text: string) => void) {
        const reply = (text: string) => { if (valid(selected)) report(text); };
        const set = setter();
        if (!set) return reply("Cette version de Sunbird ne permet pas de modifier la liste depuis une commande.");
        const raw = settings.abbreviationEntries;
        const rows = parseRows(raw);
        if (!rows) return reply("Corrige d’abord la liste JSON dans les réglages des abréviations.");

        const abbrev = action === "ajouter" ? newShortcut(options?.raccourci) : spelling(options?.raccourci);
        if (!abbrev) return reply(shortcutError);
        const caseSensitive = settings.abbreviationCaseSensitive;
        const key = keyFor(abbrev, caseSensitive);
        const matches = (row: unknown) => {
            const item = entry(row);
            return item && keyFor(item.abbrev, caseSensitive) === key;
        };
        let next: unknown[];
        if (action === "ajouter") {
            const addition = entry({ abbrev, phrase: options?.phrase });
            if (!addition || containsSecret(addition.phrase)) return reply("Indique une phrase valide de 512 caractères maximum, sans identifiant secret.");
            if (rows.some(matches)) return reply(duplicateError);
            if (rows.length === maximumEntries) return reply("La liste contient déjà 64 entrées.");
            next = [...rows, addition];
        } else {
            next = rows.filter(row => !matches(row));
            if (next.length === rows.length) return reply("Ce raccourci n’est pas enregistré.");
        }

        const value = JSON.stringify(next);
        if (value.length > maximumEntriesLength) return reply("Cette phrase ferait dépasser la taille de la liste.");
        if (!valid(selected) || settings.abbreviationEntries !== raw || settings.abbreviationCaseSensitive !== caseSensitive) return;
        try {
            set.call(settings, value);
            if (settings.abbreviationEntries !== value) return reply("Impossible d’enregistrer la liste des abréviations.");
            close();
            reply(action === "ajouter" ? "Abréviation ajoutée." : "Abréviation supprimée.");
            return true;
        } catch { reply("Impossible d’enregistrer la liste des abréviations."); }
    }

    const option = (name: string, description: string, maxLength: number): Option => ({ name, description, type: "text", maxLength, required: true });
    const shortcut = option("raccourci", "Abréviation", maximumSpellingLength);
    const removeCommand = commands?.register?.({
        name: "midnightcord-abreviations", description: "Gérer ses abréviations locales",
        subcommands: [
            { name: "liste", description: "Afficher les abréviations" },
            { name: "ajouter", description: "Ajouter une abréviation", options: [shortcut, option("phrase", "Texte de remplacement", maximumPhraseLength)] },
            { name: "supprimer", description: "Supprimer une abréviation", options: [shortcut] }
        ],
        execute(_args, context) {
            const selected = scope(context);
            if (!selected) return;
            const action = context.subcommand?.[0];
            if (action === "liste") list(selected);
            else if (action === "ajouter" || action === "supprimer") update(selected, context.options, action, text => context.reply(text));
        }
    });
    host.onAccountSwitch(close);
    host.onUnload(() => { active = false; close(); removeCommand?.(); });
    return {
        close, openFromSettings,
        buttons: [{ label: nativeUi.supportsRevocablePageInput === true ? manageLabel : "Voir les abréviations", onPress: openFromSettings }]
    };
}

export function registerAbbreviation(host: Host, defaults: { enabled?: boolean; matchMode?: string; caseSensitive?: boolean; } = {}) {
    let editor: ReturnType<typeof abbreviationEditor>;
    const refresh = () => editor?.close();
    const settings = host.settings.define({
        abbreviationEnabled: { type: "switch", title: "Développer les abréviations à l’envoi", default: defaults.enabled === true, onChange: refresh },
        abbreviationMatchMode: {
            type: "select", title: "Appliquer les abréviations", default: defaults.matchMode === "exact" ? "exact" : "word",
            options: [{ value: "word", label: "Mot par mot" }, { value: "exact", label: "Au message entier" }]
        },
        abbreviationCaseSensitive: { type: "switch", title: "Distinguer les majuscules des minuscules", default: defaults.caseSensitive === true, onChange: refresh },
        abbreviationEntries: {
            type: "text", title: "Liste des abréviations", default: "[]", multiline: true,
            description: 'Un tableau JSON de 64 entrées au maximum, comme [{"abbrev":"rdv","phrase":"rendez-vous"}].', onChange: refresh
        },
        ...(canOpenEditor(host) && {
            abbreviationOpen: { type: "button", title: manageLabel, onPress: () => editor?.openFromSettings() }
        })
    });
    editor = abbreviationEditor(host, settings);

    let source: unknown;
    let previousCase = false;
    let entries = new Map<string, string>();

    return {
        module: { title, description: "Développe tes abréviations dans les messages envoyés.", ...(editor && { buttons: editor.buttons }) },
        transform(text: string) {
            if (settings.abbreviationEnabled !== true || !text || text.length > maximumMessageLength) return text;
            const caseSensitive = settings.abbreviationCaseSensitive === true;
            const raw = settings.abbreviationEntries;
            if (raw !== source || caseSensitive !== previousCase) {
                source = raw;
                previousCase = caseSensitive;
                entries = entryMap(parseRows(raw) ?? [], caseSensitive);
            }
            if (!entries.size) return text;
            const limit = text.length <= standardMessageLength ? standardMessageLength : maximumMessageLength;
            function lookup(word: string) {
                const normalized = word.normalize("NFC");
                return entries.get(keyFor(normalized, caseSensitive));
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
