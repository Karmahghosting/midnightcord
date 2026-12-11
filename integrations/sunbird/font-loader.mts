/*
 * Midnightcord port of the FontLoader plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type FontSelection = { main?: string; mono?: string; };
type FontSetting = { type: "select"; title: string; default: string; options: { value: string; label: string; }[]; onChange(): void; };

interface Host {
    fonts?: {
        supported(): boolean;
        list(): string[];
        set(fonts: FontSelection): void;
    };
    settings: {
        define(schema: {
            fontLoaderEnabled: { type: "switch"; title: string; description: string; default: boolean; onChange(): void; };
            fontLoaderMain: FontSetting;
            fontLoaderMono: FontSetting;
        }): { readonly fontLoaderEnabled: boolean; fontLoaderMain: string; fontLoaderMono: string; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            execute(args: string, context: { reply(text: string): string; }): void;
        }): void;
    };
    ui?: { toast?(text: string): void; };
    onUnload?(cleanup: () => void): void;
}

const reloadMessage = "Recharge Midnightcord dans Sunbird pour retirer la police appliquée par Midnightcord.";

export function registerFontLoader(host: Host, defaults: { enabled?: boolean; } = {}) {
    const fonts = host.fonts;
    if (typeof fonts?.supported !== "function" || typeof fonts.list !== "function" || typeof fonts.set !== "function") return;
    let installed: Set<string>;
    try {
        if (!fonts.supported()) return;
        installed = new Set(fonts.list().filter(name => typeof name === "string" && name.length > 0 && name.length <= 128
            && name.trim() === name && !/\p{C}/u.test(name)));
    } catch { return; }
    if (!installed.size) return;
    const options = [{ value: "", label: "Discord (par défaut)" }, ...Array.from(installed, name => ({ value: name, label: name }))];

    let active = true;
    let applied = false;
    let last: FontSelection | undefined;
    const settings = host.settings.define({
        fontLoaderEnabled: {
            type: "switch", title: "Utiliser les polices installées",
            description: "Recharge Midnightcord après avoir désactivé ses polices.",
            default: defaults.enabled === true, onChange: refresh
        },
        fontLoaderMain: { type: "select", title: "Police principale", default: "", options, onChange: refresh },
        fontLoaderMono: { type: "select", title: "Police des blocs de code", default: "", options, onChange: refresh }
    });

    function showStatus(text: string) {
        try { host.ui?.toast?.(text); } catch { }
    }

    function refresh() {
        if (!active) return;
        const { fontLoaderEnabled, fontLoaderMain, fontLoaderMono } = settings;
        const main = installed.has(fontLoaderMain) ? fontLoaderMain : undefined;
        const mono = installed.has(fontLoaderMono) ? fontLoaderMono : undefined;
        if (fontLoaderEnabled !== true || (!main && !mono)) {
            if (last) showStatus(reloadMessage);
            last = undefined;
            return;
        }
        if (main === last?.main && mono === last?.mono) return;
        const selection = { ...(main && { main }), ...(mono && { mono }) };
        try {
            if (!fonts?.supported()) return;
            fonts.set(selection);
            last = selection;
            applied = true;
        } catch { showStatus("Sunbird n’a pas pu appliquer les polices sélectionnées."); }
    }

    // The host releases a font override on unload only if this plugin still owns it.
    // Its exposed clear() is global, so a reset here only changes our saved selections.
    host.onUnload?.(() => { active = false; });
    host.commands?.register?.({
        name: "midnightcord-polices-reset",
        description: "Réinitialiser les polices enregistrées par Midnightcord",
        execute(_args, context) {
            if (!active) return;
            settings.fontLoaderMain = "";
            settings.fontLoaderMono = "";
            last = undefined;
            context.reply(applied ? reloadMessage : "Polices Midnightcord réinitialisées.");
        }
    });

    return {
        title: "Polices installées",
        description: "Choisis les polices déjà installées pour Discord et les blocs de code dans les paramètres de Midnightcord.",
        refresh
    };
}
