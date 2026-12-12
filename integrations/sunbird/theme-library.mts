/*
 * Midnightcord port of the ThemeLibrary browse-and-activate workflow.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createSunbirdThemeCatalogue, type ThemeCatalogueHost } from "./theme-library-catalogue.mts";
import type { InstallLocalCss } from "./cloud-file-themes.mts";
import { resolveSunbirdCommandAccount } from "./command-account.mts";

interface InstalledTheme {
    id: string;
    name: string;
    active: boolean;
}

interface Button { label: string; onPress(): void; }
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; };
interface Page { close(): void; }

interface SettingButton { type: "button"; title: string; onPress(): void; }
interface Host extends ThemeCatalogueHost {
    settings: {
        define(schema: {
            themeLibraryEnabled: { type: "switch"; title: string; default: boolean; onChange(value: boolean): void; };
            themeLibraryInstalled: SettingButton;
            themeLibraryOnline?: SettingButton;
        }): { readonly themeLibraryEnabled: boolean; };
    };
    themes?: {
        supported(): boolean;
        list(): InstalledTheme[];
        apply(id: string): void;
        clear?(): void;
        installLocalCssForForeground?: InstallLocalCss;
        openThemesDir?(): void;
    };
    ui: ThemeCatalogueHost["ui"] & {
        openPage?(options: { title: string; sections: Section[]; }): Page;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (userId: string) => void): void;
}

const pageSize = 10;
const installedFile = /^[^\\/:*?"<>|\u0000-\u001f\u007f]{1,180}\.theme\.(?:css|json)(?![\s\S])/i;

function validThemeFile(value: unknown): value is string {
    return typeof value === "string" && installedFile.test(value)
        && !/[\u0080-\u009f\u2028\u2029\uD800-\uDFFF\p{Bidi_Control}]/u.test(value);
}

export function readSunbirdThemeSelection(value: unknown) {
    if (!Array.isArray(value) || value.length > 100) return;
    return [...new Set(value.filter(validThemeFile))];
}

function listThemes(themes: NonNullable<Host["themes"]>) {
    const installed = new Map<string, InstalledTheme>();
    for (const theme of themes.list()) {
        if (!validThemeFile(theme?.id) || installed.has(theme.id)) continue;
        const name = typeof theme.name === "string" ? theme.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim() : "";
        installed.set(theme.id, { id: theme.id, name: name.slice(0, 100) || theme.id, active: theme.active === true });
    }
    return [...installed.values()].sort((left, right) =>
        Number(right.active) - Number(left.active) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

export function registerThemeLibrary(host: Host, preferences: { enabled?: boolean; } = {}, readCloudSelection?: () => readonly string[] | undefined) {
    const { themes, ui } = host;
    if (typeof themes?.supported !== "function" || typeof themes.list !== "function" || typeof themes.apply !== "function"
        || typeof ui.openPage !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const themeApi = themes;
    const openPage = ui.openPage.bind(ui);
    let active = true;
    let opened: { ticket: object; page: Page; } | undefined;

    function closeInstalled() {
        const previous = opened;
        opened = undefined;
        previous?.page.close();
    }

    const installCss = typeof themeApi.installLocalCssForForeground === "function"
        ? themeApi.installLocalCssForForeground.bind(themeApi) : undefined;
    const clearTheme = typeof themeApi.clear === "function" && typeof ui.showSheet === "function"
        && typeof ui.currentPlace === "function" ? { clear: themeApi.clear.bind(themeApi), confirm: ui.showSheet.bind(ui) } : undefined;
    const catalogue = createSunbirdThemeCatalogue(host, () => active && settings.themeLibraryEnabled, installCss, () => {
        try {
            if (themeApi.supported()) return new Set(listThemes(themeApi).filter(theme => theme.active).map(theme => theme.id));
        } catch { }
    });
    function dismiss() {
        catalogue?.close();
        closeInstalled();
    }

    function browseOnline() {
        if (!active) return;
        if (!settings.themeLibraryEnabled) return ui.toast?.("Active la bibliothèque des thèmes dans les réglages de Midnightcord.");
        closeInstalled();
        void catalogue?.openCatalogue();
    }

    const settings = host.settings.define({
        themeLibraryEnabled: {
            type: "switch", title: "Activer la bibliothèque de thèmes", default: preferences.enabled === true,
            onChange(enabled) { if (!enabled) dismiss(); }
        },
        themeLibraryInstalled: { type: "button", title: "Voir les thèmes installés", onPress() { browse(); } },
        ...(catalogue && {
            themeLibraryOnline: { type: "button" as const, title: "Catalogue de thèmes Equicord", onPress: browseOnline }
        })
    });

    function available() {
        if (!active) return false;
        if (!settings.themeLibraryEnabled) {
            ui.toast?.("Active la bibliothèque des thèmes dans les réglages de Midnightcord.");
            return false;
        }
        if (!themeApi.supported()) {
            ui.toast?.("Cette version de Sunbird ne permet pas de changer de thème.");
            return false;
        }
        return true;
    }

    function browse(requested = 0, fromCloud = false) {
        if (!available()) return;
        try {
            const catalogue = listThemes(themeApi);
            const selection = fromCloud ? readCloudSelection?.() : undefined;
            if (fromCloud && selection === undefined) {
                ui.toast?.("La sélection de thèmes Cloud n’est plus disponible.");
                return;
            }
            const installed = selection ? catalogue.filter(theme => selection.includes(theme.id)) : catalogue;
            const offset = Math.min(requested, Math.floor(Math.max(0, installed.length - 1) / pageSize) * pageSize);
            const visible = installed.slice(offset, offset + pageSize);
            const nameCounts = new Map<string, number>();
            for (const { name } of installed) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
            const ticket = {};
            let clearing = false;
            function button(label: string, press: () => void): Button {
                return {
                    label,
                    onPress() {
                        if (opened?.ticket !== ticket || !available()) return;
                        try { press(); } catch { ui.toast?.("Impossible d’effectuer l’action sur ce thème."); }
                    }
                };
            }
            async function deactivate(theme: InstalledTheme, label: string) {
                if (!clearTheme || clearing) return;
                const account = resolveSunbirdCommandAccount(ui, {});
                if (!account) return ui.toast?.("Compte Discord actif indisponible.");
                clearing = true;
                const stillSelected = () => opened?.ticket === ticket
                    && resolveSunbirdCommandAccount(ui, { currentUserId: account }) === account && available()
                    && (!fromCloud || readCloudSelection?.()?.includes(theme.id) === true)
                    && listThemes(themeApi).some(item => item.id === theme.id && item.name === theme.name && item.active);
                try {
                    if (!stillSelected()) return;
                    const choice = await clearTheme.confirm({
                        title: "Désactiver le thème", text: "Désactiver « " + label + " » sur cet appareil ?",
                        options: ["Désactiver", "Annuler"]
                    });
                    if (choice !== 0 || !stillSelected()) return;
                    clearTheme.clear();
                    if (listThemes(themeApi).some(item => item.id === theme.id && item.active)) {
                        ui.toast?.("Impossible de désactiver ce thème.");
                    }
                    browse(offset, fromCloud);
                } catch { if (opened?.ticket === ticket) ui.toast?.("Impossible de désactiver ce thème."); }
                finally { clearing = false; }
            }

            const sections = visible.flatMap<Section>(theme => {
                const label = nameCounts.get(theme.name) === 1 ? theme.name : `${theme.name} (${theme.id})`;
                if (theme.active) return [
                    { type: "text", text: `${label} · Thème actif` },
                    ...(clearTheme ? [{
                        type: "buttons" as const, buttons: [button("Désactiver " + label, () => { void deactivate(theme, label); })]
                    }] : [])
                ];
                return [{
                    type: "buttons",
                    buttons: [button(`Activer ${label}`, () => {
                        const selected = listThemes(themeApi).find(({ id, name }) => id === theme.id && name === theme.name);
                        if (!selected || (fromCloud && !readCloudSelection?.()?.includes(selected.id))) {
                            ui.toast?.("La liste des thèmes a changé.");
                        } else if (!selected.active) {
                            themeApi.apply(selected.id);
                        }
                        browse(offset, fromCloud);
                    })]
                }];
            });
            if (!installed.length) {
                sections.push({ type: "text", text: fromCloud ? "Aucun thème de cette sauvegarde n’est installé dans Sunbird." : "Aucun thème installé dans Sunbird." });
                if (typeof themeApi.openThemesDir === "function") {
                    sections.push({ type: "buttons", buttons: [button("Ouvrir le dossier des thèmes", () => themeApi.openThemesDir?.())] });
                }
            }
            const navigation: Button[] = [];
            if (offset > 0) navigation.push(button("Page précédente", () => browse(offset - pageSize, fromCloud)));
            if (offset + pageSize < installed.length) navigation.push(button("Page suivante", () => browse(offset + pageSize, fromCloud)));
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
            dismiss();
            opened = { ticket, page: openPage({ title: fromCloud ? "Thèmes de la sauvegarde Cloud" : "Thèmes installés", sections }) };
        } catch {
            ui.toast?.("Impossible d’afficher les thèmes installés.");
        }
    }

    host.onAccountSwitch(dismiss);
    host.onUnload(() => {
        active = false;
        dismiss();
    });
    return {
        title: "Bibliothèque de thèmes",
        description: catalogue ? "Parcours les thèmes Equicord et les thèmes installés dans Sunbird."
            : "Parcours et active les thèmes déjà installés dans Sunbird.",
        get buttons() {
            const buttons: Button[] = [{ label: "Voir les thèmes installés", onPress: () => browse() }];
            if (catalogue) buttons.push({ label: "Catalogue de thèmes Equicord", onPress: browseOnline });
            if (settings.themeLibraryEnabled && readCloudSelection?.()?.length) {
                buttons.push({ label: "Voir mes thèmes Cloud", onPress: () => browse(0, true) });
            }
            return buttons;
        }
    };
}
