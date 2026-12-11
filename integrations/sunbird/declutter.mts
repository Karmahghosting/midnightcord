/*
 * Midnightcord port of the Declutter plugin's composer and DM-list options.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type SettingKey = "declutterEnabled" | "declutterRemoveGiftButton" | "declutterRemoveShopAboveDms" | "declutterRemoveQuestsAboveDms";
type HideTarget = "composer.gift" | "dm.nitro" | "dm.shop" | "dm.quests";
type Restore = () => void;
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    platform?: string;
    ui: { hide?: (accessibilityId: HideTarget) => Restore; };
    settings: { define(schema: Record<SettingKey, Switch>): Readonly<Record<SettingKey, boolean>>; };
    onUnload?(cleanup: () => void): void;
}

interface Preferences {
    enabled?: boolean;
    removeGiftButton?: boolean;
    removeShopAboveDms?: boolean;
    removeQuestsAboveDms?: boolean;
}

// These accessibility IDs are documented by Sunbird v0.8.1 on Desktop Phoenix.
const targets: ReadonlyArray<readonly [HideTarget, Exclude<SettingKey, "declutterEnabled">]> = [
    ["composer.gift", "declutterRemoveGiftButton"],
    ["dm.nitro", "declutterRemoveShopAboveDms"],
    ["dm.shop", "declutterRemoveShopAboveDms"],
    ["dm.quests", "declutterRemoveQuestsAboveDms"]
];

export function registerDeclutter(host: Host, defaults: Preferences = {}) {
    if (!["windows", "linux", "macos"].includes(host.platform ?? "") || typeof host.ui.hide !== "function"
        || typeof host.onUnload !== "function") return;
    const hide = host.ui.hide.bind(host.ui);
    const hidden = new Map<HideTarget, Restore>();
    let active = true;

    function release(target: HideTarget, restore: Restore) {
        try {
            restore();
            hidden.delete(target);
        } catch { }
    }

    function refresh() {
        if (!active) return;
        for (const [target, option] of targets) {
            const restore = hidden.get(target);
            if (settings.declutterEnabled === true && settings[option] === true) {
                if (restore) continue;
                try {
                    const undo = hide(target);
                    if (typeof undo === "function") hidden.set(target, undo);
                } catch { }
            } else if (restore) {
                release(target, restore);
            }
        }
    }

    const settings = host.settings.define({
        declutterEnabled: {
            type: "switch", title: "Activer la simplification de l’interface", default: defaults.enabled === true, onChange: refresh
        },
        declutterRemoveGiftButton: {
            type: "switch", title: "Masquer le bouton Cadeau dans la zone de message", default: defaults.removeGiftButton !== false, onChange: refresh
        },
        declutterRemoveShopAboveDms: {
            type: "switch", title: "Masquer Nitro et la Boutique dans la liste des messages privés",
            default: defaults.removeShopAboveDms === true, onChange: refresh
        },
        declutterRemoveQuestsAboveDms: {
            type: "switch", title: "Masquer Quêtes dans la liste des messages privés",
            default: defaults.removeQuestsAboveDms === true, onChange: refresh
        }
    });

    host.onUnload(() => {
        active = false;
        for (const [target, restore] of hidden) release(target, restore);
    });

    return {
        title: "Simplifier l’interface",
        description: "Masque le bouton Cadeau et les entrées Nitro, Boutique et Quêtes selon tes réglages.",
        refresh
    };
}
