/*
 * Midnightcord port of the Discord profile badges in ShowBadgesInChat.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

interface MessageContext {
    messageId: string;
    message?: { id: string; author?: { id: string; public_flags?: number; }; };
}
interface Remover { (): void; update?(messageId?: string): void; }
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
interface Host {
    settings: {
        define(schema: {
            showBadgesInChatEnabled: Switch;
            showBadgesInChatShowDiscordProfile: Switch;
        }): { readonly showBadgesInChatEnabled: boolean; readonly showBadgesInChatShowDiscordProfile: boolean; };
    };
    ui: {
        isNativeDesktopMessageAccessory?: true;
        supportsMessageAccessoryHeader?: boolean;
        addMessageAccessory?(options: {
            placement: "header";
            render(context: MessageContext): { text: string; } | null;
        }): Remover;
    };
    onUnload?(cleanup: () => void): void;
}

// Keep the original display order and use only Discord's documented public profile flags.
const badges = [
    [1 << 0, "Équipe Discord"],
    [1 << 1, "Partenaire Discord"],
    [1 << 2, "Événements HypeSquad"],
    [1 << 6, "HypeSquad Bravery"],
    [1 << 7, "HypeSquad Brilliance"],
    [1 << 8, "HypeSquad Balance"],
    [1 << 3, "Bug Hunter niveau 1"],
    [1 << 14, "Bug Hunter niveau 2"],
    [1 << 17, "Développeur de bot pionnier"],
    [1 << 9, "Soutien de la première heure"],
    [1 << 18, "Ancien du programme de modération"]
] as const;

function nativeBadgeText(labels: string[]) {
    // The native renderer caps each text piece at 64 UTF-8 bytes and may prepend one space.
    // Preserve complete badge names and count the ones that cannot fit.
    const complete = labels.join(" · ");
    const byteLength = (text: string) => {
        let length = 0;
        for (const character of text) {
            const code = character.codePointAt(0)!;
            length += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
        }
        return length;
    };
    if (byteLength(complete) <= 63) return complete;
    for (let count = labels.length - 1; count > 0; count--) {
        const text = labels.slice(0, count).join(" · ") + " +" + (labels.length - count);
        if (byteLength(text) <= 63) return text;
    }
}

export function registerShowBadgesInChat(host: Host, preferences: { enabled?: boolean; showDiscordProfile?: boolean; } = {}) {
    const native = host.ui.isNativeDesktopMessageAccessory === true;
    if (typeof host.ui.addMessageAccessory !== "function" || (native && host.ui.supportsMessageAccessoryHeader !== true)) return;
    let active = true;
    let accessory: Remover | undefined;
    function refresh() { if (active) accessory?.update?.(); }
    const settings = host.settings.define({
        showBadgesInChatEnabled: {
            type: "switch",
            title: "Activer les badges dans le chat",
            default: preferences.enabled === true,
            onChange: refresh
        },
        showBadgesInChatShowDiscordProfile: {
            type: "switch",
            title: "Afficher les badges publics Discord dans le chat",
            default: preferences.showDiscordProfile !== false,
            onChange: refresh
        }
    });

    accessory = host.ui.addMessageAccessory({
        placement: "header",
        render({ message, messageId }) {
            if (!active || settings.showBadgesInChatEnabled !== true || settings.showBadgesInChatShowDiscordProfile !== true
                || !isSnowflake(messageId) || message?.id !== messageId) return null;
            const { author } = message;
            if (!author || !isSnowflake(author.id) || !Object.hasOwn(author, "public_flags")) return null;
            const flags = author.public_flags;
            if (typeof flags !== "number" || !Number.isSafeInteger(flags) || flags <= 0) return null;

            const labels = badges.filter(([mask]) => (flags & mask) !== 0).map(([, label]) => label);
            const text = native ? nativeBadgeText(labels) : labels.join(" · ");
            return text ? { text } : null;
        }
    });
    host.onUnload?.(() => {
        active = false;
        const remove = accessory;
        accessory = undefined;
        remove?.();
    });

    return {
        title: "Badges publics Discord",
        description: "Affiche les badges de profil publics de l’auteur dans l’en-tête du message quand Sunbird les fournit.",
        refresh
    };
}
