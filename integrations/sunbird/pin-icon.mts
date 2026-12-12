/*
 * Midnightcord port of PinIcon using the native message header accessory.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type RenderedPin = string | { text: string; icons: { svg: string; }[]; };
type Decoration = (() => void) & { update?(): void; };

interface Host {
    settings: {
        define(schema: {
            pinIconEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { readonly pinIconEnabled: boolean; };
    };
    ui: {
        isNativeDesktopMessageAccessory?: true;
        supportsMessageAccessoryHeader?: boolean;
        addMessageAccessory?(options: {
            placement: "header";
            render(context: { messageId: string; message?: { id: string; pinned?: boolean; }; }): RenderedPin | undefined;
        }): Decoration;
    };
    onUnload?(cleanup: () => void): void;
}

const nativePin = {
    text: "📌",
    icons: [{
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 32 32" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3h8v2l-1 1v5l3 3v2H6v-2l3-3V6L8 5zM12 16v5"/></svg>'
    }]
};

export function registerPinIcon(host: Host, defaults: { enabled?: boolean; } = {}) {
    const native = host.ui.isNativeDesktopMessageAccessory === true;
    if (typeof host.ui.addMessageAccessory !== "function" || (native && host.ui.supportsMessageAccessoryHeader !== true)) return;
    let active = true;
    let accessory: Decoration | undefined;
    const refresh = () => { accessory?.update?.(); };
    const settings = host.settings.define({
        pinIconEnabled: { type: "switch", title: "Signaler les messages épinglés dans leur en-tête", default: defaults.enabled === true, onChange: refresh }
    });
    accessory = host.ui.addMessageAccessory({
        placement: "header",
        render({ message, messageId }) {
            if (active && settings.pinIconEnabled === true && isSnowflake(messageId)
                && message?.pinned === true && message.id === messageId) return native ? nativePin : "📌";
        }
    });
    host.onUnload?.(() => {
        active = false;
        const remove = accessory;
        accessory = undefined;
        if (typeof remove === "function") remove();
    });
    return { title: "Messages épinglés", description: "Ajoute une épingle aux messages signalés comme épinglés par le client.", refresh };
}
