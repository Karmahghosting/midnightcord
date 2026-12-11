/* SPDX-License-Identifier: GPL-3.0-or-later */

import { maxSunbirdGifShareItems } from "./gif-folder-import.mjs";

interface Folder {
    name: string;
    selected: readonly string[];
}
interface MoveOptions {
    source: Folder;
    destination: Folder;
    favorites: ReadonlyMap<string, string>;
    valid(): boolean;
    choose(sheet: { title: string; options: string[]; }): Promise<number>;
    showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
}

const pageSize = 24;

export async function chooseSunbirdGifFolderMove({ source, destination, favorites, valid, choose, showSheet }: MoveOptions) {
    const items = source.selected.flatMap(id => {
        const label = favorites.get(id);
        return label === undefined ? [] : [{ id, label }];
    });
    const selected = new Set<string>();
    const destinationIds = new Set(destination.selected);
    let offset = 0;
    while (valid()) {
        const visible = items.slice(offset, offset + pageSize);
        const choices = [
            ...(selected.size ? [{ label: "Vérifier le déplacement", action: "review" }] : []),
            { label: "Annuler", action: "cancel" },
            ...(visible.some(item => !selected.has(item.id)) ? [{ label: "Sélectionner toute la page", action: "select-page" }] : []),
            ...(visible.some(item => selected.has(item.id)) ? [{ label: "Désélectionner toute la page", action: "clear-page" }] : []),
            ...(offset ? [{ label: "Page précédente", action: "previous" }] : []),
            ...(offset + pageSize < items.length ? [{ label: "Page suivante", action: "next" }] : []),
            ...visible.map(item => ({ label: `${selected.has(item.id) ? "✓ " : ""}${item.label}`, action: item.id }))
        ];
        const index = await choose({
            title: `${source.name} · ${selected.size} GIF sélectionnés · Page ${offset / pageSize + 1}`,
            options: choices.map(choice => choice.label)
        });
        if (!valid() || !Number.isInteger(index)) return;
        const action = choices[index]?.action;
        if (!action || action === "cancel") return;
        if (action === "previous") offset -= pageSize;
        else if (action === "next") offset += pageSize;
        else if (action === "select-page") {
            for (const { id } of visible) selected.add(id);
        } else if (action === "clear-page") {
            for (const { id } of visible) selected.delete(id);
        } else if (action === "review") {
            const ordered = source.selected.filter(id => selected.has(id));
            const added = ordered.filter(id => !destinationIds.has(id));
            if (destinationIds.size + added.length > maxSunbirdGifShareItems) {
                await showSheet({
                    title: destination.name,
                    text: "Ce déplacement dépasserait la limite de 1 000 GIF du dossier de destination.",
                    options: ["Revenir à la sélection"]
                });
                continue;
            }
            const duplicates = ordered.length - added.length;
            const confirmed = await showSheet({
                title: "Déplacer les GIF sélectionnés",
                text: `${ordered.length} GIF seront déplacés de « ${source.name} » vers « ${destination.name} ».`
                    + (duplicates ? `\n${duplicates} GIF déjà dans la destination y restent en un seul exemplaire.` : "")
                    + "\nLes partages qui suivent ces dossiers répercuteront le déplacement.",
                options: ["Déplacer les GIF", "Annuler"]
            });
            if (confirmed === 0 && valid()) return { ordered, added };
            return;
        } else if (selected.has(action)) selected.delete(action);
        else selected.add(action);
    }
}
