/*
 * Midnightcord port of the Discord profile badges in ShowBadgesInChat.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface MessageContext {
    messageId: string;
    message?: { id: string; author?: { id: string; public_flags?: number; }; };
}
interface Remover { (): void; update?(messageId?: string): void; }
interface Host {
    settings: {
        define(schema: {
            showBadgesInChatEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { readonly showBadgesInChatEnabled: boolean; };
    };
    ui: {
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

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

export function registerShowBadgesInChat(host: Host, preferences: { enabled?: boolean; showDiscordProfile?: boolean; } = {}) {
    if (typeof host.ui.addMessageAccessory !== "function") return;
    let active = true;
    let accessory: Remover | undefined;
    function refresh() { if (active) accessory?.update?.(); }
    const settings = host.settings.define({
        showBadgesInChatEnabled: {
            type: "switch",
            title: "Afficher les badges publics Discord dans le chat",
            default: preferences.enabled === true && preferences.showDiscordProfile !== false,
            onChange: refresh
        }
    });

    accessory = host.ui.addMessageAccessory({
        placement: "header",
        render({ message, messageId }) {
            if (!active || settings.showBadgesInChatEnabled !== true || !isSnowflake(messageId) || message?.id !== messageId) return null;
            const { author } = message;
            if (!author || !isSnowflake(author.id) || !Object.hasOwn(author, "public_flags")) return null;
            const flags = author.public_flags;
            if (typeof flags !== "number" || !Number.isSafeInteger(flags) || flags <= 0) return null;

            const labels = badges.filter(([mask]) => (flags & mask) !== 0).map(([, label]) => label);
            return labels.length ? { text: labels.join(" · ") } : null;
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
