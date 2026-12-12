/* SPDX-License-Identifier: GPL-3.0-or-later */

import { maxListIds, maxPatternLength, maxRuleListLength, maxRules, readKeywordIdList, readKeywordRule, readKeywordRuleRows } from "./keyword-notify-rules.mts";
import { inspectSecretText } from "./secret-guard-detector.mjs";

type Settings = { readonly keywordNotifyRules: string; readonly keywordNotifyIgnoreBots: boolean; };
type Button = { label: string; onPress(): void; };
export type KeywordNotifyPageSection = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; maxLength: number; initial?: string; onSubmit(text: string): void; };
type Section = KeywordNotifyPageSection;
type Page = { revoke(): void; };
type OpenPage = (options: { title: string; sections: Section[]; }) => Page;
type Scope = { account: string; raw: string; ignoreBots: boolean; rows: unknown[]; offset: number; };
type Draft = {
    regex: string;
    ignoreCase: boolean;
    ignoreBots?: boolean;
    whitelist: string[];
    blacklist: string[];
    listPriority: "Whitelist" | "BlackList";
};

export const keywordRuleEditorTitle = "Gérer les règles de mots-clés";
const pageSize = 4;
const maxIdInput = maxListIds * 22;
const unsafePreview = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

function visiblePattern(value: string) {
    if (unsafePreview.test(value)) return;
    const secrets = inspectSecretText(value);
    if (secrets !== "tooLong" && !secrets.length) return value;
}

function asDraft(source: unknown, ignoreBots: boolean): Draft | undefined {
    const item = readKeywordRule(source, ignoreBots);
    if (!item) return;
    return {
        regex: item.regex, ignoreCase: item.ignoreCase, ignoreBots: item.ignoreBotsOverride,
        whitelist: [...item.whitelist], blacklist: [...item.blacklist],
        listPriority: item.preferWhitelist ? "Whitelist" : "BlackList"
    };
}

function button(guard: () => boolean, label: string, press: () => void): Button {
    return { label, onPress() { if (guard()) press(); } };
}

