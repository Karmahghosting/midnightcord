/*
 * Native avatar-viewer controls for Midnightcord's ViewIcons port.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface Host {
    settings: {
        define(schema: {
            viewIconsNativeViewerEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { readonly viewIconsNativeViewerEnabled: boolean; };
    };
    ui: { unlockAvatarViewer?(): () => void; };
    onUnload?(cleanup: () => void): void;
}

export function registerAvatarViewer(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.unlockAvatarViewer !== "function" || typeof host.onUnload !== "function") return;
    let active = true;
    let release: (() => void) | undefined;
    const settings = host.settings.define({
        viewIconsNativeViewerEnabled: {
            type: "switch", title: "Ajouter Copier et Enregistrer à la visionneuse d’avatars",
            default: defaults.enabled === true, onChange: refresh
        }
    });

    function refresh() {
        try {
            if (!active || settings.viewIconsNativeViewerEnabled !== true) {
                release?.();
                release = undefined;
                return;
            }
            if (!release) {
                const undo = ui.unlockAvatarViewer?.();
                if (typeof undo === "function") release = undo;
            }
        } catch { }
    }

    host.onUnload(() => {
        active = false;
        refresh();
    });

    return {
        title: "Visionneuse d’avatars",
        description: "Ajoute les actions natives de copie et d’enregistrement aux avatars ouverts dans la visionneuse.",
        refresh
    };
}
