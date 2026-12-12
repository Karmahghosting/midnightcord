/* SPDX-License-Identifier: GPL-3.0-or-later */

import { maxBody, maxName, maxParameter, parseTemplate, renderTag, tagParameters, type Tag } from "./custom-command-tags.mts";

type Page = { revoke(): void; };
type Button = { label: string; onPress(): void; danger?: boolean; };
type Section =
    | { type: "text"; text: string; }
    | { type: "input"; label: string; initial?: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "buttons"; buttons: Button[]; };

export interface CustomCommandsNativeUi {
    supportsRevocablePageInput?: true;
    supportsRevocablePageOnClose?: true;
    openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): Page;
    copy?(text: string): void;
    chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
    toast?(message: string): void;
}

export type TagMutation = "create" | "edit" | "delete";
export type TagResult = { message: string; changed?: boolean; };
type Current = () => boolean;
type Guard = <Args extends unknown[]>(run: (...args: Args) => void) => (...args: Args) => void;

interface Services {
    active(): boolean;
    enabled(): boolean;
    foreground(): string | undefined;
    list(account: string): Tag[];
    change(account: string, action: TagMutation, options: Record<string, unknown>, expected?: Tag): TagResult;
    importFile?(account: string, current: Current, report: (text: string) => void): Promise<boolean>;
}

const label = "Gérer mes modèles";
const pageSize = 8;
const inputLength = 1_024;
const unsupportedInput = /[\p{Cc}\uD800-\uDFFF\u2028\u2029]/u;

