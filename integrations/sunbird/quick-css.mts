/*
 * Local QuickCSS controls using Sunbird's public desktop theme API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { decodeSunbirdCloudText } from "./cloud-crypto.mjs";
import type { SunbirdQuickCssHost } from "./cloud-direct-css.mjs";

const maxCssBytes = 256 * 1024;
const title = "QuickCSS";
interface Host {
    themes?: SunbirdQuickCssHost & {
        openThemesDir?(): void;
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: readonly { name: string; type: "attachment"; required: boolean; description: string; }[];
            execute(args: string, context: { options?: Record<string, unknown>; reply(text: string): string; }): Promise<void>;
        }): void;
    };
    ui: {
        showSheet(options: { title: string; text: string; options: string[]; }): Promise<number>;
        copy(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

export function registerQuickCss(host: Host) {
    const themes = host.themes;
    if (!themes || typeof themes.supported !== "function" || typeof themes.quickCss !== "function") return;
    const setQuickCss = typeof themes.setQuickCss === "function" ? themes.setQuickCss.bind(themes) : undefined;

    let pending = false;
    let active = true;
    let generation = 0;
    host.onAccountSwitch?.(() => { generation++; });
    host.onUnload?.(() => { active = false; generation++; });

    if (setQuickCss) host.commands?.register({
        name: "midnightcord-quickcss",
        description: "Appliquer une feuille QuickCSS locale dans Sunbird",
        options: [{ name: "fichier", type: "attachment", required: true, description: "Feuille de style CSS locale" }],
        async execute(_args, context) {
            if (!active || pending) return;
            if (!themes.supported()) {
                context.reply("Le rendu de cette version de Sunbird ne prend pas en charge les thèmes.");
                return;
            }
            const file = context.options?.fichier;
            if (!file || typeof file !== "object" || !("filename" in file) || typeof file.filename !== "string"
                || !/\.css$/i.test(file.filename) || !("data" in file) || !(file.data instanceof Uint8Array)
                || file.data.length > maxCssBytes) {
                context.reply("Sélectionne un fichier CSS UTF-8 de 256 Kio maximum.");
                return;
            }
            let css;
            try {
                css = decodeSunbirdCloudText(file.data).replace(/^\uFEFF/, "");
            } catch {
                context.reply("Le fichier CSS doit être encodé en UTF-8.");
                return;
            }
            if (css.includes("\0")) {
                context.reply("Le fichier CSS contient des caractères invalides.");
                return;
            }

            const expected = generation;
            pending = true;
            try {
                const previous = themes.quickCss();
                const next = css.trim() ? css : "";
                const choice = await host.ui.showSheet({
                    title,
                    text: next
                        ? "Cette feuille remplacera le QuickCSS enregistré. Tu peux en garder une copie depuis Backpack."
                        : "Ce fichier vide effacera la feuille QuickCSS enregistrée. Le thème de base restera sélectionné.",
                    options: [next ? "Appliquer" : "Effacer le QuickCSS", "Annuler"]
                });
                if (choice !== 0 || expected !== generation) return;
                if (!setQuickCss(next, previous)) {
                    context.reply("Le QuickCSS a changé depuis l’aperçu. Relance la commande.");
                    return;
                }
                context.reply(next ? "QuickCSS appliqué." : "QuickCSS effacé.");
            } catch {
                if (expected === generation) context.reply("Impossible d’appliquer la feuille QuickCSS.");
            } finally {
                pending = false;
            }
        }
    });

    return {
        title,
        description: setQuickCss
            ? "Charge une feuille CSS depuis le sélecteur de fichiers avec /midnightcord-quickcss."
            : "Copie la feuille QuickCSS enregistrée dans Sunbird.",
        buttons: [{
            label: "Copier le QuickCSS actif",
            onPress() {
                if (!active || !themes.supported()) return;
                const css = themes.quickCss();
                if (css) host.ui.copy(css);
                host.ui.toast?.(css ? "QuickCSS copié." : "Aucune feuille QuickCSS active.");
            }
        }, ...(typeof themes.openThemesDir === "function" ? [{
            label: "Afficher le dossier des thèmes",
            onPress() { if (active) themes.openThemesDir?.(); }
        }] : [])]
    };
}
