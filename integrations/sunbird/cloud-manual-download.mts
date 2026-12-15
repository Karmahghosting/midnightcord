/*
 * Review one encrypted Cloud backup before applying it to this device.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { CloudManifestEntry } from "../../src/api/SettingsSync/types.js";
import type { createSunbirdCloudCrypto } from "./cloud-crypto.mjs";
import type { SunbirdQuickCssHost } from "./cloud-direct-css.mjs";
import { prepareVencordThemeImport, type InstallLocalCss, type VencordInstalledThemeHost } from "./cloud-file-themes.mjs";
import { type createSunbirdCloudJsonClient, SunbirdCloudJsonError } from "./cloud-json-client.mjs";
import { readSunbirdCloudJsonQuickCss, readSunbirdCloudSettingsSnapshot } from "./cloud-json-restore.mjs";
import type { SunbirdPreferences } from "./preferences.ts";
import { fetchEquicordThemeCss, type ThemeCatalogueHost } from "./theme-library-catalogue.mts";
import { type PrepareSunbirdWasmRestore, runWasmRestore, type SunbirdWasmRestore } from "./wasm-settings-backup.mts";
import { clockMinutes, isSharedSettingValue, wasmSettingsProviders } from "./wasm-settings-providers.mjs";

type Cloud = Pick<ReturnType<typeof createSunbirdCloudJsonClient>, "getManifest" | "getSettings" | "getQuickCss">;
type Crypto = Pick<ReturnType<typeof createSunbirdCloudCrypto>, "decrypt">;

export interface SunbirdDownloadedSetting { key: string; value: boolean | number | string; }

export interface SunbirdManualSettingsDownload {
    preview: string;
    isUnchanged(): boolean;
    apply(): { applied: boolean; needsRestart: boolean; settings?: readonly SunbirdDownloadedSetting[]; };
}

type DownloadReceipt = { item: "settings"; revision: string; settings: readonly SunbirdDownloadedSetting[]; }
    | { item: "quickCss"; revision: string; css: string; };

interface DownloadOptions {
    cloud: Cloud;
    crypto: Crypto;
    themes?: Partial<SunbirdQuickCssHost>;
    installedThemes?: Partial<VencordInstalledThemeHost>;
    onlineThemes?: {
        fetchBytes: NonNullable<ThemeCatalogueHost["fetchBytes"]>;
        install: InstallLocalCss;
        foreground(): boolean;
    };
    onlyWasm?: boolean;
    onlyQuickCss?: true;
    accountId?: string;
    prepareSettingsDownload?(preferences: SunbirdPreferences): SunbirdManualSettingsDownload | undefined;
    prepareWasmRestore?: PrepareSunbirdWasmRestore;
    isWasmActive?(): boolean;
    setWasmCleanup?(close: (() => void) | undefined): void;
    ui: {
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast(message: string): void;
    };
    active(): boolean;
}

const title = "Recevoir maintenant";
const changedRemote = "La sauvegarde Cloud a changé. Relance la réception pour examiner la nouvelle version.";
const onlineThemesLabel = "Thèmes Equicord";
const onlineThemePageSize = 6;

async function restoreOnlineTheme(
    accountId: string, ids: string[], host: NonNullable<DownloadOptions["onlineThemes"]>, ui: DownloadOptions["ui"],
    active: () => boolean, verifyLatest: () => Promise<boolean>, version: string
) {
    const pageTitle = onlineThemesLabel + " Cloud · " + version;
    const current = () => active() && host.foreground();
    if (!current()) return;
    if (!ids.length) return ui.toast("Cette sauvegarde ne contient aucun thème du catalogue Equicord.");
    let offset = 0;
    while (current()) {
        const page = ids.slice(offset, offset + onlineThemePageSize);
        const options = page.map(id => "Installer le thème n°" + id);
        const previous = offset > 0 ? options.push("Page précédente") - 1 : -1;
        const next = offset + page.length < ids.length ? options.push("Page suivante") - 1 : -1;
        const choice = await ui.showSheet({
            title: pageTitle,
            text: "Choisis une référence de la sauvegarde à télécharger depuis themes.equicord.org. Le thème sera disponible dans la bibliothèque pour être activé.",
            options: [...options, "Annuler"]
        });
        if (!current()) return;
        const id = page[choice];
        if (id) {
            if (!await verifyLatest() || !current()) return;
            const css = await fetchEquicordThemeCss(host.fetchBytes, id, current);
            if (!current()) return;
            if (!css) return ui.toast("Impossible de lire ce thème Equicord.");
            if (!await verifyLatest() || !current()) return;
            const result = await host.install(accountId, "equicord-" + id + ".theme.css", css);
            if (!current() || result === "cancelled") return;
            ui.toast({
                installed: "Thème Equicord installé. Tu peux l’activer depuis la bibliothèque.",
                exists: "Un thème est déjà installé sous ce nom.",
                invalid: "Ce fichier CSS n’est pas compatible avec Sunbird.",
                failed: "Impossible d’installer le thème Equicord."
            }[result]);
            return;
        }
        if (choice >= 0 && choice === previous) offset -= onlineThemePageSize;
        else if (choice >= 0 && choice === next) offset += onlineThemePageSize;
        else return;
    }
}
const maxCssPreview = 1_200;

function getQuickCssHost(themes: DownloadOptions["themes"]) {
    if (typeof themes?.quickCss !== "function" || typeof themes.setQuickCss !== "function"
        || typeof themes.supported !== "function") return;
    const supported = themes.supported.bind(themes);
    try { if (!supported()) return; } catch { return; }
    return { supported, read: themes.quickCss.bind(themes), write: themes.setQuickCss.bind(themes) };
}

function prepareQuickCssDownload(
    host: NonNullable<ReturnType<typeof getQuickCssHost>>,
    css: string,
    accountId: string | undefined,
    active: () => boolean
): SunbirdManualSettingsDownload | undefined {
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
        apply: () => ({ applied: active() && host.write(css, original, accountId) && active() && host.read() === css, needsRestart: false })
    };
}

function sameRevision(entry: CloudManifestEntry, current: CloudManifestEntry | undefined) {
    return current?.etag === entry.etag && current.version === entry.version && current.size === entry.size && current.updatedAt === entry.updatedAt;
}

function writableWasmPreferences(preferences: SunbirdPreferences) {
    const selected: SunbirdPreferences = {};
    for (const { plugin, fields } of wasmSettingsProviders) {
        if (!Object.hasOwn(preferences, plugin)) continue;
        const source = preferences[plugin];
        for (const field of fields) {
            const value = source[field.option];
            const comparable = field.kind.type === "local-time" ? clockMinutes(value) : value;
            if (field.writable && value !== undefined && isSharedSettingValue(field, comparable)) {
                (selected[plugin] ??= {})[field.option] = value;
            }
        }
    }
    return selected;
}

export async function runManualCloudDownload({
    cloud, crypto, themes, installedThemes, onlineThemes, prepareSettingsDownload, prepareWasmRestore, onlyWasm = false, onlyQuickCss, accountId,
    isWasmActive, setWasmCleanup, ui, active
}: DownloadOptions): Promise<DownloadReceipt | void> {
    let restoringWasm = onlyWasm;
    const activeForSelection = () => active() && (!restoringWasm || isWasmActive?.() !== false);
    if (onlyWasm && (!prepareWasmRestore || !isWasmActive)) return;
    if (!activeForSelection()) return;
    try {
        const quickCss = onlyWasm ? undefined : getQuickCssHost(themes);
        const { entries } = await cloud.getManifest();
        if (!activeForSelection()) return;
        const settingsEntry = onlyQuickCss ? undefined : entries.find(entry => entry.key === "settings");
        const themeEntry = typeof installedThemes?.list === "function" && typeof installedThemes.apply === "function"
            && typeof installedThemes.supported === "function" ? settingsEntry : undefined;
        const wasmChoice = { label: "Réglages Rust", entry: prepareWasmRestore && settingsEntry, kind: "wasm" as const };
        const choices = (onlyWasm ? [wasmChoice] : [
            { label: "Réglages", entry: settingsEntry, kind: "settings" as const },
            { label: "QuickCSS", entry: quickCss && entries.find(entry => entry.key === "quickCss"), kind: "css" as const },
            wasmChoice,
            { label: "Thèmes installés", entry: themeEntry, kind: "themes" as const },
            { label: onlineThemesLabel, entry: accountId && onlineThemes?.foreground() ? settingsEntry : undefined, kind: "onlineThemes" as const }
        ]).flatMap(({ label, entry, kind }) => entry ? [{ label, entry, kind }] : []);
        if (!choices.length) {
            if (onlyWasm) return ui.toast("Aucune sauvegarde de réglages Cloud disponible pour les modules Rust.");
            if (onlyQuickCss && !quickCss) return ui.toast("Cette version de Sunbird ne peut pas appliquer le QuickCSS Cloud.");
            if (onlyQuickCss) return ui.toast("Aucune sauvegarde QuickCSS disponible à recevoir.");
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
        restoringWasm = selected.kind === "wasm";
        if (!activeForSelection()) return;

        const session: Crypto = {
            decrypt(ciphertext) {
                if (!activeForSelection()) throw new SunbirdCloudJsonError("credential_changed");
                return crypto.decrypt(ciphertext);
            }
        };
        const { entry, label, kind } = selected;
        const wasm = kind === "wasm";
        const version = "v" + entry.version;
        const date = entry.updatedAt.slice(0, 16).replace("T", " ") + " UTC";
        const verifyLatest = async () => {
            const latest = (await cloud.getManifest()).entries.find(item => item.key === entry.key);
            if (!activeForSelection()) return false;
            if (sameRevision(entry, latest)) return true;
            ui.toast(changedRemote);
            return false;
        };
        let plan: SunbirdManualSettingsDownload | undefined;
        let wasmPlans: SunbirdWasmRestore[] = [];
        let css: string | undefined;
        if (entry.key === "settings") {
            const { preferences, enabledThemes, baseThemeDisabled, equicordThemes } = await readSunbirdCloudSettingsSnapshot(cloud, session, entry, accountId);
            if (!activeForSelection()) return;
            if (kind === "onlineThemes" && accountId && onlineThemes) {
                return await restoreOnlineTheme(accountId, equicordThemes ?? [], onlineThemes, ui, activeForSelection, verifyLatest, version);
            }
            if (kind === "themes") {
                const theme = prepareVencordThemeImport(installedThemes, {
                    ids: enabledThemes ?? [], malformed: false, online: false, baseThemeDisabled
                }, activeForSelection);
                if (!activeForSelection()) return;
                if (theme.kind === "unavailable") return ui.toast(theme.preview);
                const outcome = await theme.choose(sheet => ui.showSheet({
                    ...sheet, title: label + " Cloud · " + version, text: "Sauvegarde du " + date + "\n\n" + theme.preview + "\n\n" + sheet.text
                }), activeForSelection, verifyLatest);
                if (!activeForSelection()) return;
                if (outcome === "applied") ui.toast((baseThemeDisabled ? "Thème de base désactivé sur cet appareil" : "Thème activé sur cet appareil") + " · " + version + ".");
                else if (outcome === "stale") ui.toast("Les thèmes locaux ont changé pendant l’aperçu. Relance la réception.");
                else if (outcome === "failed") ui.toast(baseThemeDisabled ? "Impossible de confirmer la désactivation du thème." : "Impossible de confirmer l’activation du thème.");
                return;
            }
            if (wasm) wasmPlans = prepareWasmRestore?.(writableWasmPreferences(preferences)) ?? [];
            else plan = prepareSettingsDownload?.(preferences);
        } else if (quickCss) {
            css = await readSunbirdCloudJsonQuickCss(cloud, session, entry);
            if (!active()) return;
            plan = prepareQuickCssDownload(quickCss, css, accountId, activeForSelection);
        }
        if (!wasmPlans.length && !plan) {
            if (wasm) return ui.toast("Aucun réglage Rust à restaurer. Vérifie les réglages de la sauvegarde et les autorisations dans Backpack.");
            return ui.toast(entry.key === "settings"
                ? "Aucun réglage compatible à modifier sur cet appareil."
                : "Le QuickCSS Cloud correspond déjà à la feuille locale.");
        }
        const confirmed = await ui.showSheet({
            title: label + " Cloud · " + version,
            text: "Sauvegarde du " + date + "\n\n" + (wasm ? wasmPlans.map(candidate => candidate.preview).join("\n") : plan?.preview),
            options: wasm ? [...wasmPlans.map(candidate => candidate.label), "Annuler"] : ["Appliquer sur cet appareil", "Annuler"]
        });
        const wasmPlan = wasmPlans[confirmed];
        if ((wasm ? !wasmPlan : confirmed !== 0) || !activeForSelection()) return;
        if (!await verifyLatest() || !activeForSelection()) return;
        if (wasmPlan) return await runWasmRestore(wasmPlan, activeForSelection, ui.toast.bind(ui), setWasmCleanup);
        if (!plan) return;
        const unchanged = plan.isUnchanged();
        if (!activeForSelection()) return;
        if (!unchanged) return ui.toast("Les valeurs locales ont changé pendant l’aperçu. Relance la réception.");
        const { applied, needsRestart, settings } = plan.apply();
        if (!active()) return;
        if (!applied) return ui.toast("Impossible d’appliquer la sauvegarde. Relance la réception si les valeurs locales ont changé.");
        const result = entry.key === "settings" ? "Réglages reçus" : "QuickCSS reçu";
        ui.toast(result + " sur cet appareil · " + version + (needsRestart ? ". Redémarre Sunbird pour terminer." : "."));
        if (css !== undefined) return { item: "quickCss", revision: entry.etag, css };
        if (settings?.length) return { item: "settings", revision: entry.etag, settings };
    } catch (error) {
        if (!activeForSelection()) return;
        if (error instanceof SunbirdCloudJsonError) {
            if (error.code === "unauthorized") throw error;
            if (error.code === "version_conflict" || error.code === "not_found") return ui.toast(changedRemote);
        }
        ui.toast("Impossible de recevoir cette sauvegarde Cloud.");
    }
}
