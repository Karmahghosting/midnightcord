/* SPDX-License-Identifier: GPL-3.0-or-later */

import type { GifPage, TeamDetail } from "../../src/midnightcordplugins/gifTeams/types.js";
import { classicGifCollectionPrefix, maxSunbirdGifFolderExportBytes, maxSunbirdGifShareItems, normalizeSunbirdGifRows } from "./gif-folder-import.mjs";
import { getReceivedGifMembers } from "./gif-teams-received.mjs";

export type SunbirdReceivedGifSave = (file: { filename: string; data: Uint8Array; }) => Promise<
    "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed"
>;

interface ReceivedGifExport {
    client: {
        getTeam(teamId: string): Promise<TeamDetail>;
        getSharedGifs(teamId: string, page: { offset: number; limit: number; memberId: string; }): Promise<GifPage>;
    };
    teamId: string;
    viewerId: string;
    memberId: string;
    isCurrent(): boolean;
    ui: {
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
    } & ({ copy(text: string): void; } | { copyFolder(json: string): void; } | { save: SunbirdReceivedGifSave; });
}

const pageSize = 100;
// This exact ASCII text format is accepted by readSunbirdGifSelection.
const maxImportBytes = 256 * 1024;
export class SunbirdReceivedGifExportError extends Error { }

const unavailable = "La collection reçue n’est plus disponible.";
const changed = "La collection a changé. Rouvre-la avant d’exporter ses liens.";

function isId(value: string, length: number) {
    return typeof value === "string" && value.length === length && !/[^A-Za-z0-9_-]/u.test(value);
}

function collection(team: TeamDetail, teamId: string, viewerId: string, memberId: string) {
    if (team.id !== teamId) return;
    const member = getReceivedGifMembers(team, viewerId).find(member => member.id === memberId);
    if (!member || member.gifCount > maxSunbirdGifShareItems) return;
    const stamp = Date.parse(member.updatedAt);
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString() !== member.updatedAt) return;
    return {
        count: member.gifCount,
        mode: member.mode,
        updatedAt: member.updatedAt,
        name: member.displayName.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029\uD800-\uDFFF]/gu, "").trim()
    };
}

export async function exportSunbirdReceivedGifLinks({
    client, teamId, viewerId, memberId, isCurrent, ui
}: ReceivedGifExport) {
    if (!isCurrent()) return;
    if (!isId(teamId, 22) || !isId(viewerId, 24) || !isId(memberId, 24) || memberId === viewerId) throw new SunbirdReceivedGifExportError(unavailable);
    const initialTeam = await client.getTeam(teamId);
    if (!isCurrent()) return;
    const initial = collection(initialTeam, teamId, viewerId, memberId);
    if (!initial) throw new SunbirdReceivedGifExportError(unavailable);

    const items: GifPage["items"] = [];
    for (let offset = 0; offset < initial.count; offset += pageSize) {
        const page = await client.getSharedGifs(teamId, { offset, limit: pageSize, memberId });
        if (!isCurrent()) return;
        const end = Math.min(initial.count, offset + pageSize);
        if (page.offset !== offset || page.total !== initial.count || page.items.length !== end - offset
            || page.nextOffset !== (end < initial.count ? end : null) || page.items.some(item => item.memberId !== memberId)) {
            throw new SunbirdReceivedGifExportError(changed);
        }
        items.push(...page.items);
    }

    const { gifs } = normalizeSunbirdGifRows(items);
    if (!gifs.length) throw new SunbirdReceivedGifExportError("Cette collection ne contient aucun lien partageable.");
    // Both formats are ASCII. Never include a member name, account ID or Teams metadata in the clipboard.
    const folder = "copyFolder" in ui;
    const content = folder
        ? JSON.stringify({ collections: [{ type: "Category", name: classicGifCollectionPrefix + "Teams GIF", gifs }] })
        : gifs.map(gif => gif.url).join("\n");
    if (folder && content.length > maxSunbirdGifFolderExportBytes) throw new SunbirdReceivedGifExportError("Ce dossier dépasse la limite d’import de 1 Mio.");
    if (!folder && content.length > maxImportBytes) throw new SunbirdReceivedGifExportError("Cette collection dépasse la limite de 256 Kio du format d’import.");
    const skipped = items.length - gifs.length;
    const saveToFile = "save" in ui;
    const ignored = skipped ? `\n${skipped} liens en double ou indisponibles seront ignorés.` : "";
    const choice = await ui.showSheet(folder ? {
        title: "Copier pour Mes dossiers GIF",
        text: `La collection complète${initial.name ? " de « " + initial.name + " »" : ""} sera copiée au format GifCollections (${gifs.length} GIF).`
            + ignored
            + "\n\nDans le sélecteur GIF, ouvre « Mes dossiers GIF » puis « Importer des dossiers GIF ». Colle le JSON et vérifie le résumé avant de confirmer."
            + "\nLes GIF sans aperçu compatible resteront des liens vers tes favoris. Le dossier reste local. Tes favoris Discord restent inchangés.",
        options: ["Copier le JSON", "Annuler"]
    } : {
        title: "Exporter les GIF reçus",
        text: `${gifs.length} liens publics${initial.name ? " de « " + initial.name + " »" : ""} seront ${saveToFile ? "enregistrés" : "copiés"} au format texte SaveFavoriteGIFs.`
            + ignored,
        options: [saveToFile ? "Choisir où enregistrer" : "Copier les liens", "Annuler"]
    });
    if (choice !== 0 || !isCurrent()) return;
    const latestTeam = await client.getTeam(teamId);
    if (!isCurrent()) return;
    const latest = collection(latestTeam, teamId, viewerId, memberId);
    if (!latest || latest.count !== initial.count || latest.mode !== initial.mode || latest.updatedAt !== initial.updatedAt
        || latest.name !== initial.name) throw new SunbirdReceivedGifExportError(changed);

    if (saveToFile) {
        const data = Uint8Array.from(content, character => character.charCodeAt(0));
        try {
            const result = await ui.save({ filename: "teams-gif.txt", data });
            if (!isCurrent() || result === "cancelled") return;
            if (result === "exists") throw new SunbirdReceivedGifExportError("Ce fichier existe déjà. Choisis un autre nom.");
            if (result !== "saved") throw new SunbirdReceivedGifExportError("Impossible d’enregistrer les liens de cette collection.");
        } finally { data.fill(0); }
    } else if (folder) ui.copyFolder(content);
    else ui.copy(content);
    return { count: gifs.length, skipped };
}
