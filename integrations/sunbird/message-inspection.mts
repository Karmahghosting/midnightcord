/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { base64 } from "@scure/base";

import * as detectorModule from "../../src/midnightcordplugins/secretGuard/detector.ts";

import { registerCopyStickerLink, stickerUrl, type StickerPlace } from "./copy-sticker-link.mts";

const detectorCommonJs: Pick<typeof detectorModule, "scanSecrets"> | undefined = Reflect.get(detectorModule, "default");
const { scanSecrets } = detectorCommonJs ?? detectorModule;
const decodeBase64 = (value: string) => String.fromCharCode(...base64.decode(value));

interface StickerItem {
    id: string;
    name?: string;
    format_type: number;
}

interface CachedMessage {
    id: string;
    channel_id: string;
    author?: { id: string; };
    content?: string;
    timestamp?: string;
    edited_timestamp?: string | null;
    pinned?: boolean;
    type?: number;
    flags?: number;
    attachments?: { id: string; filename: string; size: number; }[];
    sticker_items?: StickerItem[];
    stickers?: StickerItem[];
}

interface MessageContext extends StickerPlace {
    messageId: string;
    currentUserId: string | null;
    message?: CachedMessage;
}

type SettingKey = "copyStickerLinksEnabled" | "viewRawEnabled";
type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
interface Host {
    settings: { define(schema: Record<SettingKey, Switch>): Readonly<Record<SettingKey, boolean>>; };
    ui: {
        currentPlace?(): StickerPlace;
        addMessageAction(action: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): void;
        choose(options: { title: string; options: string[]; }): Promise<number>;
        showSheet(options: { title: string; text: string; monospace: boolean; options: string[]; }): Promise<number>;
        copy(text: string): void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(listener: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

type Preferences = Partial<Record<"CopyStickerLinks" | "ViewRaw", { enabled?: boolean; }>>;

const linkPattern = /https?:\/\/[^\s<>"'()]+/gi;
const signedQuery = /[?&](?:hm|sig(?:nature)?|x-amz-signature|x-goog-signature)=/i;
const discordAttachment = /^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(?:ephemeral-)?attachments\//i;
const credentialLink = /^https?:\/\/(?:[^/?#]*@|(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)/i;
const cloudCredential = /\b(?:(?:mc1|mct1|mct-link|mcl[12])\.[A-Za-z0-9_-]{22,}|mcc1-[A-Za-z0-9_-]{43})\b/i;
const maxMessageContent = 8_000;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function safeText(value: unknown, limit: number) {
    if (typeof value !== "string" || value.length > limit || cloudCredential.test(value)) return;
    const scan = scanSecrets(value, decodeBase64);
    if (scan.tooLong || scan.findings.length || [...value.matchAll(linkPattern)].some(([link]) => credentialLink.test(link))) return;
    return value.replace(linkPattern, link => {
        if (!discordAttachment.test(link) && !signedQuery.test(link)) return link;
        return link.split(/[?#]/, 1)[0];
    });
}

function stickers(message: CachedMessage) {
    const items = new Map<string, StickerItem & { url: string; }>();
    for (const list of [message.sticker_items, message.stickers]) {
        if (!Array.isArray(list)) continue;
        for (const item of list.slice(0, 10)) {
            if (!isSnowflake(item?.id) || items.has(item.id)) continue;
            const format = item.format_type;
            if (format !== 1 && format !== 2 && format !== 3 && format !== 4) continue;
            items.set(item.id, {
                id: item.id,
                name: safeText(item.name, 80),
                format_type: format,
                url: stickerUrl(item.id, format)
            });
        }
    }
    return [...items.values()];
}

function nonnegativeInteger(value: unknown) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function timestamp(value: unknown) {
    return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? value : undefined;
}

function messageMetadata(message: CachedMessage) {
    const attachments = Array.isArray(message.attachments) ? message.attachments.slice(0, 10)
        .filter(item => isSnowflake(item?.id))
        .map(({ id, filename, size }) => ({ id, filename: safeText(filename, 256), size: nonnegativeInteger(size) })) : [];
    return {
        id: message.id,
        channel_id: message.channel_id,
        author: isSnowflake(message.author?.id) ? { id: message.author.id } : undefined,
        timestamp: timestamp(message.timestamp),
        edited_timestamp: message.edited_timestamp === null ? null : timestamp(message.edited_timestamp),
        type: nonnegativeInteger(message.type),
        flags: nonnegativeInteger(message.flags),
        pinned: typeof message.pinned === "boolean" ? message.pinned : undefined,
        attachments,
        sticker_items: stickers(message).map(({ id, name, format_type }) => ({ id, name, format_type }))
    };
}

export function registerMessageInspection(host: Host, preferences: Preferences = {}, useRawVariant = () => false) {
    let resetDirectStickerSelection: (() => void) | undefined;
    const settings = host.settings.define({
        copyStickerLinksEnabled: {
            type: "switch", title: "Afficher les liens de stickers dans le menu des messages",
            default: preferences.CopyStickerLinks?.enabled === true,
            onChange() { resetDirectStickerSelection?.(); }
        },
        viewRawEnabled: {
            type: "switch", title: "Afficher les données du message dans son menu", default: preferences.ViewRaw?.enabled === true
        }
    });

    let active = true;
    let generation = 0;
    let currentUserId: string | undefined;
    host.onAccountSwitch?.(id => { currentUserId = id; generation++; });
    host.onUnload?.(() => { active = false; });

    function selectedMessage(context: MessageContext, key: SettingKey, openedIn = generation) {
        const enabled = settings[key] || (key === "viewRawEnabled" && useRawVariant());
        if (!active || openedIn !== generation || !enabled
            || (currentUserId !== undefined && context.currentUserId !== currentUserId)) return;
        const { messageId, message } = context;
        if (isSnowflake(messageId) && message?.id === messageId && isSnowflake(message.channel_id)) return message;
    }

    host.ui.addMessageAction({
        label: "Liens des stickers",
        visible: context => {
            const message = selectedMessage(context, "copyStickerLinksEnabled");
            return Boolean(message && stickers(message).length);
        },
        onPress(context) {
            const openedIn = generation;
            const message = selectedMessage(context, "copyStickerLinksEnabled", openedIn);
            if (!message) return;
            void showStickerLinks(context, message, openedIn).catch(() => {
                if (selectedMessage(context, "copyStickerLinksEnabled", openedIn)) host.ui.toast?.("Impossible d’afficher le lien du sticker.");
            });
        }
    });

    resetDirectStickerSelection = registerCopyStickerLink(host, () => settings.copyStickerLinksEnabled);

    async function showStickerLinks(context: MessageContext, message: CachedMessage, openedIn: number) {
        const items = stickers(message);
        if (!items.length) return;
        const index = items.length === 1 ? 0 : await host.ui.choose({
            title: "Choisir un sticker",
            options: items.map((item, index) => item.name || `Sticker ${index + 1}`)
        });
        const item = Number.isInteger(index) && index >= 0 ? items[index] : undefined;
        if (!item || !selectedMessage(context, "copyStickerLinksEnabled", openedIn)) return;
        const options = host.ui.openUrl ? ["Copier le lien", "Ouvrir le lien"] : ["Copier le lien"];
        const action = await host.ui.showSheet({ title: "Lien du sticker", text: item.url, monospace: true, options });
        if (!selectedMessage(context, "copyStickerLinksEnabled", openedIn)) return;
        if (action === 0) {
            host.ui.copy(item.url);
            host.ui.toast?.("Lien du sticker copié.");
        } else if (action === 1 && options.length > 1) {
            host.ui.openUrl?.(item.url);
        }
    }

    host.ui.addMessageAction({
        label: "Voir les données du message",
        visible: context => Boolean(selectedMessage(context, "viewRawEnabled")),
        onPress(context) {
            const openedIn = generation;
            const message = selectedMessage(context, "viewRawEnabled", openedIn);
            if (!message) return;
            void showMessage(context, message, openedIn).catch(() => {
                if (selectedMessage(context, "viewRawEnabled", openedIn)) host.ui.toast?.("Impossible d’afficher les données du message.");
            });
        }
    });

    async function showMessage(context: MessageContext, message: CachedMessage, openedIn: number) {
        const json = JSON.stringify(messageMetadata(message), null, 2);
        const content = safeText(message.content, maxMessageContent);
        const text = content ? `${json}\n\nTexte brut\n${content}` : json;
        const options = content ? ["Copier le JSON", "Copier le texte"] : ["Copier le JSON"];
        const action = await host.ui.showSheet({ title: "Données du message", text, monospace: true, options });
        if (!selectedMessage(context, "viewRawEnabled", openedIn)) return;
        const value = action === 0 ? json : action === 1 ? content : undefined;
        if (!value) return;
        host.ui.copy(value);
        host.ui.toast?.("Données du message copiées.");
    }

    return [
        { title: "Liens de stickers", description: "Copie ou ouvre le lien d’un sticker depuis le menu de son message.", enabledSetting: "copyStickerLinksEnabled" },
        { title: "Données des messages", description: "Affiche les métadonnées et le texte du message sélectionné.", enabledSetting: "viewRawEnabled" }
    ];
}
