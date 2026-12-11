/*
 * Midnightcord port of PinIcon using the native message header accessory.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface Host {
    settings: {
        define(schema: {
            pinIconEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { readonly pinIconEnabled: boolean; };
    };
    ui: {
        addMessageAccessory?(options: {
            placement: "header";
            render(context: { messageId: string; message?: { id: string; pinned?: boolean; }; }): string | undefined;
        }): { update?(): void; };
    };
}

export function registerPinIcon(host: Host, defaults: { enabled?: boolean; } = {}) {
    if (typeof host.ui.addMessageAccessory !== "function") return;
    let accessory: { update?(): void; } | undefined;
    const refresh = () => { accessory?.update?.(); };
    const settings = host.settings.define({
        pinIconEnabled: { type: "switch", title: "Signaler les messages épinglés dans leur en-tête", default: defaults.enabled === true, onChange: refresh }
    });
    accessory = host.ui.addMessageAccessory({
        placement: "header",
        render({ message, messageId }) {
            if (settings.pinIconEnabled && message?.pinned === true && message.id === messageId) return "📌";
        }
    });
    return { title: "Messages épinglés", description: "Ajoute une épingle aux messages signalés comme épinglés par le client.", refresh };
}
