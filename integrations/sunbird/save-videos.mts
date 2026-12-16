/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment, originalUrl } from "./uncompressed-images.mjs";

type VideoType = "mp4" | "webm";
type VideoAttachment = Attachment & { size: number; };
type ForwardOrigin = { channelId: string; messageId: string; };
type Message = {
    id: string;
    channel_id: string;
    flags?: number;
    attachments?: VideoAttachment[];
    message_reference?: { type?: number; channel_id?: string; message_id?: string; };
    message_snapshots?: { message?: { flags?: number; attachments?: VideoAttachment[]; }; }[];
};
type MessageContext = { currentUserId: string | null; channelId: string | null; messageId: string;
    message?: Message; };
type Place = { currentUserId: string | null; channelId: string | null; };
type Candidate = { id: string; filename: string; address: string; size: number; format: VideoType; origin?: ForwardOrigin; };
type CacheRow = Omit<VideoAttachment, "flags" | "ephemeral" | "is_spoiler" | "is_thumbnail"> & {
    messageFlags: number | null; snapshotFlags: number | null; flags: number | null;
    ephemeral: unknown; is_spoiler: unknown; is_thumbnail: unknown;
};
type DownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";

interface Host {
    platform?: string;
    settings: { define(schema: { saveVideosEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly saveVideosEnabled: boolean; }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ readonly status: number; readonly body: Uint8Array; }>;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; }): (() => void) | void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<DownloadResult>;
        toast?(message: string): void;
    };
}

const title = "Enregistrer une vidéo jointe";
const maxBytes = 8 * 1024 * 1024;
const maxAttachments = 25;

// Both paths read the same selected message row in the active account's cache.
const cachedMessageSql = `
WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))
        THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) END = ?1
), record AS (
    SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM messages WHERE k = ?2 AND EXISTS (SELECT 1 FROM owner)
), message AS (
    SELECT doc FROM record WHERE CAST(json_extract(doc, '$.id') AS TEXT) = ?3
        AND CAST(json_extract(doc, '$.channel_id') AS TEXT) = ?4
        AND COALESCE(json_type(doc, '$.flags'), 'integer') = 'integer'
        AND COALESCE(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
)`;

const exactAttachmentSql = `
SELECT CAST(json_extract(attachment, '$.id') AS TEXT) AS id,
    json_extract(attachment, '$.filename') AS filename, json_extract(attachment, '$.url') AS url,
    json_extract(attachment, '$.content_type') AS content_type, json_extract(attachment, '$.size') AS size,
    json_extract(attachment, '$.ephemeral') AS ephemeral, json_extract(attachment, '$.is_spoiler') AS is_spoiler,
    json_extract(attachment, '$.is_thumbnail') AS is_thumbnail, json_extract(attachment, '$.flags') AS flags,
    json_extract(doc, '$.flags') AS messageFlags, snapshotFlags
FROM candidates WHERE CAST(json_extract(attachment, '$.id') AS TEXT) = ?5
    AND COALESCE(json_type(attachment, '$.flags'), 'integer') = 'integer'
LIMIT 2`;

const cachedAttachmentSql = `${cachedMessageSql}, candidates AS (
    SELECT doc, NULL AS snapshotFlags, CASE WHEN a.type = 'object' THEN a.value END AS attachment
    FROM message CROSS JOIN json_each(CASE WHEN json_type(doc, '$.attachments') = 'array'
        AND json_array_length(doc, '$.attachments') <= ${maxAttachments} THEN json_extract(doc, '$.attachments') END) AS a
    WHERE CAST(a.key AS INTEGER) < ${maxAttachments}
)
${exactAttachmentSql}`;

const cachedForwardedAttachmentSql = `${cachedMessageSql}, forwarded AS (
    SELECT doc, json_extract(doc, '$.message_snapshots[0].message') AS snapshot FROM message
    WHERE json_type(doc, '$.message_reference.type') = 'integer' AND json_extract(doc, '$.message_reference.type') = 1
        AND json_extract(doc, '$.message_reference.channel_id') = ?6 AND json_extract(doc, '$.message_reference.message_id') = ?7
        AND json_type(doc, '$.message_snapshots') = 'array' AND json_array_length(doc, '$.message_snapshots') = 1
        AND json_type(doc, '$.message_snapshots[0].message') = 'object'
), candidates AS (
    SELECT doc, json_extract(snapshot, '$.flags') AS snapshotFlags,
        CASE WHEN a.type = 'object' THEN a.value END AS attachment
    FROM forwarded CROSS JOIN json_each(CASE WHEN json_type(snapshot, '$.attachments') = 'array'
        AND json_array_length(snapshot, '$.attachments') <= ${maxAttachments} THEN json_extract(snapshot, '$.attachments') END) AS a
    WHERE CAST(a.key AS INTEGER) < ${maxAttachments}
        AND json_type(snapshot, '$.flags') = 'integer'
        AND COALESCE(json_type(snapshot, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(snapshot, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(json_type(snapshot, '$.redacted'), 'null') IN ('null', 'false')
)
${exactAttachmentSql}`;

