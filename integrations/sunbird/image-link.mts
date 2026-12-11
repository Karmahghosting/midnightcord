/*
 * Midnightcord port of ImageLink for existing native image embeds.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface CachedEmbed {
    type?: string;
    url?: string;
    image?: { url?: string; };
    thumbnail?: { url?: string; };
}
interface MessageContext {
    messageId: string;
    currentUserId?: string | null;
    message?: { id: string; content: string; flags?: number; embeds?: CachedEmbed[]; };
}
interface Remover { (): void; update?(messageId?: string): void; }
interface Host {
    settings: {
        define(schema: {
            imageLinkEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { readonly imageLinkEnabled: boolean; };
    };
    ui: {
        addMessageAccessory?(options: {
            placement: "content";
            render(context: MessageContext): { text: string; } | null;
        }): Remover;
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): Remover;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxAddressLength = 2_048;
const suppressEmbeds = 1 << 2;
const addressParts = /^https:\/\/([a-z0-9][a-z0-9.-]*)(\/[^?#]*)?(?:\?[^#]*)?(?:#.*)?$/i;
const dnsHostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function visibleAddress({ messageId, message }: MessageContext) {
    if (!isSnowflake(messageId) || message?.id !== messageId || (typeof message.flags === "number" && (message.flags & suppressEmbeds))
        || typeof message.content !== "string" || message.content.length > maxAddressLength || !Array.isArray(message.embeds)) return;
    const url = message.content.trim();
    if (/[\s\\<>|\u0000-\u001f\u007f]/.test(url)) return;
    const address = addressParts.exec(url);
    if (!address || address[1].length > 253 || !dnsHostname.test(address[1])) return;

    const matchesImage = message.embeds.slice(0, 10).some(embed => embed?.type === "image" &&
        (embed.url === url || embed.image?.url === url || embed.thumbnail?.url === url));
    if (!matchesImage) return;
    // The rest of the address can contain expiring signatures or unrelated tracking parameters.
    return `https://${address[1]}${address[2] ?? ""}`;
}

export function registerImageLink(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAccessory !== "function") return;
    let active = true;
    let currentUserId: string | undefined;
    let accessory: Remover | undefined;
    let action: Remover | undefined;
    function refresh() { if (active) accessory?.update?.(); }
    const settings = host.settings.define({
        imageLinkEnabled: {
            type: "switch",
            title: "Afficher les adresses des images intégrées",
            default: preferences.enabled === true,
            onChange: refresh
        }
    });

    function selected(context: MessageContext) {
        if (active && settings.imageLinkEnabled === true && (currentUserId === undefined || context.currentUserId === currentUserId)) {
            return visibleAddress(context);
        }
    }

    accessory = ui.addMessageAccessory({
        placement: "content",
        render(context) {
            const text = selected(context);
            return text ? { text } : null;
        }
    });
    if (typeof ui.addMessageAction === "function" && typeof ui.copy === "function") {
        action = ui.addMessageAction({
            label: "Copier l’adresse de l’image",
            visible: context => selected(context) !== undefined,
            onPress(context) {
                const text = selected(context);
                if (!text) return;
                ui.copy?.(text);
                ui.toast?.("Adresse de l’image copiée.");
            }
        });
    }
    host.onAccountSwitch?.(id => {
        currentUserId = id;
        refresh();
    });
    host.onUnload?.(() => {
        if (!active) return;
        active = false;
        accessory?.();
        action?.();
    });

    return {
        title: "Lien des images",
        description: "Affiche l’adresse sans paramètres quand un message contient uniquement un lien vers une image intégrée.",
        refresh
    };
}
