/*
 * Midnightcord port of the VoiceDownload plugin.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { logCacheDocument, logCacheKey, type MessageLogStores } from "./message-log-cache-scope.mts";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment } from "./uncompressed-images.mts";

interface Place { currentUserId: string | null; channelId?: string | null; }
interface MessageContext extends Place {
    messageId: string;
    message?: { id: string; channel_id: string; flags?: number; attachments?: VoiceAttachment[]; };
}
interface VoiceAttachment extends Attachment { size?: number; }
type CacheRow = Pick<VoiceAttachment, "id" | "filename" | "size" | "url"> & {
    messageFlags: number; content_type: string | null; flags: number | null;
    ephemeral: number | null; is_spoiler: number | null; is_thumbnail: number | null;
};
type DownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";

interface Host {
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ readonly status: number; readonly body: Uint8Array; }>;
    stores?: MessageLogStores;
    settings: {
        define(schema: {
            voiceDownloadEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { readonly voiceDownloadEnabled: boolean; };
    };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        openUrl?(url: string): void;
        currentPlace?(): Place;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<DownloadResult>;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (userId: string) => void): void;
}

const voiceMessageFlag = 1 << 13;
const ephemeralFlag = 1 << 6;
const maxBytes = 8 * 1024 * 1024;
const minimumOggPageBytes = 29;
const saveLabel = "Enregistrer le message vocal";
const cdnAttachment = /^https:\/\/cdn\.discordapp\.com\/attachments\/([1-9]\d{16,19})\/([1-9]\d{16,19})\/([A-Za-z0-9_.-]{1,128})(?:\?([A-Za-z0-9&=]+))?(?![\s\S])/;
const audioFilename = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:ogg|opus|webm|weba|mp3|m4a|wav)(?![\s\S])/i;
const audioType = /^audio\/[a-z0-9+.-]+(?:\s*;|$)/i;

const currentVoiceAttachment = `
WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), message AS (
    SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?2 AND EXISTS (
        SELECT 1 FROM owner WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?1
    )
), clip AS (
    SELECT JSON_EXTRACT(doc, '$.attachments[0]') AS file, JSON_EXTRACT(doc, '$.flags') AS messageFlags
    FROM message WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?3
        AND JSON_TYPE(doc, '$.channel_id') = 'text' AND JSON_EXTRACT(doc, '$.channel_id') = ?4
        AND JSON_TYPE(doc, '$.flags') = 'integer'
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND JSON_TYPE(doc, '$.attachments') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.attachments') = 1
        AND JSON_TYPE(doc, '$.attachments[0]') = 'object'
)
SELECT JSON_EXTRACT(file, '$.id') AS id, JSON_EXTRACT(file, '$.filename') AS filename,
    JSON_EXTRACT(file, '$.url') AS url, JSON_EXTRACT(file, '$.size') AS size,
    JSON_EXTRACT(file, '$.content_type') AS content_type, JSON_EXTRACT(file, '$.flags') AS flags,
    JSON_EXTRACT(file, '$.ephemeral') AS ephemeral, JSON_EXTRACT(file, '$.is_spoiler') AS is_spoiler,
    JSON_EXTRACT(file, '$.is_thumbnail') AS is_thumbnail, messageFlags
FROM clip WHERE JSON_TYPE(file, '$.id') = 'text' AND JSON_EXTRACT(file, '$.id') = ?5
    AND JSON_TYPE(file, '$.filename') = 'text' AND JSON_TYPE(file, '$.url') = 'text'
    AND JSON_TYPE(file, '$.size') = 'integer'
    AND COALESCE(JSON_TYPE(file, '$.content_type'), 'null') IN ('null', 'text')
    AND COALESCE(JSON_TYPE(file, '$.flags'), 'integer') = 'integer'
    AND COALESCE(JSON_TYPE(file, '$.ephemeral'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(file, '$.is_spoiler'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(file, '$.is_thumbnail'), 'null') IN ('null', 'false')
LIMIT 2`;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}(?![\s\S])/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function isSignedQuery(query: string) {
    const fields = query.split("&");
    return fields.length === 3 && fields.some(field => /^ex=[\da-f]{1,16}$/i.test(field))
        && fields.some(field => /^is=[\da-f]{1,16}$/i.test(field)) && fields.some(field => /^hm=[\da-f]{64}$/i.test(field));
}

function voiceAttachment({ messageId, message }: MessageContext) {
    if (!isSnowflake(messageId) || message?.id !== messageId || !isSnowflake(message.channel_id)
        || typeof message.flags !== "number" || !Number.isInteger(message.flags)
        || !(message.flags & voiceMessageFlag) || message.flags & ephemeralFlag
        || !Array.isArray(message.attachments) || message.attachments.length !== 1) return;
    const [file] = message.attachments;
    if (!file || file.ephemeral || !isSnowflake(file.id)
        || (file.content_type !== undefined && !audioType.test(file.content_type))
        || typeof file.url !== "string" || file.url.length > 512) return;
    const address = cdnAttachment.exec(file.url);
    if (!address) return;
    const [, channelId, attachmentId, filename, query] = address;
    if (channelId === message.channel_id && attachmentId === file.id && filename === file.filename
        && audioFilename.test(filename) && (!query || isSignedQuery(query))) return file;
}

function isOggVoice(data: Uint8Array) {
    // Ogg version 0, a beginning-of-stream page, and one complete initial packet.
    if (data.length < minimumOggPageBytes || data[0] !== 0x4f || data[1] !== 0x67 || data[2] !== 0x67 || data[3] !== 0x53
        || data[4] !== 0 || data[5] !== 0x02) return false;
    const endOfLacing = 27 + data[26];
    if (data[26] === 0 || endOfLacing >= data.length) return false;
    let pageEnd = endOfLacing;
    let hasPacket = false;
    for (let index = 27; index < endOfLacing; index++) {
        const length = data[index];
        pageEnd += length;
        if (length < 255 && pageEnd > endOfLacing) hasPacket = true;
    }
    return hasPacket && pageEnd <= data.length;
}

export function registerVoiceDownload(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const openUrl = typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    const fetch = typeof host.fetchBytes === "function" && typeof ui.currentPlace === "function" ? host.fetchBytes.bind(host) : undefined;
    const read = typeof host.stores?.sql === "function" ? host.stores.sql.bind(host.stores) : undefined;
    const offer = fetch && read && typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    if (!openUrl && !offer) return;
    let active = true;
    let currentUserId: string | undefined;
    let pending: object | undefined;
    const settings = host.settings.define({
        voiceDownloadEnabled: {
            type: "switch", title: "Afficher le téléchargement des messages vocaux", default: preferences.enabled === true,
            onChange() { pending = undefined; }
        }
    });

    function source(context: MessageContext) {
        if (active && settings.voiceDownloadEnabled === true && isSnowflake(context.currentUserId)
            && (currentUserId === undefined || context.currentUserId === currentUserId)) return voiceAttachment(context);
    }

    function savable(context: MessageContext) {
        const file = source(context);
        const account = context.currentUserId;
        if (!file || !isSnowflake(context.channelId) || context.channelId !== context.message?.channel_id
            || resolveSunbirdCommandAccount(ui, context) !== account || !hasVisibleMessageFlags(context.message.flags)
            || !isVisibleAttachment(file)) return;
        const { id, url, size } = file;
        const extension = /\.(ogg|opus)$/i.exec(file.filename)?.[1].toLowerCase();
        if (!extension || typeof size !== "number" || !Number.isSafeInteger(size) || size < minimumOggPageBytes || size > maxBytes) return;
        return { id, url, size, filename: "voice-message." + extension };
    }

    function notify(message: string) { try { ui.toast?.(message); } catch { } }

    async function save(context: MessageContext) {
        if (!offer || !fetch || !read || pending) return;
        const selected = savable(context);
        if (!selected) return;
        const { messageId, currentUserId: account, channelId } = context;
        if (!isSnowflake(account) || !isSnowflake(channelId)) return;
        const ticket = pending = {};
        const sameFile = (candidate: ReturnType<typeof savable>) => candidate?.id === selected.id && candidate.url === selected.url
            && candidate.size === selected.size && candidate.filename === selected.filename;
        const valid = () => {
            if (pending !== ticket || context.messageId !== messageId || context.currentUserId !== account || context.channelId !== channelId) return false;
            return sameFile(savable(context));
        };
        const cacheMatches = async () => {
            if (!valid()) return false;
            const rows = await read<CacheRow>(currentVoiceAttachment, account, logCacheKey(channelId, messageId), messageId, channelId, selected.id);
            if (!valid() || rows.length !== 1) return false;
            const { messageFlags, content_type, flags, ephemeral, is_spoiler, is_thumbnail, ...file } = rows[0];
            const attachment = { ...file, content_type: content_type ?? undefined, flags: flags ?? undefined,
                ephemeral: Boolean(ephemeral), is_spoiler: Boolean(is_spoiler), is_thumbnail: Boolean(is_thumbnail) };
            const message = { id: messageId, channel_id: channelId, flags: messageFlags, attachments: [attachment] };
            return sameFile(savable({ currentUserId: account, channelId, messageId, message }));
        };
        let bytes: Uint8Array | undefined;
        try {
            if (!await cacheMatches()) {
                if (valid()) notify("Ce message vocal a changé ou n’est plus disponible dans le cache actif.");
                return;
            }
            if (!valid()) return;
            const { status, body } = await fetch(selected.url, { maxBytes: selected.size });
            if (body instanceof Uint8Array) bytes = body;
            if (!valid()) return;
            if (status !== 200 || !bytes || bytes.byteLength !== selected.size || !isOggVoice(bytes)) {
                return notify("Impossible de lire le fichier audio complet dans son format attendu.");
            }
            if (!await cacheMatches()) {
                if (valid()) notify("Ce message vocal a changé ou n’est plus disponible dans le cache actif.");
                return;
            }
            if (!valid()) return;
            const result = await offer({ filename: selected.filename, data: bytes });
            if (!valid() || result === "cancelled") return;
            if (result === "saved") notify("Message vocal enregistré.");
            else if (result === "exists") notify("Ce fichier existe déjà. Choisis un autre nom.");
            else notify("Le sélecteur Sunbird n’a pas pu enregistrer ce message vocal.");
        } catch {
            if (valid()) notify("Impossible de télécharger le message vocal sélectionné.");
        } finally {
            bytes?.fill(0);
            if (pending === ticket) pending = undefined;
        }
    }

    const removeSave = offer && ui.addMessageAction({
        label: saveLabel,
        visible: context => Boolean(savable(context)),
        onPress(context) { void save(context); }
    });
    const removeBrowser = openUrl && ui.addMessageAction({
        label: "Ouvrir le vocal dans le navigateur",
        visible: context => !!source(context),
        onPress(context) {
            const file = source(context);
            if (!file) return;
            try { openUrl(file.url); }
            catch { notify("Impossible d’ouvrir le message vocal dans le navigateur."); }
        }
    });
    host.onAccountSwitch(userId => { currentUserId = userId; pending = undefined; });
    host.onUnload(() => {
        active = false;
        pending = undefined;
        removeSave?.();
        removeBrowser?.();
    });
    return {
        title: "Téléchargement des vocaux",
        description: "Enregistre le vocal sélectionné avec le sélecteur natif compatible ou ouvre son fichier dans le navigateur."
    };
}
