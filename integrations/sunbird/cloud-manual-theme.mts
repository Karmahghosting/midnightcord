/*
 * Add an installed Sunbird theme reference to an existing Cloud backup.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { createSunbirdCloudCrypto, SunbirdCloudNonceSource } from "./cloud-crypto.mjs";
import type { VencordInstalledThemeHost } from "./cloud-file-themes.mjs";
import { type createSunbirdCloudJsonClient, SunbirdCloudJsonError } from "./cloud-json-client.mjs";
import { checkSunbirdCloudJsonThemeAddition, isSunbirdCloudThemeFile, writeSunbirdCloudJsonThemeAddition } from "./cloud-json-restore.mjs";

export type SunbirdCloudThemeHost = Partial<Pick<VencordInstalledThemeHost, "supported" | "list">>;

interface ManualThemeUpload {
    cloud: Pick<ReturnType<typeof createSunbirdCloudJsonClient>, "getManifest" | "getSettings" | "putSettings">;
    crypto: Pick<ReturnType<typeof createSunbirdCloudCrypto>, "encrypt" | "decrypt">;
    nonceSource: SunbirdCloudNonceSource;
    themes?: SunbirdCloudThemeHost;
    ui: {
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast(text: string): void;
    };
    active(): boolean;
    setDispatchGuard(check?: () => boolean): void;
}

export const cloudThemeUploadTitle = "Ajouter le thème actif à la sauvegarde Cloud";

function activeThemeFile(themes: SunbirdCloudThemeHost | undefined) {
    try {
        if (themes?.supported?.() !== true || typeof themes.list !== "function") return;
        const catalogue = themes.list();
        const selected = catalogue.filter(theme => theme?.active === true);
        if (selected.length !== 1) return;
        const { id } = selected[0];
        if (isSunbirdCloudThemeFile(id) && catalogue.filter(theme => theme?.id === id).length === 1) return id;
    } catch { }
}

export async function runManualCloudThemeUpload({ cloud, crypto, nonceSource, themes, ui, active, setDispatchGuard }: ManualThemeUpload) {
    if (!active()) return;
    const file = activeThemeFile(themes);
    if (!active()) return;
    if (!file) return ui.toast("Aucun fichier de thème CSS installé et actif ne peut être ajouté à la sauvegarde.");
    const sameTheme = () => active() && activeThemeFile(themes) === file && active();
    try {
        const { entries } = await cloud.getManifest();
        if (!active()) return;
        const entry = entries.find(candidate => candidate.key === "settings");
        if (!entry) return ui.toast("Crée une sauvegarde de réglages avant d’y ajouter un thème.");
        const alreadyPresent = await checkSunbirdCloudJsonThemeAddition(cloud, crypto, entry, file, active);
        if (!sameTheme()) return;
        if (alreadyPresent) return ui.toast("Ce thème figure déjà dans ta sauvegarde Cloud.");

        const choice = await ui.showSheet({
            title: cloudThemeUploadTitle,
            text: `Ajouter le fichier installé « ${file} » à la liste des thèmes de la version v${entry.version} ?\n\n`
                + "Cette action envoie uniquement son nom. Classic pourra l’activer si le fichier est installé sur l’appareil qui reçoit la sauvegarde.",
            options: ["Ajouter à la sauvegarde", "Annuler"]
        });
        if (choice !== 0 || !active()) return;
        if (!sameTheme()) return ui.toast("Le thème actif a changé. Rouvre l’envoi pour vérifier le thème à sauvegarder.");
        setDispatchGuard(sameTheme);
        await writeSunbirdCloudJsonThemeAddition(cloud, crypto, entry, file, nonceSource, active);
        if (active()) ui.toast("Le thème a été ajouté à la sauvegarde Cloud.");
    } catch (error) {
        if (!active()) return;
        if (error instanceof SunbirdCloudJsonError) {
            if (error.code === "unauthorized") throw error;
            if (error.code === "version_conflict") return ui.toast("La sauvegarde a changé. Rouvre l’envoi pour vérifier sa version.");
            if (error.code === "capacity") return ui.toast("La sauvegarde a atteint sa limite.");
        }
        if (!sameTheme()) return ui.toast("Le thème actif a changé. Vérifie la sauvegarde avant de réessayer.");
        ui.toast("Impossible de confirmer l’ajout du thème à la sauvegarde Cloud.");
    } finally {
        setDispatchGuard();
    }
}
