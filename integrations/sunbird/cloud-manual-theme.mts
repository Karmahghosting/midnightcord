/*
 * Save installed Sunbird theme references in an existing Cloud backup.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { createSunbirdCloudCrypto, SunbirdCloudNonceSource } from "./cloud-crypto.mjs";
import type { VencordInstalledThemeHost } from "./cloud-file-themes.mjs";
import { type createSunbirdCloudJsonClient, SunbirdCloudJsonError } from "./cloud-json-client.mjs";
import { isSunbirdCloudThemeFile, reviewSunbirdCloudJsonThemeUpdate, type SunbirdCloudThemeUpdate, writeSunbirdCloudJsonThemeUpdate } from "./cloud-json-restore.mjs";

export type SunbirdCloudThemeHost = Partial<Pick<VencordInstalledThemeHost, "supported" | "list">>;

interface ManualThemeUpload {
    cloud: Pick<ReturnType<typeof createSunbirdCloudJsonClient>, "getManifest" | "getSettings" | "putSettings">;
    crypto: Pick<ReturnType<typeof createSunbirdCloudCrypto>, "encrypt" | "decrypt">;
    nonceSource: SunbirdCloudNonceSource;
    themes?: SunbirdCloudThemeHost;
    operation?: SunbirdCloudThemeUpdate["operation"];
    ui: {
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast(text: string): void;
    };
    active(): boolean;
    setDispatchGuard(check?: () => boolean): void;
}

export const cloudThemeUploadTitle = "Ajouter le thème actif à la sauvegarde Cloud";
export const cloudThemeMirrorTitle = "Sauvegarder ma sélection de thème";

function activeThemeFile(themes: SunbirdCloudThemeHost | undefined) {
    try {
        if (themes?.supported?.() !== true || typeof themes.list !== "function") return;
        const catalogue = themes.list();
        if (!Array.isArray(catalogue) || catalogue.some(theme => typeof theme?.active !== "boolean")) return;
        const selected = catalogue.filter(theme => theme.active);
        if (!selected.length) return null;
        if (selected.length !== 1) return;
        const { id } = selected[0];
        if (isSunbirdCloudThemeFile(id) && catalogue.filter(theme => theme?.id === id).length === 1) return id;
    } catch { }
}

export async function runManualCloudThemeUpload({ cloud, crypto, nonceSource, themes, operation = "append", ui, active, setDispatchGuard }: ManualThemeUpload) {
    if (!active()) return;
    const file = activeThemeFile(themes);
    if (!active()) return;
    const mirror = operation === "mirror";
    if (file === undefined || (file === null && !mirror)) {
        return ui.toast(mirror ? "La sélection locale des thèmes ne peut pas être vérifiée."
            : "Aucun fichier de thème CSS installé et actif ne peut être ajouté à la sauvegarde.");
    }
    const update: SunbirdCloudThemeUpdate = !mirror && file !== null ? { operation: "append", file } : { operation: "mirror", file };
    const sameTheme = () => active() && activeThemeFile(themes) === file && active();
    try {
        const { entries } = await cloud.getManifest();
        if (!active()) return;
        const entry = entries.find(candidate => candidate.key === "settings");
        if (!entry) return ui.toast("Crée une sauvegarde de réglages avant d’y enregistrer des thèmes.");
        const { selection, changed } = await reviewSunbirdCloudJsonThemeUpdate(cloud, crypto, entry, update, active);
        if (!sameTheme()) return;
        if (!changed) return ui.toast(mirror ? "Ta sauvegarde Cloud contient déjà cette sélection de thème." : "Ce thème figure déjà dans ta sauvegarde Cloud.");

        const choice = await ui.showSheet(mirror ? {
            title: cloudThemeMirrorTitle,
            text: [
                `Fichiers de thèmes activés dans la sauvegarde v${entry.version}`,
                ...(selection.length ? selection.map(theme => `• ${theme}`) : ["Aucun fichier de thème"]),
                "",
                "Après remplacement",
                file ?? "Aucun fichier de thème",
                "",
                "Ce choix remplace la liste des fichiers de thèmes activés dans le Cloud. Les fichiers installés, les thèmes en ligne et le QuickCSS sont conservés."
            ].join("\n"),
            options: ["Remplacer la sélection Cloud", "Annuler"]
        } : {
            title: cloudThemeUploadTitle,
            text: `Ajouter le fichier installé « ${file} » à la liste des thèmes de la version v${entry.version} ?\n\n`
                + "Cette action envoie uniquement son nom. Classic pourra l’activer si le fichier est installé sur l’appareil qui reçoit la sauvegarde.",
            options: ["Ajouter à la sauvegarde", "Annuler"]
        });
        if (choice !== 0 || !active()) return;
        if (!sameTheme()) return ui.toast("Le thème actif a changé. Rouvre l’envoi pour vérifier le thème à sauvegarder.");
        setDispatchGuard(sameTheme);
        await writeSunbirdCloudJsonThemeUpdate(cloud, crypto, entry, update, nonceSource, active);
        if (active()) ui.toast(mirror ? "La sélection de thème a été enregistrée dans le Cloud." : "Le thème a été ajouté à la sauvegarde Cloud.");
    } catch (error) {
        if (!active()) return;
        if (error instanceof SunbirdCloudJsonError) {
            if (error.code === "unauthorized") throw error;
            if (error.code === "version_conflict") return ui.toast("La sauvegarde a changé. Rouvre l’envoi pour vérifier sa version.");
            if (error.code === "capacity") return ui.toast("La sauvegarde a atteint sa limite.");
        }
        if (!sameTheme()) return ui.toast("Le thème actif a changé. Vérifie la sauvegarde avant de réessayer.");
        ui.toast("Impossible de confirmer la mise à jour des thèmes de la sauvegarde Cloud.");
    } finally {
        setDispatchGuard();
    }
}