function videoFrom(attachment: VideoAttachment, channelId: string, origin?: ForwardOrigin): Candidate | undefined {
    if (!isVisibleAttachment(attachment) || attachment.filename.length > 120 || attachment.filename !== attachment.filename.trim()
        || /[<>:"|?*\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(attachment.filename)
        || /^(?:\.|(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\.)/i.test(attachment.filename)
        || !Number.isSafeInteger(attachment.size) || attachment.size < 1 || attachment.size > maxBytes) return;
    const format = /\.(mp4|webm)(?![\s\S])/i.exec(attachment.filename)?.[1].toLowerCase() as VideoType | undefined;
    if (!format || attachment.content_type !== `video/${format}`) return;
    const address = originalUrl(attachment.url, origin?.channelId ?? channelId, attachment);
    // originalUrl accepts either a complete Discord signature or an unsigned URL.
    // A snapshot must carry the signed URL Discord included with the forwarded attachment.
    if (!address || address !== attachment.url || (origin && !address.includes("?"))) return;
    return { id: attachment.id, filename: attachment.filename, address, size: attachment.size, format, origin };
}

function isSameVideo(left: Candidate, right: Candidate) {
    return left.id === right.id && left.address === right.address && left.size === right.size
        && left.format === right.format && left.filename === right.filename
        && left.origin?.channelId === right.origin?.channelId && left.origin?.messageId === right.origin?.messageId;
}

function matchesVideoHeader(bytes: Uint8Array, format: VideoType) {
    if (format === "mp4") {
        if (bytes.length < 16 || bytes[4] !== 0x66 || bytes[5] !== 0x74 || bytes[6] !== 0x79 || bytes[7] !== 0x70) return false;
        const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
        return length >= 16 && length <= bytes.length;
    }
    if (bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) return false;
    const docType = [0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]; // EBML DocType = "webm".
    for (let offset = 5, end = Math.min(256, bytes.length - docType.length); offset <= end; offset++) {
        if (docType.every((byte, index) => bytes[offset + index] === byte)) return true;
    }
    return false;
}

function attachmentVideos(attachments: VideoAttachment[] | undefined, channelId: string, origin?: ForwardOrigin) {
    if (!Array.isArray(attachments) || attachments.length > maxAttachments) return [];
    return attachments.flatMap(attachment => {
        const video = videoFrom(attachment, channelId, origin);
        if (video && attachments.filter(other => other?.id === video.id).length === 1) return [video];
        return [];
    });
}

function videos({ messageId, message, channelId }: MessageContext) {
    if (!isSnowflake(messageId) || !isSnowflake(channelId) || message?.id !== messageId || message.channel_id !== channelId
        || !hasVisibleMessageFlags(message.flags)) return [];
    const direct = attachmentVideos(message.attachments, channelId);
    const reference = message.message_reference;
    const snapshots = message.message_snapshots;
    if (reference?.type !== 1 || !isSnowflake(reference.channel_id) || !isSnowflake(reference.message_id)
        || reference.message_id === messageId || !Array.isArray(snapshots) || snapshots.length !== 1) return direct;
    const snapshot = snapshots[0]?.message;
    if (typeof snapshot?.flags !== "number" || !hasVisibleMessageFlags(snapshot.flags)) return direct;
    const origin = { channelId: reference.channel_id, messageId: reference.message_id };
    return [...direct, ...attachmentVideos(snapshot.attachments, channelId, origin)];
}

export function registerSaveVideos(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores } = host;
    if ((host.platform !== undefined && host.platform !== "windows") || typeof ui.currentPlace !== "function"
        || typeof ui.addMessageAction !== "function" || typeof ui.choose !== "function" || typeof ui.offerFileDownload !== "function"
        || typeof stores?.sql !== "function" || typeof host.fetchBytes !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const choose = ui.choose.bind(ui);
    const offer = ui.offerFileDownload.bind(ui);
    const fetch = host.fetchBytes.bind(host);
    const read = stores.sql.bind(stores);
    let active = true;
    let account: string | null | undefined;
    let pending: object | undefined;
    const settings = host.settings.define({
        saveVideosEnabled: { type: "switch", title, default: defaults.enabled === true, onChange() { pending = undefined; } }
    });

    function current(context: MessageContext) {
        const id = context.currentUserId;
        if (!active || !settings.saveVideosEnabled || !isSnowflake(id) || !isSnowflake(context.channelId)
            || (account !== undefined && account !== id)) return false;
        try {
            const currentPlace = place();
            return currentPlace?.currentUserId === id && currentPlace.channelId === context.channelId;
        } catch { return false; }
    }

    function notify(message: string) { try { ui.toast?.(message); } catch { } }

    async function save(context: MessageContext) {
        if (pending || !current(context)) return;
        const { messageId, channelId, currentUserId } = context;
        if (!isSnowflake(channelId) || !isSnowflake(messageId) || !isSnowflake(currentUserId)) return;
        const selected = { messageId, channelId, accountId: currentUserId };
        const offered = videos(context);
        if (!offered.length) return;
        const ticket = pending = {};
        const valid = () => pending === ticket && current(context) && context.messageId === messageId
            && context.channelId === channelId && context.currentUserId === currentUserId;
        const key = `${channelId.padStart(20, "0")}:${messageId.padStart(20, "0")}`;

        async function cacheMatches(video: Candidate) {
            if (!valid()) return false;
            const args = [selected.accountId, key, selected.messageId, selected.channelId, video.id];
            const rows = video.origin
                ? await read<CacheRow>(cachedForwardedAttachmentSql, ...args, video.origin.channelId, video.origin.messageId)
                : await read<CacheRow>(cachedAttachmentSql, ...args);
            if (!valid() || rows.length !== 1 || !videos(context).some(item => isSameVideo(item, video))) return false;
            const [row] = rows;
            if (!hasVisibleMessageFlags(row.messageFlags ?? undefined)
                || (video.origin && (row.snapshotFlags == null || !hasVisibleMessageFlags(row.snapshotFlags)))) return false;
            const original = videoFrom({ id: row.id, filename: row.filename, url: row.url, size: row.size,
                content_type: row.content_type, flags: row.flags ?? undefined, ephemeral: Boolean(row.ephemeral),
                is_spoiler: Boolean(row.is_spoiler), is_thumbnail: Boolean(row.is_thumbnail) }, selected.channelId, video.origin);
            return original !== undefined && isSameVideo(original, video);
        }

        let bytes: Uint8Array | undefined;
        try {
            const index = await choose({
                title,
                options: [...offered.map(video => `${video.filename} · ${Math.ceil(video.size / 1024)} Kio${video.origin ? " · Transférée" : ""}`), "Annuler"]
            });
            const video = Number.isSafeInteger(index) ? offered[index] : undefined;
            if (!video || !valid()) return;
            if (!await cacheMatches(video)) {
                if (valid()) notify("La pièce jointe a changé ou n’est plus disponible dans le cache actif.");
                return;
            }
            const { status, body } = await fetch(video.address, { maxBytes: video.size });
            if (body instanceof Uint8Array) bytes = body;
            if (!valid()) return;
            if (status !== 200 || !bytes || bytes.byteLength !== video.size || !matchesVideoHeader(bytes, video.format)) {
                notify("Impossible de lire la vidéo complète dans son format attendu.");
                return;
            }
            if (!await cacheMatches(video)) {
                if (valid()) notify("La pièce jointe a changé ou n’est plus disponible dans le cache actif.");
                return;
            }
            if (!valid()) return;
            const result = await offer({ filename: video.filename, data: bytes });
            if (!valid() || result === "cancelled") return;
            if (result === "saved") notify("Vidéo enregistrée.");
            else if (result === "exists") notify("Ce fichier existe déjà. Choisis un autre nom.");
            else notify("Impossible d’enregistrer la vidéo avec le sélecteur Sunbird.");
        } catch {
            if (valid()) notify("Impossible de télécharger la pièce jointe sélectionnée.");
        } finally {
            bytes?.fill(0);
            if (pending === ticket) pending = undefined;
        }
    }

    const removeAction = ui.addMessageAction({ label: title, visible: context => current(context) && videos(context).length > 0,
        onPress(context) { void save(context); } });
    host.onAccountSwitch(id => { account = isSnowflake(id) ? id : null; pending = undefined; });
    host.onUnload(() => { active = false; pending = undefined; removeAction?.(); });
    return { title, description: "Enregistre une vidéo MP4 ou WebM d’un message ou d’un transfert, jusqu’à 8 Mio." };
}
