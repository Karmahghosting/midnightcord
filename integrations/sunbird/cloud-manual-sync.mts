/*
 * Explicit upload of a snapshot of local Midnightcord preferences or QuickCSS.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { createSunbirdCloudCrypto, SunbirdCloudNonceSource } from "./cloud-crypto.mjs";
import type { SunbirdQuickCssHost } from "./cloud-direct-css.mjs";
import { type createSunbirdCloudJsonClient, SunbirdCloudJsonError } from "./cloud-json-client.mjs";
import { createSunbirdCloudJsonSettings, writeSunbirdCloudJsonQuickCss, writeSunbirdCloudJsonSettings } from "./cloud-json-restore.mjs";
import type { SunbirdPreferences } from "./preferences.ts";

interface SettingsSelection {
    preferences: SunbirdPreferences;
    preview: string;
    isUnchanged(): boolean;
}

interface ManualUpload {
    cloud: Pick<ReturnType<typeof createSunbirdCloudJsonClient>, "getManifest" | "getSettings" | "putSettings" | "putQuickCss">;
    crypto: Pick<ReturnType<typeof createSunbirdCloudCrypto>, "encrypt" | "decrypt">;
    nonceSource: SunbirdCloudNonceSource;
    accountId?: string;
    themes?: Partial<Pick<SunbirdQuickCssHost, "quickCss">>;
    prepareInitialSettings?(): { modified?: SettingsSelection; all?: SettingsSelection; };
    setDispatchGuard?(guard?: () => boolean): void;
    ui: {
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast(text: string): void;
    };
    active(): boolean;
}

const title = "Envoyer vers le Cloud";
const maxPreviewLength = 4000;

function prepareCss(themes: ManualUpload["themes"]) {
    if (typeof themes?.quickCss !== "function") return;
    const read = themes.quickCss.bind(themes);
    try {
        const snapshot = read();
        if (typeof snapshot !== "string") return;
        return {
            value: snapshot.trim() ? snapshot : "",
            isUnchanged: () => read() === snapshot
        };
    } catch { }
}

export async function prepareManualCloudUpload({
    cloud, crypto, nonceSource, accountId, themes, prepareInitialSettings, setDispatchGuard, ui, active
}: ManualUpload) {
    const notify = (message: string) => {
        if (active()) {
            try { ui.toast(message); } catch { }
        }
    };

    if (!active()) return;
    let unchanged: (() => boolean) | undefined;
    try {
        const settings = prepareInitialSettings?.();
        const css = prepareCss(themes);
        if (!settings?.all && !css) return notify("Aucun réglage ni QuickCSS local disponible pour cet envoi.");

        let item: "settings" | "quickCss" = settings?.all ? "settings" : "quickCss";
        if (settings?.all && css) {
            const choice = await ui.showSheet({
                title, text: "Choisis les données locales à envoyer sur ton compte Cloud.", options: ["Réglages", "QuickCSS", "Annuler"]
            });
            if (!active() || (choice !== 0 && choice !== 1)) return;
            if (choice === 1) item = "quickCss";
        }

        let selected = item === "settings" ? settings?.all : undefined;
        if (selected && settings?.modified) {
            const choice = await ui.showSheet({
                title, text: "Choisis les réglages locaux à inclure dans la sauvegarde.",
                options: ["Réglages modifiés", "Tous les réglages compatibles", "Annuler"]
            });
            if (!active() || (choice !== 0 && choice !== 1)) return;
            if (choice === 0) selected = settings.modified;
        }

        const source = selected ?? css;
        if (!source || !active()) return;
        unchanged = () => {
            try { return source.isUnchanged(); } catch { return false; }
        };
        if (!unchanged()) return notify("Les valeurs locales ont changé. Rouvre l’envoi pour actualiser l’aperçu.");

        const { entries } = await cloud.getManifest();
        if (!active()) return;
        const entry = entries.find(candidate => candidate.key === item);
        const clearing = item === "quickCss" && css?.value === "";
        if (clearing && !entry) return notify("Le QuickCSS local est vide et aucune sauvegarde Cloud n’existe.");
        const revision = entry
            ? `La version actuelle dans le Cloud est la v${entry.version} (${entry.updatedAt.slice(0, 16).replace("T", " ")} UTC).`
            : "Cet élément n’a encore aucune sauvegarde dans le Cloud.";
        const preview = selected?.preview ?? css?.value ?? "";
        const shown = preview.length > maxPreviewLength
            ? preview.slice(0, maxPreviewLength) + "\n\nL’aperçu est tronqué. L’envoi inclura toutes les valeurs sélectionnées."
            : preview;
        const detail = clearing
            ? "La nouvelle version du QuickCSS sera vide et pourra s’appliquer aux autres appareils."
            : "Les données locales ci-dessous seront chiffrées et pourront s’appliquer aux autres appareils.\n\n" + shown;
        const confirmation = await ui.showSheet({
            title,
            text: revision + "\n\n" + detail,
            options: [clearing ? "Envoyer une feuille QuickCSS vide" : "Confirmer l’envoi", "Annuler"]
        });
        if (confirmation !== 0 || !active()) return;
        if (!unchanged()) return notify("Les valeurs locales ont changé. Rouvre l’envoi pour actualiser l’aperçu.");

        const canSend = () => active() && unchanged?.() === true;
        setDispatchGuard?.(canSend);
        const ownedSession = setDispatchGuard ? active : canSend;
        if (selected) {
            if (entry) {
                const revision = await writeSunbirdCloudJsonSettings(cloud, crypto, entry, selected.preferences, nonceSource, ownedSession, accountId);
                notify(revision === entry.etag ? "Ces réglages figurent déjà dans la sauvegarde Cloud." : "Sauvegarde chiffrée envoyée au Cloud.");
                return { item: "settings" as const, preferences: selected.preferences, revision, created: false };
            }
            const { entry: saved, preferences } = await createSunbirdCloudJsonSettings(cloud, crypto, selected.preferences, nonceSource, ownedSession, accountId);
            notify("Sauvegarde chiffrée envoyée au Cloud.");
            return { item: "settings" as const, preferences, revision: saved.etag, created: true };
        } else if (css) {
            const revision = await writeSunbirdCloudJsonQuickCss(cloud, crypto, entry ?? null, css.value, nonceSource, ownedSession);
            notify("Sauvegarde chiffrée envoyée au Cloud.");
            return { item: "quickCss" as const, css: css.value, revision, created: !entry };
        }
    } catch (error) {
        if (!active()) return;
        if (error instanceof SunbirdCloudJsonError) {
            if (error.code === "unauthorized") throw error;
            if (error.code === "version_conflict") return notify("La sauvegarde a changé sur un autre appareil. Rouvre l’envoi avant de réessayer.");
        }
        if (unchanged && !unchanged()) {
            return notify("Les valeurs locales ont changé pendant l’opération. Vérifie la sauvegarde Cloud avant de réessayer.");
        }
        notify("Impossible de confirmer l’envoi Cloud. Vérifie la sauvegarde avant de réessayer.");
    } finally {
        setDispatchGuard?.();
    }
}
