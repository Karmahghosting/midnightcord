/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mjs";
import { type ReplacementRule, type TextReplaceRuleList, type TextRuleList, readReplacementRule, readTextReplaceRows, textReplaceFormats } from "./text-replace-rule-settings.mts";

type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "code"; title: string; text: string; monospace: boolean; }
    | { type: "input"; label: string; maxLength: number; initial?: string; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type Field = "find" | "replace" | "onlyIfIncludes";
type Lists = Record<TextRuleList, TextReplaceRuleList>;
type Scope = { account: string; enabled: boolean; };
type Selection = Scope & {
    kind: TextRuleList;
    offset: number;
    raw: string;
    revision: number;
    rows: unknown[];
    accepted: ReadonlySet<number>;
};

interface Host {
    settings: {
        define(schema: {
            textReplaceManageRules: { type: "button"; title: string; onPress(): void; };
            textReplaceTestRules?: { type: "button"; title: string; onPress(): void; };
        }): unknown;
    };
    ui?: {
        supportsRevocablePageInput?: true;
        currentPlace?(): { currentUserId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(handler: () => void): void;
}

const title = "Gérer les règles de remplacement";
const testTitle = "Tester les règles de remplacement";
const headings = { stringRules: "Règles littérales", regexRules: "Expressions régulières" };
const maxNativeLength = 1_024;
const pageSize = 4;
const nonNativeText = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

function visibleText(value: string) {
    const findings = inspectSecretText(value);
    if (!nonNativeText.test(value) && findings !== "tooLong" && !findings.length) return value;
}

function preview(value: string) {
    const visible = visibleText(value);
    if (visible === undefined) return "[valeur masquée]";
    const characters = Array.from(visible);
    return characters.length > 64 ? characters.slice(0, 64).join("") + "…" : visible;
}

function testOutput(value: string) {
    const findings = inspectSecretText(value);
    return findings === "tooLong" || findings.length || nonNativeText.test(value.replace(/[\n\t]/g, ""))
        ? "[valeur masquée]" : value;
}

function button(guard: () => boolean, label: string, press: () => void): Button {
    return { label, onPress() { if (guard()) press(); } };
}

export function registerTextReplaceEditor(host: Host, lists: Lists, enabled: () => boolean, testRules?: (value: string) => string) {
    const { ui } = host;
    if (ui?.supportsRevocablePageInput !== true || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const currentPlace = ui.currentPlace.bind(ui);
    let active = true;
    let revision = 0;
    let page: Page | undefined;

    function notice(message: string) { try { ui?.toast?.(message); } catch { } }

    function account() {
        if (!active) return;
        try {
            const id = currentPlace().currentUserId;
            if (isSnowflake(id)) return id;
        } catch { }
    }

    function sameScope(scope: Scope) {
        return account() === scope.account && enabled() === scope.enabled;
    }

    function unchanged(selection: Selection) {
        const rules = lists[selection.kind];
        return sameScope(selection) && rules.read() === selection.raw && rules.revision() === selection.revision;
    }

    function close() {
        revision++;
        const shown = page;
        page = undefined;
        try { shown?.revoke(); } catch { }
    }

    function present(current: () => boolean, heading: string, sections: (guard: () => boolean) => Section[]) {
        if (!current()) return;
        close();
        const openedAt = revision;
        const stillCurrent = () => revision === openedAt && current();
        try {
            const shown = open({ title: heading, sections: sections(() => Boolean(page && stillCurrent())) });
            if (stillCurrent()) page = shown;
            else shown.revoke();
        } catch { if (stillCurrent()) notice("Impossible d’ouvrir les règles de remplacement."); }
    }

    function menu(scope: Scope) {
        present(() => sameScope(scope), title, current => [{
            type: "buttons", buttons: [
                button(current, headings.stringRules, () => list(scope, "stringRules")),
                button(current, headings.regexRules, () => list(scope, "regexRules")),
                ...(testRules ? [button(current, testTitle, () => tester(scope))] : [])
            ]
        }]);
    }

    function tester(scope: Scope, initial = "") {
        if (!testRules) return;
        const evaluate = testRules;
        present(() => sameScope(scope), testTitle, current => [
            { type: "input", label: "Texte d’essai", maxLength: maxNativeLength, initial: visibleText(initial), onSubmit(value) {
                if (!current() || typeof value !== "string" || value.length > maxNativeLength || nonNativeText.test(value)) return;
                if (!value) return notice("Entre un texte d’essai.");
                try {
                    const output = evaluate(value);
                    if (current()) testResult(scope, value, output);
                } catch { if (current()) notice("Impossible d’appliquer les règles au texte d’essai."); }
            } },
            { type: "buttons", buttons: [button(current, "Types de règle", () => menu(scope))] }
        ]);
    }

    function testResult(scope: Scope, source: string, output: string) {
        present(() => sameScope(scope), testTitle, current => [
            { type: "code", title: "Texte d’essai", text: testOutput(source), monospace: true },
            ...(output ? [{ type: "code" as const, title: "Après remplacement", text: testOutput(output), monospace: true }]
                : [{ type: "text" as const, text: "Les règles ont supprimé tout le texte d’essai." }]),
            { type: "buttons", buttons: [
                button(current, "Modifier le texte d’essai", () => tester(scope, source)),
                button(current, "Types de règle", () => menu(scope))
            ] }
        ]);
    }

    function list(scope: Scope, kind: TextRuleList, offset = 0) {
        if (!sameScope(scope)) return;
        const rules = lists[kind];
        const raw = rules.read();
        const rows = readTextReplaceRows(raw, kind);
        if (!rows || !rules.writable()) {
            return notice(rows ? "Modifie ces règles dans leur champ JSON dans les réglages."
                : "Corrige le tableau JSON dans les réglages pour ouvrir cette liste.");
        }
        const lastOffset = Math.max(0, Math.ceil(rows.length / pageSize) - 1) * pageSize;
        const accepted = rules.accepted(rows);
        const selection: Selection = {
            ...scope, kind, raw, rows, accepted, revision: rules.revision(), offset: Math.min(offset, lastOffset)
        };
        present(() => unchanged(selection), headings[kind], current => {
            const sections: Section[] = [];
            if (!rows.length) sections.push({ type: "text", text: "Aucune règle de remplacement." });
            rows.slice(selection.offset, selection.offset + pageSize).forEach((row, position) => {
                const index = selection.offset + position;
                const draft = readReplacementRule(row, kind);
                const inactive = draft?.scope === "othersMessages" ? " · inactive à l’envoi" : " · règle ignorée";
                sections.push({ type: "text", text: draft ? preview(draft.find) + (accepted.has(index) ? "" : inactive) : "Règle invalide" });
                const actions = [button(current, `Supprimer la règle ${index + 1}`, () => confirmRemoval(selection, index))];
                if (draft) actions.unshift(button(current, `Modifier la règle ${index + 1}`, () => edit(selection, index, draft)));
                sections.push({ type: "buttons", buttons: actions });
            });
            const navigation: Button[] = [button(current, "Types de règle", () => menu(scope))];
            if (rows.length < textReplaceFormats[kind].maxRules) navigation.unshift(button(current, "Ajouter une règle", () => edit(selection, rows.length, {
                find: "", replace: "", onlyIfIncludes: "", scope: "myMessages"
            })));
            if (selection.offset > 0) navigation.push(button(current, "Page précédente", () => list(scope, kind, selection.offset - pageSize)));
            if (selection.offset < lastOffset) navigation.push(button(current, "Page suivante", () => list(scope, kind, selection.offset + pageSize)));
            sections.push({ type: "buttons", buttons: navigation });
            return sections;
        });
    }

    function edit(selection: Selection, index: number, draft: ReplacementRule) {
        const heading = index === selection.rows.length ? "Ajouter une règle" : "Modifier une règle";
        const pattern = selection.kind === "regexRules" ? "Expression régulière" : "Texte à rechercher";
        const update = (change: Partial<ReplacementRule>) => edit(selection, index, { ...draft, ...change });
        const input = (field: Field, label: string) => editField(selection, draft, field, label, update);
        present(() => unchanged(selection), heading, current => [
            { type: "text", text: pattern + "\n" + (draft.find ? preview(draft.find) : "À renseigner") },
            { type: "buttons", buttons: [button(current, "Modifier la recherche", () => input("find", pattern))] },
            { type: "text", text: "Remplacement\n" + (draft.replace ? preview(draft.replace) : "Supprime le texte trouvé") },
            { type: "buttons", buttons: [button(current, "Modifier le remplacement", () => input("replace", "Remplacement"))] },
            { type: "text", text: "Condition\n" + (draft.onlyIfIncludes ? preview(draft.onlyIfIncludes) : "Aucune condition") },
            { type: "buttons", buttons: [button(current, "Modifier la condition", () => input("onlyIfIncludes", "Seulement si le message contient"))] },
            ...(draft.scope === "othersMessages" ? [
                { type: "text" as const, text: "Cette règle Classic est réservée aux messages des autres et reste inactive à l’envoi." },
                { type: "buttons" as const, buttons: [button(current, "Appliquer à mes messages", () => update({ scope: "myMessages" }))] }
            ] : []),
            { type: "buttons", buttons: [
                button(current, "Enregistrer la règle", () => saveRule(selection, index, draft)),
                button(current, "Annuler", () => list(selection, selection.kind, selection.offset))
            ] }
        ]);
    }

    function editField(selection: Selection, draft: ReplacementRule, field: Field, label: string, update: (change: Partial<ReplacementRule>) => void) {
        const format = textReplaceFormats[selection.kind];
        const limit = Math.min(maxNativeLength, field === "replace" ? format.maxReplacementLength : format.maxFindLength);
        const original = draft[field];
        const initial = original.length <= limit ? visibleText(original) : undefined;
        present(() => unchanged(selection), label, current => {
            const sections: Section[] = [];
            if (original.length > limit || nonNativeText.test(original)) {
                sections.push({ type: "text", text: "Le champ JSON permet de modifier la valeur d’origine sur plusieurs lignes ou au-delà de cette limite." });
            }
            if (field === "find" && selection.kind === "regexRules") {
                sections.push({ type: "text", text: "Saisis une expression RE2, par exemple /rdv/gi pour ignorer la casse et remplacer toutes les occurrences." });
            }
            if (field === "replace") sections.push({ type: "text", text: "Saisis \\n pour insérer un saut de ligne." });
            sections.push({ type: "input", label, initial, maxLength: limit, onSubmit(value) {
                if (!current() || typeof value !== "string" || value.length > limit || nonNativeText.test(value)) return;
                update({ [field]: value });
            } });
            const controls = [button(current, "Retour à la règle", () => update({}))];
            if (field !== "find") controls.unshift(button(current, "Vider le champ", () => update({ [field]: "" })));
            sections.push({ type: "buttons", buttons: controls });
            return sections;
        });
    }

    function saveRule(selection: Selection, index: number, draft: ReplacementRule) {
        const listRules = lists[selection.kind];
        const before = readReplacementRule(selection.rows[index], selection.kind);
        if (before && before.find === draft.find && before.replace === draft.replace
            && before.onlyIfIncludes === draft.onlyIfIncludes && before.scope === draft.scope) {
            return list(selection, selection.kind, selection.offset);
        }
        if (!draft.find) return notice("Renseigne le texte ou l’expression à rechercher.");

        const rows = [...selection.rows];
        rows[index] = { ...(selection.rows[index] as Record<string, unknown> | undefined), ...draft };
        const nextActive = listRules.accepted(rows);
        const acceptance = draft.scope === "othersMessages"
            ? listRules.accepted([{ ...draft, scope: "myMessages" }]).has(0)
            : nextActive.has(index);
        if (!acceptance) return notice(selection.kind === "regexRules" ? "Expression incompatible avec RE2 ou limite de la liste dépassée."
            : "Cette règle littérale est invalide.");
        if ([...selection.accepted].some(previous => previous !== index && !nextActive.has(previous))) {
            return notice("Cette modification dépasserait la limite des expressions actives et désactiverait une autre règle.");
        }
        save(selection, rows);
    }

    function confirmRemoval(selection: Selection, index: number) {
        const draft = readReplacementRule(selection.rows[index], selection.kind);
        present(() => unchanged(selection), "Supprimer une règle de remplacement", current => [
            { type: "text", text: draft ? preview(draft.find) : "Règle invalide" },
            { type: "buttons", buttons: [
                button(current, "Confirmer la suppression", () => save(selection, selection.rows.filter((_, position) => position !== index))),
                button(current, "Annuler", () => list(selection, selection.kind, selection.offset))
            ] }
        ]);
    }

    function save(selection: Selection, rows: unknown[]) {
        if (!unchanged(selection)) return;
        const format = textReplaceFormats[selection.kind];
        const value = JSON.stringify(rows);
        if (value.length > format.maxRulesLength || rows.length > format.maxRules) return notice("Cette modification dépasserait la taille de la liste.");
        const rules = lists[selection.kind];
        try {
            rules.save(value);
            if (!sameScope(selection)) return;
            if (rules.read() !== value) return notice("Impossible d’enregistrer les règles de remplacement.");
            list(selection, selection.kind, selection.offset);
        } catch { if (sameScope(selection)) notice("Impossible d’enregistrer les règles de remplacement."); }
    }

    function openEditor() {
        const id = account();
        if (id) menu({ account: id, enabled: enabled() });
        else if (active) notice("Compte Discord actif indisponible.");
    }

    function openTester() {
        const id = account();
        if (id) tester({ account: id, enabled: enabled() });
        else if (active) notice("Compte Discord actif indisponible.");
    }

    lists.stringRules.onChange(close);
    lists.regexRules.onChange(close);
    host.onAccountSwitch(close);
    host.onUnload(() => { active = false; close(); });
    host.settings.define({
        textReplaceManageRules: { title, type: "button", onPress: openEditor },
        ...(testRules && { textReplaceTestRules: { title: testTitle, type: "button", onPress: openTester } })
    });
    return { buttons: [{ label: title, onPress: openEditor }, ...(testRules ? [{ label: testTitle, onPress: openTester }] : [])] };
}
