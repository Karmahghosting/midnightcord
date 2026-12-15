/*
 * Local QuickCSS controls using Sunbird's public desktop theme API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { decodeSunbirdCloudText } from "./cloud-crypto.mjs";
import { resolveSunbirdCommandAccount, sunbirdAccountLocation } from "./command-account.mts";
import type { SunbirdQuickCssHost } from "./cloud-direct-css.mjs";

const maxCssBytes = 256 * 1024;
const title = "QuickCSS";
interface Host {
    discord?: { foregroundUser?(): string | null; };
    themes?: SunbirdQuickCssHost & {
        openThemesDir?(): void;
    };
    settings?: { define(schema: {
        quickCssImport: { type: "button"; title: string; onPress(): void; };
    }): unknown; };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: readonly { name: string; type: "attachment"; required: boolean; description: string; }[];
            execute(args: string, context: {
                currentUserId?: string | null; options?: Record<string, unknown>; reply(text: string): string;
            }): Promise<void>;
        }): void;
    };
    ui: {
        currentPlace?(): { currentUserId: string | null; };
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        showSheet(options: { title: string; text: string; options: string[]; }): Promise<number>;
        copy(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

export function registerQuickCss(host: Host) {
    const { themes, ui } = host;
    if (!themes || typeof themes.supported !== "function" || typeof themes.quickCss !== "function") return;
    const themeApi = themes;
    const accountLocation = sunbirdAccountLocation(host);
    const usesForegroundUser = typeof host.discord?.foregroundUser === "function";
    const setQuickCss = typeof themes.setQuickCss === "function" ? themes.setQuickCss.bind(themes) : undefined;
    const chooseFile = setQuickCss && typeof ui.chooseLocalFile === "function" && typeof accountLocation.currentPlace === "function"
        && typeof host.onAccountSwitch === "function" && typeof host.onUnload === "function"
        && typeof ui.toast === "function" ? ui.chooseLocalFile.bind(ui) : undefined;

    let pending = false;
    let active = true;
    let generation = 0;
    host.onAccountSwitch?.(() => { generation++; });
    host.onUnload?.(() => { active = false; generation++; });

    async function importCss(
        load: () => Uint8Array | null | undefined | Promise<Uint8Array | null>,
        report: (message: string) => void,
        account?: string
    ) {
        if (!setQuickCss || !active || pending) return;
        const expected = generation;
        const current = () => active && expected === generation
            && (account === undefined || resolveSunbirdCommandAccount(accountLocation, { currentUserId: account }) === account);
        if (!current()) return;
        pending = true;
        try {
            if (!themeApi.supported()) return report("Le rendu de cette version de Sunbird ne prend pas en charge les thèmes.");
            const previous = themeApi.quickCss();
            const file = await load();
            let css: string;
            try {
                if (!current() || file === null) return;
                if (!(file instanceof Uint8Array) || file.length > maxCssBytes) {
                    return report("Sélectionne un fichier CSS UTF-8 de 256 Kio maximum.");
                }
                try { css = decodeSunbirdCloudText(file).replace(/^\uFEFF/, ""); }
                catch { return report("Le fichier CSS doit être encodé en UTF-8."); }
            } finally {
                if (account !== undefined && file instanceof Uint8Array) file.fill(0);
            }
            if (css.includes("\0")) return report("Le fichier CSS contient des caractères invalides.");

            const next = css.trim() ? css : "";
            const choice = await ui.showSheet({
                title,
                text: next
                    ? "Cette feuille remplacera le QuickCSS enregistré. Tu peux en garder une copie depuis Backpack."
                    : "Ce fichier vide effacera la feuille QuickCSS enregistrée. Le thème de base restera sélectionné.",
                options: [next ? "Appliquer" : "Effacer le QuickCSS", "Annuler"]
            });
            if (choice !== 0 || !current() || !themeApi.supported()) return;
            const applied = setQuickCss(next, previous, account);
            if (!current()) return;
            if (!applied) return report("Le QuickCSS a changé pendant l’import. Relance l’opération.");
            report(next ? "QuickCSS appliqué." : "QuickCSS effacé.");
        } catch {
            if (current()) report("Impossible d’appliquer la feuille QuickCSS.");
        } finally {
            pending = false;
        }
    }

    if (setQuickCss) host.commands?.register({
        name: "midnightcord-quickcss",
        description: "Appliquer une feuille QuickCSS locale dans Sunbird",
        options: [{ name: "fichier", type: "attachment", required: true, description: "Feuille de style CSS locale" }],
        async execute(_args, context) {
            const account = usesForegroundUser ? resolveSunbirdCommandAccount(accountLocation, { currentUserId: context.currentUserId }) : undefined;
            if (account === null) {
                context.reply("Compte Discord actif indisponible.");
                return;
            }
            await importCss(() => {
                const file = context.options?.fichier;
                if (file && typeof file === "object" && "filename" in file && typeof file.filename === "string"
                    && /\.css$/i.test(file.filename) && "data" in file && file.data instanceof Uint8Array) return file.data;
            }, message => context.reply(message), account);
        }
    });

    const importLocal = chooseFile && function () {
        const account = resolveSunbirdCommandAccount(accountLocation, {});
        const report = (message: string) => ui.toast?.(message);
        if (!account) return report("Compte Discord actif indisponible.");
        void importCss(() => chooseFile({ maxBytes: maxCssBytes }), report, account);
    };
    if (importLocal) host.settings?.define({
        quickCssImport: { type: "button", title: "Importer une feuille QuickCSS", onPress: importLocal }
    });

    return {
        title,
        description: importLocal ? "Charge une feuille CSS depuis les paramètres Midnightcord ou Backpack."
            : setQuickCss ? "Charge une feuille CSS locale avec /midnightcord-quickcss."
            : "Copie la feuille QuickCSS enregistrée dans Sunbird.",
        buttons: [{
            label: "Copier le QuickCSS actif",
            onPress() {
                if (!active || !themes.supported()) return;
                const css = themes.quickCss();
                if (css) host.ui.copy(css);
                host.ui.toast?.(css ? "QuickCSS copié." : "Aucune feuille QuickCSS active.");
            }
        }, ...(importLocal ? [{ label: "Importer une feuille QuickCSS", onPress: importLocal }] : []),
        ...(typeof themes.openThemesDir === "function" ? [{
            label: "Afficher le dossier des thèmes",
            onPress() { if (active) themes.openThemesDir?.(); }
        }] : [])]
    };
}
