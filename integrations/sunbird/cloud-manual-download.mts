/*
 * Review one encrypted Cloud backup before applying it to this device.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { CloudManifestEntry } from "../../src/api/SettingsSync/types.js";
import type { createSunbirdCloudCrypto } from "./cloud-crypto.mjs";
import type { SunbirdQuickCssHost } from "./cloud-direct-css.mjs";
import { type createSunbirdCloudJsonClient, SunbirdCloudJsonError } from "./cloud-json-client.mjs";
import { readSunbirdCloudJsonQuickCss, readSunbirdCloudSettingsSnapshot } from "./cloud-json-restore.mjs";
import type { SunbirdPreferences } from "./preferences.ts";
import { describeSunbirdVolumeRestore, type PrepareSunbirdVolumeRestore } from "./wasm-settings-backup.mts";

type Cloud = Pick<ReturnType<typeof createSunbirdCloudJsonClient>, "getManifest" | "getSettings" | "getQuickCss">;
type Crypto = Pick<ReturnType<typeof createSunbirdCloudCrypto>, "decrypt">;

export interface SunbirdManualSettingsDownload {
    preview: string;
    isUnchanged(): boolean;
    apply(): { applied: boolean; needsRestart: boolean; };
}

interface DownloadOptions {
    cloud: Cloud;
    crypto: Crypto;
    themes?: Partial<SunbirdQuickCssHost>;
    prepareSettingsDownload(preferences: SunbirdPreferences): SunbirdManualSettingsDownload | undefined;
    prepareVolumeRestore?: PrepareSunbirdVolumeRestore;
    isVolumeActive?(): boolean;
    setVolumeCleanup?(close: (() => void) | undefined): void;
    ui: {
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast(message: string): void;
    };
    active(): boolean;
}

const title = "Recevoir maintenant";
const changedRemote = "La sauvegarde Cloud a changé. Relance la réception pour examiner la nouvelle version.";
const maxCssPreview = 1_200;

function getQuickCssHost(themes: DownloadOptions["themes"]) {
    if (typeof themes?.quickCss !== "function" || typeof themes.setQuickCss !== "function"
        || typeof themes.supported !== "function") return;
    const supported = themes.supported.bind(themes);
    try { if (!supported()) return; } catch { return; }
    return { supported, read: themes.quickCss.bind(themes), write: themes.setQuickCss.bind(themes) };
}

function prepareQuickCssDownload(host: NonNullable<ReturnType<typeof getQuickCssHost>>, css: string): SunbirdManualSettingsDownload | undefined {
    const original = host.read();
    if (typeof original !== "string" || (original.trim() ? original : "") === css) return;
    let preview = "Cette version contient une feuille vide. L’appliquer effacera le QuickCSS local.";
    if (css) {
        const excerpt = css.slice(0, maxCssPreview).replace(/[\p{Bidi_Control}\p{Cc}\uD800-\uDFFF]/gu,
            character => "\n\r\t".includes(character) ? character : "�");
        preview = "Cette feuille remplacera ton QuickCSS local.\n\n"
            + (css.length > maxCssPreview ? "Début du QuickCSS Cloud" : "QuickCSS Cloud") + "\n\n" + excerpt;
    }
    return {
        preview,
        isUnchanged: () => host.supported() && host.read() === original,
        apply: () => ({ applied: host.write(css, original), needsRestart: false })
    };
}

function sameRevision(entry: CloudManifestEntry, current: CloudManifestEntry | undefined) {
    return current?.etag === entry.etag && current.version === entry.version && current.size === entry.size && current.updatedAt === entry.updatedAt;
}

export async function runManualCloudDownload({
    cloud, crypto, themes, prepareSettingsDownload, prepareVolumeRestore, isVolumeActive, setVolumeCleanup, ui, active
}: DownloadOptions) {
    if (!active()) return;
    let restoringVolume = false;
    const activeForSelection = () => active() && (!restoringVolume || isVolumeActive?.() !== false);
    try {
        const quickCss = getQuickCssHost(themes);
        const { entries } = await cloud.getManifest();
        if (!active()) return;
        const settingsEntry = entries.find(entry => entry.key === "settings");
        const choices = [
            { label: "Réglages", entry: settingsEntry },
            { label: "QuickCSS", entry: quickCss && entries.find(entry => entry.key === "quickCss") },
            { label: "Volume des notifications", entry: prepareVolumeRestore && settingsEntry, volume: true }
        ].flatMap(({ label, entry, volume }) => entry ? [{ label, entry, volume }] : []);
        if (!choices.length) {
            return ui.toast(entries.some(entry => entry.key === "quickCss")
                ? "Cette version de Sunbird ne peut pas appliquer le QuickCSS Cloud."
                : "Aucune sauvegarde Cloud disponible à recevoir.");
        }
        const choice = choices.length === 1 ? 0 : await ui.showSheet({
            title, text: "Choisis la sauvegarde à appliquer sur cet appareil.",
            options: [...choices.map(({ label }) => label), "Annuler"]
        });
        const selected = choices[choice];
        if (!active() || !selected) return;
        restoringVolume = selected.volume === true;
        if (!activeForSelection()) return;

        const session: Crypto = {
            decrypt(ciphertext) {
                if (!activeForSelection()) throw new SunbirdCloudJsonError("credential_changed");
                return crypto.decrypt(ciphertext);
            }
        };
        const { entry, label, volume } = selected;
        let plan: SunbirdManualSettingsDownload | undefined;
        let volumePlan: ReturnType<PrepareSunbirdVolumeRestore>;
        if (entry.key === "settings") {
            const { preferences } = await readSunbirdCloudSettingsSnapshot(cloud, session, entry);
            if (!activeForSelection()) return;
            if (volume) volumePlan = prepareVolumeRestore?.(preferences.NotificationVolume?.notificationVolume);
            else plan = prepareSettingsDownload(preferences);
        } else if (quickCss) {
            const css = await readSunbirdCloudJsonQuickCss(cloud, session, entry);
            if (!active()) return;
            plan = prepareQuickCssDownload(quickCss, css);
        }
        const previewed = volumePlan ?? plan;
        if (!previewed) {
            if (volume) return ui.toast("Aucun volume à restaurer. Vérifie le réglage de la sauvegarde et l’autorisation du module de volume dans Backpack.");
            return ui.toast(entry.key === "settings"
                ? "Aucun réglage compatible à modifier sur cet appareil."
                : "Le QuickCSS Cloud correspond déjà à la feuille locale.");
        }
        const version = "v" + entry.version;
        const date = entry.updatedAt.slice(0, 16).replace("T", " ") + " UTC";
        const confirmed = await ui.showSheet({
            title: label + " Cloud · " + version,
            text: "Sauvegarde du " + date + "\n\n" + previewed.preview,
            options: ["Appliquer sur cet appareil", "Annuler"]
        });
        if (confirmed !== 0 || !activeForSelection()) return;
        const latest = (await cloud.getManifest()).entries.find(item => item.key === entry.key);
        if (!activeForSelection()) return;
        if (!sameRevision(entry, latest)) return ui.toast(changedRemote);
        const unchanged = previewed.isUnchanged();
        if (!activeForSelection()) return;
        if (!unchanged) return ui.toast("Les valeurs locales ont changé pendant l’aperçu. Relance la réception.");
        if (volumePlan) {
            const write = volumePlan.begin();
            if (!write) {
                if (activeForSelection()) ui.toast("Sunbird ne peut pas ouvrir la confirmation du volume pour cette sauvegarde.");
                return;
            }
            try {
                if (!activeForSelection()) return;
                setVolumeCleanup?.(write.close);
                const outcome = await write.result;
                if (!activeForSelection()) return;
                const message = describeSunbirdVolumeRestore(outcome);
                if (message) ui.toast(message);
            } finally {
                write.close();
                setVolumeCleanup?.(undefined);
            }
            return;
        }
        if (!plan) return;
        const { applied, needsRestart } = plan.apply();
        if (!active()) return;
        if (!applied) return ui.toast("Impossible d’appliquer la sauvegarde. Relance la réception si les valeurs locales ont changé.");
        const result = entry.key === "settings" ? "Réglages reçus" : "QuickCSS reçu";
        ui.toast(result + " sur cet appareil · " + version + (needsRestart ? ". Redémarre Sunbird pour terminer." : "."));
    } catch (error) {
        if (!activeForSelection()) return;
        if (error instanceof SunbirdCloudJsonError) {
            if (error.code === "unauthorized") throw error;
            if (error.code === "version_conflict" || error.code === "not_found") return ui.toast(changedRemote);
        }
        ui.toast("Impossible de recevoir cette sauvegarde Cloud.");
    }
}