export function createKeywordNotifyRuleEditor(
    settings: Settings, open: OpenPage, foreground: () => string | undefined, status: (text: string) => void, rulesChanged: () => void
) {
    let view = 0;
    let page: Page | undefined;

    function close() {
        view++;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function sameScope(scope: Scope) {
        return foreground() === scope.account && settings.keywordNotifyRules === scope.raw
            && settings.keywordNotifyIgnoreBots === scope.ignoreBots;
    }

    function present(scope: Scope, title: string, sections: (current: () => boolean) => Section[]) {
        if (!sameScope(scope)) return;
        close();
        const openedAt = view;
        const stillCurrent = () => openedAt === view && sameScope(scope);
        const canAct = () => Boolean(page && stillCurrent());
        try {
            const opened = open({ title, sections: sections(canAct) });
            if (stillCurrent()) page = opened;
            else opened.revoke();
        } catch { if (stillCurrent()) status("Impossible d’ouvrir les règles de mots-clés."); }
    }

    function save(scope: Scope, next: unknown[]) {
        const set = Object.getOwnPropertyDescriptor(settings, "keywordNotifyRules")?.set;
        if (!set || !sameScope(scope)) return;
        const value = JSON.stringify(next);
        if (value.length > maxRuleListLength) return status("Cette modification ferait dépasser la taille de la liste de règles.");
        try {
            if (value !== scope.raw) set.call(settings, value);
            if (foreground() !== scope.account) return;
            if (settings.keywordNotifyRules !== value) return status("Impossible d’enregistrer les règles de mots-clés.");
            // Sunbird property assignments bypass the settings UI's onChange callback.
            if (value !== scope.raw) rulesChanged();
            list(scope.account, scope.offset);
        } catch { if (foreground() === scope.account) status("Impossible d’enregistrer les règles de mots-clés."); }
    }

    function edit(scope: Scope, index: number, draft: Draft) {
        const added = index === scope.rows.length;
        const heading = added ? "Ajouter une règle de mots-clés" : "Modifier une règle de mots-clés";
        const again = (change: Partial<Draft>) => edit(scope, index, { ...draft, ...change });
        const inherit = draft.ignoreBots === undefined;
        const keepBots = draft.ignoreBots === false;
        present(scope, heading, current => [
            { type: "text", text: "Expression régulière\n" + (draft.regex ? visiblePattern(draft.regex) ?? "[expression masquée]" : "À renseigner") },
            { type: "buttons", buttons: [
                button(current, "Saisir l’expression", () => pattern(scope, draft, again)),
                button(current, draft.ignoreCase ? "Respecter la casse" : "Ignorer la casse", () => again({ ignoreCase: !draft.ignoreCase }))
            ] },
            { type: "text", text: "Bots : " + (inherit ? "réglage par défaut" : keepBots ? "inclus" : "ignorés") },
            { type: "buttons", buttons: [
                button(current, inherit ? "Ignorer les bots" : keepBots ? "Réglage par défaut" : "Inclure les bots",
                    () => again({ ignoreBots: inherit ? true : keepBots ? undefined : false }))
            ] },
            { type: "text", text: `Identifiants autorisés : ${draft.whitelist.length}\nIdentifiants bloqués : ${draft.blacklist.length}\nPriorité : liste ${draft.listPriority === "Whitelist" ? "d’autorisation" : "de blocage"}` },
            { type: "buttons", buttons: [
                button(current, "Modifier les autorisations", () => editIds(scope, draft, "whitelist", again)),
                button(current, "Modifier les blocages", () => editIds(scope, draft, "blacklist", again)),
                button(current, "Inverser la priorité", () => again({ listPriority: draft.listPriority === "Whitelist" ? "BlackList" : "Whitelist" }))
            ] },
            { type: "buttons", buttons: [
                button(current, "Enregistrer la règle", () => {
                    if (!readKeywordRule(draft, scope.ignoreBots)) return status("Saisis une expression régulière valide.");
                    const next = [...scope.rows];
                    next[index] = { ...(scope.rows[index] as Record<string, unknown> | undefined), ...draft };
                    save(scope, next);
                }),
                button(current, "Annuler", () => list(scope.account, scope.offset))
            ] }
        ]);
    }

    function pattern(scope: Scope, draft: Draft, update: (value: Partial<Draft>) => void) {
        present(scope, "Expression régulière", current => [
            { type: "input", label: "Expression régulière", initial: visiblePattern(draft.regex), maxLength: maxPatternLength, onSubmit(regex) {
                if (!current()) return;
                if (!readKeywordRule({ ...draft, regex }, scope.ignoreBots)) return status("Cette expression régulière est invalide.");
                update({ regex });
            } },
            { type: "buttons", buttons: [button(current, "Retour à la règle", () => update({}))] }
        ]);
    }

    function editIds(scope: Scope, draft: Draft, field: "whitelist" | "blacklist", update: (value: Partial<Draft>) => void) {
        const label = field === "whitelist" ? "Liste d’autorisation" : "Liste de blocage";
        present(scope, label, current => [
            { type: "text", text: "Identifiants Discord de salons, de serveurs ou d’utilisateurs, séparés par des virgules." },
            { type: "input", label, initial: draft[field].join(", "), maxLength: maxIdInput, onSubmit(value) {
                if (!current()) return;
                const ids = typeof value === "string" && value.length <= maxIdInput
                    ? readKeywordIdList(value.trim() ? value.split(",") : []) : undefined;
                if (!ids) return status("Indique au maximum 32 identifiants Discord valides, séparés par des virgules.");
                update({ [field]: [...ids] });
            } },
            { type: "buttons", buttons: [
                button(current, "Vider la liste", () => update({ [field]: [] })),
                button(current, "Retour à la règle", () => update({}))
            ] }
        ]);
    }

    function confirmRemoval(scope: Scope, index: number, draft: Draft | undefined) {
        present(scope, "Supprimer une règle de mots-clés", current => [
            { type: "text", text: draft ? visiblePattern(draft.regex) ?? "[expression masquée]" : "Règle invalide" },
            { type: "buttons", buttons: [
                button(current, "Confirmer la suppression", () => save(scope, scope.rows.filter((_, position) => position !== index))),
                button(current, "Annuler", () => list(scope.account, scope.offset))
            ] }
        ]);
    }

    function list(account: string, offset = 0) {
        if (foreground() !== account) return;
        if (!Object.getOwnPropertyDescriptor(settings, "keywordNotifyRules")?.set) {
            return status("Cette version de Sunbird permet de modifier les règles dans le champ JSON des réglages.");
        }
        const { keywordNotifyRules: raw, keywordNotifyIgnoreBots: ignoreBots } = settings;
        const rows = readKeywordRuleRows(raw);
        if (!rows) return status("Corrige le tableau JSON dans les réglages de mots-clés pour ouvrir l’éditeur.");
        const lastOffset = Math.max(0, Math.ceil(rows.length / pageSize) - 1) * pageSize;
        const scope: Scope = { account, raw, ignoreBots, rows, offset: Math.min(offset, lastOffset) };
        present(scope, keywordRuleEditorTitle, current => {
            const sections: Section[] = [];
            if (!rows.length) sections.push({ type: "text", text: "Aucune règle de mots-clés." });
            rows.slice(scope.offset, scope.offset + pageSize).forEach((row, position) => {
                const index = scope.offset + position;
                const draft = asDraft(row, ignoreBots);
                sections.push({ type: "text", text: draft ? visiblePattern(draft.regex) ?? "[expression masquée]" : "Règle invalide" });
                const actions: Button[] = [];
                if (draft) actions.push(button(current, `Modifier la règle ${index + 1}`, () => edit(scope, index, draft)));
                actions.push(button(current, `Supprimer la règle ${index + 1}`, () => confirmRemoval(scope, index, draft)));
                sections.push({ type: "buttons", buttons: actions });
            });
            const navigation: Button[] = [];
            if (rows.length < maxRules) navigation.push(button(current, "Ajouter une règle", () => edit(scope, rows.length, {
                regex: "", ignoreCase: true, whitelist: [], blacklist: [], listPriority: "BlackList"
            })));
            if (scope.offset > 0) navigation.push(button(current, "Page précédente", () => list(account, scope.offset - pageSize)));
            if (scope.offset < lastOffset) navigation.push(button(current, "Page suivante", () => list(account, scope.offset + pageSize)));
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
            return sections;
        });
    }

    return { open: list, close };
}
