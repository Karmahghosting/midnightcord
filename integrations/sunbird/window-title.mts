/*
 * Midnightcord port of Title by Kyuuhachi.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isWindowCaptionBrand, maxWindowCaptionBrandLength } from "./window-title-options.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Text = { type: "text"; title: string; description: string; default: string; maxLength: number; onChange(): void; };

interface Host {
    platform?: string;
    ui: { setWindowCaptionBrand?(brand: string | null): Promise<boolean>; };
    settings: {
        define(schema: { titleEnabled: Switch; titleWindowBrand: Text; }): {
            readonly titleEnabled: boolean;
            readonly titleWindowBrand: string;
        };
    };
    sleep?(milliseconds: number): Promise<void>;
    onUnload?(cleanup: () => void): void;
}

const captionRefreshInterval = 2_500;

export function registerWindowTitle(host: Host, defaults: { enabled?: boolean; title?: string; } = {}) {
    if (host.platform !== "windows" || typeof host.ui.setWindowCaptionBrand !== "function"
        || typeof host.onUnload !== "function") return;

    const setBrand = host.ui.setWindowCaptionBrand.bind(host.ui);
    const sleep = host.sleep?.bind(host);
    let active = true;
    let requested: string | null = null;
    let applied: string | null = null;
    let pending: Promise<void> | undefined;
    let monitoring = false;

    const settings = host.settings.define({
        titleEnabled: {
            type: "switch", title: "Personnaliser le titre de la fenêtre",
            default: defaults.enabled === true, onChange: () => refresh()
        },
        titleWindowBrand: {
            type: "text", title: "Nom dans le titre de la fenêtre",
            description: "Laisse ce champ vide pour rétablir le nom Discord.",
            default: typeof defaults.title === "string" && isWindowCaptionBrand(defaults.title) ? defaults.title : "Equicord",
            maxLength: maxWindowCaptionBrandLength, onChange: () => refresh()
        }
    });

    async function applyPending(reapply: boolean) {
        try {
            while (active && (reapply || requested !== applied)) {
                reapply = false;
                const brand = requested;
                let accepted = false;
                try { accepted = await setBrand(brand); } catch { }
                if (accepted) applied = brand;
                else if (brand === requested) break;
            }
        } finally {
            pending = undefined;
        }
    }

    async function monitor(wait: (milliseconds: number) => Promise<void>) {
        monitoring = true;
        try {
            while (active && requested !== null) {
                await wait(captionRefreshInterval);
                if (!active || requested === null) break;
                await refresh(true);
            }
        } catch { }
        finally { monitoring = false; }
    }

    function refresh(reapply = false) {
        if (!active) return pending;
        const brand = settings.titleWindowBrand;
        if (!settings.titleEnabled) requested = null;
        else if (isWindowCaptionBrand(brand)) {
            const trimmed = brand.trim();
            requested = trimmed && trimmed !== "Discord" ? trimmed : null;
        }
        if (!pending && (requested !== applied || reapply && requested !== null)) {
            // A Cloud import can update the switch and text in the same pass.
            pending = Promise.resolve().then(() => applyPending(reapply));
        }
        // Discord can reset the caption as it navigates. Stop checking as soon as the preference is off.
        if (!monitoring && sleep && requested !== null) void monitor(sleep);
        return pending;
    }

    host.onUnload(() => {
        active = false;
        // The native API restores its own caption when the plugin is unloaded.
    });
    return {
        title: "Titre de la fenêtre",
        description: "Remplace la marque Discord dans le titre Windows et conserve le nom du salon.",
        enabledSetting: "titleEnabled",
        refresh
    };
}