function displayBody(body: string) {
    return body.replaceAll("\\n", "\n").replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function splitBody(text: string): [string, string] {
    const tail = text.charCodeAt(inputLength - 1);
    const split = tail >= 0xd800 && tail <= 0xdbff ? inputLength - 1 : inputLength;
    return [text.slice(0, split), text.slice(split)];
}

export function createNativeCustomCommands(ui: CustomCommandsNativeUi, services: Services) {
    if (ui.supportsRevocablePageInput !== true || typeof ui.openRevocablePage !== "function" || typeof ui.toast !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const copy = typeof ui.copy === "function" ? ui.copy.bind(ui) : undefined;
    let view: { page?: Page; } | undefined;
    const report = (text: string) => { try { ui.toast?.(text.replaceAll("`", "")); } catch { } };

    function invalidate() {
        const page = view?.page;
        view = undefined;
        try { page?.revoke(); } catch { }
    }

    function openManager() {
        if (!services.active()) return;
        if (!services.enabled()) return report("Active CustomCommands dans les réglages Midnightcord.");
        const foreground = services.foreground();
        if (!foreground) return report("Le compte Discord actif n’a pas pu être identifié.");
        const account: string = foreground;
        invalidate();
        const activeScope = () => services.enabled() && services.foreground() === account;

        function show(title: string, build: (guard: Guard, current: Current) => Section[]) {
            invalidate();
            if (!activeScope()) return;
            const ticket: NonNullable<typeof view> = {};
            view = ticket;
            const current = () => view === ticket && activeScope();
            function guard<Args extends unknown[]>(run: (...args: Args) => void) {
                return (...args: Args) => {
                    if (view !== ticket) return;
                    if (!current()) { invalidate(); return; }
                    try { run(...args); }
                    catch { if (current()) report("Impossible d’accéder aux modèles locaux de ce compte."); }
                };
            }
            try {
                const page = open({
                    title, sections: build(guard, current),
                    ...(ui.supportsRevocablePageOnClose === true && { onClose() { if (view === ticket) view = undefined; } })
                });
                if (current()) ticket.page = page;
                else page.revoke();
            } catch {
                if (current()) {
                    invalidate();
                    report("Impossible d’ouvrir les modèles CustomCommands.");
                }
            }
        }

        function list(offset = 0) {
            let tags: Tag[];
            try { tags = [...services.list(account)].sort((a, b) => a.name.localeCompare(b.name)); }
            catch { return report("Impossible d’accéder aux modèles locaux de ce compte."); }
            const start = Math.min(offset, Math.max(0, Math.ceil(tags.length / pageSize) - 1) * pageSize);
            show("Modèles CustomCommands", (guard, current) => {
                const sections: Section[] = [{ type: "text", text: tags.length ? `${tags.length} modèle(s) sur ce compte.` : "Aucun modèle sur ce compte." }];
                const actions: Button[] = [{ label: "Créer un modèle", onPress: guard(() => editor(start)) }];
                const importFile = services.importFile;
                if (importFile) actions.push({ label: "Importer un export Classic…", onPress: guard(() => {
                    if (!current()) return;
                    void importFile(account, current, report).then(changed => {
                        if (changed && current()) list(start);
                    }, () => {
                        if (current()) report("Impossible d’importer cet export JSON Classic.");
                    });
                }) });
                sections.push({ type: "buttons", buttons: actions });
                for (const tag of tags.slice(start, start + pageSize)) {
                    sections.push({ type: "buttons", buttons: [{ label: tag.name, onPress: guard(() => detail(tag.name, start)) }] });
                }
                const navigation: Button[] = [];
                if (start > 0) navigation.push({ label: "Précédente", onPress: guard(() => list(start - pageSize)) });
                if (start + pageSize < tags.length) navigation.push({ label: "Suivante", onPress: guard(() => list(start + pageSize)) });
                if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
                return sections;
            });
        }

        function detail(name: string, offset: number) {
            const selected = services.list(account).find(tag => tag.name === name);
            if (!selected) {
                report("Ce modèle est introuvable.");
                return list(offset);
            }
            show(selected.name, guard => [
                { type: "text", text: displayBody(selected.body) },
                { type: "buttons", buttons: [
                    ...(copy ? [{ label: "Utiliser le modèle", onPress: guard(() => useModel(offset, selected, copy)) }] : []),
                    { label: "Modifier le modèle", onPress: guard(() => editor(offset, selected)) },
                    { label: "Supprimer le modèle…", onPress: guard(() => confirmDelete(offset, selected)), danger: true },
                    { label: "Retour aux modèles", onPress: guard(() => list(offset)) }
                ] }
            ]);
        }

        function useModel(offset: number, tag: Tag, copyResult: (text: string) => void) {
            const placeholders = parseTemplate(tag.body);
            if (!placeholders) return;
            const parameters = [...tagParameters(placeholders)];
            const values = new Map<string, string>();

            const back = () => detail(tag.name, offset);
            function stillStored() {
                if (services.list(account).some(current => current.name === tag.name && current.body === tag.body)) return true;
                report("Ce modèle a changé. Rouvre-le avant de l’utiliser.");
                back();
                return false;
            }

            function step(position: number) {
                if (!stillStored()) return;
                const current = parameters[position];
                if (!current) return preview();
                const [name, required] = current;
                const title = "Paramètre " + (position + 1) + " sur " + parameters.length;
                show(title, guard => [
                    { type: "input", label: name, initial: values.get(name) ?? "", maxLength: maxParameter,
                        onSubmit: guard(value => {
                            if (typeof value !== "string" || value.length > maxParameter || unsupportedInput.test(value)) {
                                return report("Entre une valeur sur une seule ligne, de 256 caractères maximum.");
                            }
                            values.set(name, value);
                            step(position + 1);
                        })
                    },
                    { type: "buttons", buttons: [
                        ...(!required ? [{ label: "Utiliser la valeur par défaut", onPress: guard(() => {
                            values.delete(name);
                            step(position + 1);
                        }) }] : []),
                        { label: "Retour", onPress: guard(() => position > 0 ? step(position - 1) : back()) }
                    ] }
                ]);
            }

            const preview = () => {
                const result = renderTag(tag, placeholders, values);
                show("Aperçu de " + tag.name, guard => {
                    const buttons: Button[] = [];
                    if ("preview" in result) buttons.push({
                        label: "Copier le texte",
                        onPress: guard(() => {
                            if (!stillStored()) return;
                            try {
                                copyResult(result.preview);
                                report("Texte copié. Tu peux le coller dans le composeur.");
                            } catch { report("Impossible de copier le texte."); }
                        })
                    });
                    if (parameters.length) buttons.push({
                        label: "Retour aux paramètres", onPress: guard(() => step(parameters.length - 1))
                    });
                    buttons.push({ label: "Retour au modèle", onPress: guard(back) });
                    return [{ type: "text", text: "preview" in result ? result.preview : result.error.replaceAll("\x60", "") },
                        { type: "buttons", buttons }];
                });
            };

            step(0);
        }

        function confirmDelete(offset: number, tag: Tag) {
            show("Supprimer le modèle « " + tag.name + " » ?", guard => [
                { type: "buttons", buttons: [
                    { label: "Supprimer ce modèle", danger: true, onPress: guard(() => {
                        const result = services.change(account, "delete", { name: tag.name }, tag);
                        report(result.message);
                        list(offset);
                    }) },
                    { label: "Annuler", onPress: guard(() => detail(tag.name, offset)) }
                ] }
            ]);
        }

        function editor(offset: number, original?: Tag) {
            let name = original?.name ?? "";
            const parts = splitBody(original?.body ?? "");
            const returnToPrevious = () => original ? detail(original.name, offset) : list(offset);
            function render() {
                show(original ? "Modifier « " + original.name + " »" : "Créer un modèle", guard => {
                    const body = parts.join("");
                    const sections: Section[] = [
                        { type: "input", label: "Nom du modèle", initial: name, maxLength: maxName, onSubmit: guard(next => {
                            if (typeof next !== "string" || next.length > maxName || unsupportedInput.test(next)) return;
                            name = next;
                            render();
                        }) },
                        { type: "text", text: body
                            ? displayBody(body)
                            : "Utilise {{nom}} pour une variable et \\n pour un saut de ligne." }
                    ];
                    for (const index of [0, 1] as const) {
                        const part = parts[index];
                        const editable = !unsupportedInput.test(part);
                        sections.push({
                            type: "input", label: editable ? (index ? "Suite du texte (facultative)" : "Début du texte")
                                : (index ? "Remplacer la suite du texte" : "Remplacer le début du texte"),
                            ...(editable && { initial: part }), maxLength: inputLength, onSubmit: guard(next => {
                                if (typeof next !== "string" || next.length > inputLength || unsupportedInput.test(next)) return;
                                if (parts[1 - index].length + next.length > maxBody) return report("Le texte du modèle est limité à 1 600 caractères.");
                                parts[index] = next;
                                render();
                            })
                        });
                    }
                    sections.push({ type: "buttons", buttons: [
                        { label: "Enregistrer", onPress: guard(() => {
                            const options = original ? { name: original.name, rename: name, body } : { name, body };
                            const result = services.change(account, original ? "edit" : "create", options, original);
                            report(result.message);
                            if (result.changed) list(offset);
                        }) },
                        { label: "Annuler", onPress: guard(returnToPrevious) }
                    ] });
                    return sections;
                });
            }
            render();
        }

        list();
    }

    return { label, openManager, invalidate };
}
