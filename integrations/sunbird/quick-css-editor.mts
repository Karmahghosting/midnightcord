/* Native local QuickCSS editor for the Sunbird desktop integration. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { maxSunbirdCloudQuickCssBytes } from "./cloud-json-client.mjs";
import { prepareVencordQuickCssImport } from "./cloud-file-quickcss.mts";
import type { SunbirdQuickCssHost } from "./cloud-direct-css.mjs";
import { resolveSunbirdCommandAccount, sunbirdAccountLocation } from "./command-account.mts";

type Button = { label: string; danger?: boolean; onPress(): void; };
type Section = { type: "code"; title: string; text: string; monospace: true; }
    | { type: "text"; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type MainPage = { revoke(): void; };
type Line = { text: string; ending: string; };
type Document = { account: string; original: string; lines: Line[]; preferredEnding: string; };
type View = { page?: MainPage; };
type Host = {
    discord?: { foregroundUser?(): string | null; };
    themes?: Partial<SunbirdQuickCssHost>;
    settings?: { define(schema: { quickCssEditor: { type: "button"; title: string; onPress(): void; }; }): unknown; };
    ui: {
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        currentPlace?(): { currentUserId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): MainPage;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
};

const title = "Modifier le QuickCSS";
const pageSize = 6;
const maxLines = 8_192;
const maxLineLength = 2_048;
const invisiblePreview = /[\p{Bidi_Control}\p{Cc}\p{Surrogate}]/gu;
const editLine = /[\r\n\0\p{Surrogate}\u2028\u2029]/u;

function splitStylesheet(text: string) {
    if (text.length > maxSunbirdCloudQuickCssBytes || text.includes("\0")) return;
    const lines: Line[] = [];
    let start = 0;
    let preferredEnding = "\n";
    for (const match of text.matchAll(/\r\n|\n|\r/gu)) {
        if (lines.length === maxLines - 1) return;
        const index = match.index;
        if (start === 0) preferredEnding = match[0];
        lines.push({ text: text.slice(start, index), ending: match[0] });
        start = index + match[0].length;
    }
    lines.push({ text: text.slice(start), ending: "" });
    return { lines, preferredEnding };
}

function excerpt(line: string) {
    const display = line.slice(0, 180).replace(invisiblePreview, value => value === "\t" ? value : "�");
    return display + (line.length > 180 ? "…" : "");
}

export function registerQuickCssEditor(host: Host) {
    const { ui, themes } = host;
    const accountLocation = sunbirdAccountLocation(host);
    if (ui.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof ui.openRevocablePage !== "function" || typeof accountLocation.currentPlace !== "function" || typeof ui.showSheet !== "function"
        || typeof themes?.supported !== "function" || typeof themes.quickCss !== "function" || typeof themes.setQuickCss !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const ask = ui.showSheet.bind(ui);
    const readCss = themes.quickCss.bind(themes);
    const supported = themes.supported.bind(themes);
    let active = true;
    let selectedAccount: string | null | undefined;
    let draft: Document | undefined;
    let view: View | undefined;
    let awaiting: Document | undefined;

    function notice(text: string) { try { ui.toast?.(text); } catch { } }
    function account() {
        if (!active) return;
        const id = resolveSunbirdCommandAccount(accountLocation, {});
        if (id && (selectedAccount === undefined || selectedAccount === id)) return id;
    }

    function current(expected: Document) { return draft === expected && account() === expected.account; }

    function closeView() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function dismiss() {
        draft = undefined;
        awaiting = undefined;
        closeView();
    }

    function present(expected: Document, sections: (button: (label: string, press: () => void) => Button) => Section[]) {
        if (!current(expected) || awaiting === expected) return;
        closeView();
        const shown: View = view = {};
        const interactive = () => current(expected) && view === shown && awaiting !== expected;
        const button = (label: string, press: () => void): Button => ({
            label, onPress() { if (interactive()) press(); }
        });
        try {
            const page = open({
                title, sections: sections(button).map(section => section.type === "input"
                    ? { ...section, onSubmit(text) { if (interactive()) section.onSubmit(text); } } : section),
                onClose() { if (view === shown) dismiss(); }
            });
            if (interactive()) shown.page = page;
            else page.revoke();
        } catch { if (view === shown) dismiss(); }
    }

    function browse(expected: Document, selected = 0) {
        const { lines } = expected;
        const offset = Math.min(Math.floor(selected / pageSize) * pageSize, Math.floor((lines.length - 1) / pageSize) * pageSize);
        const visible = lines.slice(offset, offset + pageSize);
        present(expected, button => [
            {
                type: "code", title: "Lignes " + (offset + 1) + " à " + (offset + visible.length) + " sur " + lines.length,
                text: visible.map((line, index) => String(offset + index + 1) + "  " + excerpt(line.text)).join("\n"), monospace: true
            },
            { type: "buttons", buttons: visible.map((_line, index) =>
                button("Ligne " + (offset + index + 1), () => openLine(expected, offset + index))) },
            { type: "buttons", buttons: [
                ...(offset > 0 ? [button("Lignes précédentes", () => browse(expected, offset - pageSize))] : []),
                ...(offset + pageSize < lines.length ? [button("Lignes suivantes", () => browse(expected, offset + pageSize))] : []),
                button("Ajouter une ligne à la fin", () => input(expected, lines.length, true)),
                button("Appliquer le QuickCSS", () => { void save(expected); })
            ] }
        ]);
    }

    function openLine(expected: Document, index: number) {
        const line = expected.lines[index];
        present(expected, button => [
            { type: "code", title: "Ligne " + (index + 1), text: excerpt(line.text), monospace: true },
            ...(line.text.length > maxLineLength ? [{ type: "text" as const, text: "Cette ligne dépasse la taille du champ natif. Tu peux modifier la feuille depuis un fichier CSS." }] : []),
            { type: "buttons", buttons: [
                ...(line.text.length <= maxLineLength && !editLine.test(line.text) ? [button("Modifier cette ligne", () => input(expected, index, false))] : []),
                button("Insérer une ligne avant", () => input(expected, index, true)),
                button("Supprimer cette ligne du brouillon", () => {
                    if (expected.lines.length === 1) expected.lines[0] = { text: "", ending: "" };
                    else {
                        expected.lines.splice(index, 1);
                        if (index === expected.lines.length) expected.lines[index - 1].ending = "";
                    }
                    browse(expected, index);
                }),
                button("Retour au brouillon", () => browse(expected, index))
            ] }
        ]);
    }

    function input(expected: Document, index: number, inserting: boolean) {
        const { lines, preferredEnding } = expected;
        if (inserting && lines.length >= maxLines) return notice("L’éditeur accepte jusqu’à 8 192 lignes. Utilise l’import CSS pour une feuille plus longue.");
        present(expected, button => [{
            type: "input", label: inserting ? "Nouvelle ligne CSS" : "Ligne CSS " + (index + 1),
            initial: inserting ? "" : lines[index].text, maxLength: maxLineLength,
            onSubmit(text) {
                if (typeof text !== "string" || text.length > maxLineLength || editLine.test(text)) {
                    return notice("Saisis une seule ligne CSS de 2 048 caractères maximum.");
                }
                if (!inserting) lines[index].text = text;
                else if (index < lines.length) lines.splice(index, 0, { text, ending: preferredEnding });
                else {
                    lines[index - 1].ending = preferredEnding;
                    lines.push({ text, ending: "" });
                }
                browse(expected, index);
            }
        }, { type: "buttons", buttons: [button("Retour au brouillon", () => browse(expected, index))] }]);
    }

    async function save(expected: Document) {
        if (!current(expected) || awaiting) return;
        awaiting = expected;
        try {
            const css = expected.lines.map(line => line.text + line.ending).join("");
            if (!supported() || readCss() !== expected.original || !current(expected)) {
                return notice("Le QuickCSS a changé depuis l’ouverture de l’éditeur. Rouvre la feuille active.");
            }
            const plan = prepareVencordQuickCssImport(themes, css, () => current(expected), expected.account);
            if (plan.kind === "unchanged") {
                dismiss();
                return notice("La feuille QuickCSS est à jour.");
            }
            if (plan.kind !== "ready") return notice("Vérifie la feuille QuickCSS. La taille maximale est de 256 Kio en UTF-8.");
            const answer = await ask({ title, text: plan.preview, options: [css.trim() ? "Appliquer" : "Effacer le QuickCSS", "Annuler"] });
            if (answer !== 0 || !current(expected)) return;
            const applied = plan.apply();
            if (!current(expected)) return;
            if (applied !== "applied") return notice("Le QuickCSS a changé ou son enregistrement a échoué. Rouvre la feuille active.");
            dismiss();
            notice(css.trim() ? "QuickCSS appliqué." : "QuickCSS effacé.");
        } catch { if (current(expected)) notice("Impossible d’appliquer le QuickCSS."); }
        finally { if (awaiting === expected) awaiting = undefined; }
    }

    function start() {
        if (awaiting) return;
        const id = account();
        if (!id) return notice("Compte Discord actif indisponible.");
        try {
            if (!supported()) return notice("Le QuickCSS demande un SDK Sunbird compatible.");
            const original = readCss();
            const parsed = typeof original === "string" ? splitStylesheet(original) : undefined;
            if (!parsed) return notice("Cette feuille dépasse les limites de l’éditeur. Utilise l’import CSS.");
            if (account() !== id) return;
            dismiss();
            const opened = draft = { account: id, original, ...parsed };
            browse(opened);
        } catch { notice("Impossible d’ouvrir le QuickCSS."); }
    }

    host.settings?.define({ quickCssEditor: { type: "button", title, onPress: start } });
    host.onAccountSwitch(next => { selectedAccount = next; dismiss(); });
    host.onUnload(() => { active = false; dismiss(); });
    return { label: title, onPress: start };
}
