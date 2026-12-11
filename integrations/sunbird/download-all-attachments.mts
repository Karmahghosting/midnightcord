/*
 * Midnightcord port of Vencord DownloadAllAttachments.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { strToU8, Zip, ZipPassThrough } from "fflate";

import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment, originalUrl } from "./uncompressed-images.mjs";

type MessageAttachment = Attachment & { size: number; };
type MessageContext = {
    currentUserId: string | null;
    channelId: string | null;
    messageId: string;
    message?: { id: string; channel_id: string; flags?: number; attachments?: MessageAttachment[]; };
};
type Place = { currentUserId: string | null; channelId: string | null; guildId: string | null; };
type Selection = { account: string; channel: string; guild: string | null; message: string; };
type Candidate = { id: string; name: string; address: string; size: number; };
type CacheRow = Omit<MessageAttachment, "flags" | "ephemeral" | "is_spoiler" | "is_thumbnail"> & {
    messageFlags: number | null;
    flags: number | null;
    ephemeral: unknown;
    is_spoiler: unknown;
    is_thumbnail: unknown;
};
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";

interface Host {
    platform?: string;
    settings: { define(schema: { downloadAllAttachmentsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly downloadAllAttachmentsEnabled: boolean; }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ readonly status: number; readonly body: Uint8Array; }>;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; }): (() => void) | void;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        toast?(message: string): void;
    };
}

const title = "Enregistrer les pièces jointes en ZIP";
const maxBytes = 8 * 1024 * 1024;
const maxAttachments = 25;
const maxName = 120;
const maxUrl = 2048;
const zipChunkBytes = 256 * 1024;
const obfuscatedChannelFlag = 1 << 17;
const reservedName = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i;

// Inspect attachment metadata on the exact message in the foreground account's cache.
const cachedAttachmentsSql = `
WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))
        THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) END = ?1
), channel AS (
    SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM channels WHERE k = ?2
), canRead AS (
    SELECT 1 FROM channel WHERE CAST(json_extract(doc, '$.id') AS TEXT) = ?5
        AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'
            AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & ${obfuscatedChannelFlag}) = 0))
        AND ((?6 = '' AND json_extract(doc, '$.type') IN (1, 3) AND json_extract(doc, '$.guild_id') IS NULL)
          OR (?6 <> '' AND json_extract(doc, '$.type') IN (0, 2, 5, 10, 11, 12, 13, 15, 16)
            AND (json_type(doc, '$.guild_id') IS NULL OR CAST(json_extract(doc, '$.guild_id') AS TEXT) = ?6)))
), message AS (
    SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM messages WHERE k = ?3 AND EXISTS (SELECT 1 FROM owner) AND EXISTS (SELECT 1 FROM canRead)
)
SELECT CAST(json_extract(a.value, '$.id') AS TEXT) AS id,
    json_extract(a.value, '$.filename') AS filename, json_extract(a.value, '$.url') AS url,
    json_extract(a.value, '$.size') AS size, json_extract(a.value, '$.flags') AS flags,
    json_extract(a.value, '$.ephemeral') AS ephemeral, json_extract(a.value, '$.is_spoiler') AS is_spoiler,
    json_extract(a.value, '$.is_thumbnail') AS is_thumbnail, json_extract(doc, '$.flags') AS messageFlags
FROM message CROSS JOIN json_each(CASE WHEN json_type(doc, '$.attachments') = 'array'
    AND json_array_length(doc, '$.attachments') BETWEEN 1 AND ${maxAttachments} THEN json_extract(doc, '$.attachments') END) AS a
WHERE CAST(json_extract(doc, '$.id') AS TEXT) = ?4 AND CAST(json_extract(doc, '$.channel_id') AS TEXT) = ?5
    AND (json_type(doc, '$.guild_id') IS NULL OR CAST(json_extract(doc, '$.guild_id') AS TEXT) = ?6
        OR (?6 = '' AND json_type(doc, '$.guild_id') = 'null'))
    AND COALESCE(json_type(doc, '$.flags'), 'integer') = 'integer'
    AND COALESCE(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(json_type(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND a.type = 'object'
    AND COALESCE(json_type(a.value, '$.flags'), 'integer') = 'integer'
    AND LENGTH(json_extract(a.value, '$.filename')) BETWEEN 1 AND ${maxName}
    AND LENGTH(json_extract(a.value, '$.url')) BETWEEN 1 AND ${maxUrl}
ORDER BY CAST(a.key AS INTEGER)
LIMIT ${maxAttachments}`;

function candidate(attachment: MessageAttachment, channelId: string): Candidate | undefined {
    if (!isVisibleAttachment(attachment) || !Number.isSafeInteger(attachment.size) || attachment.size < 0) return;
    const name = attachment.filename;
    if (!name || name.length > maxName || name !== name.trim() || name.endsWith(".") || reservedName.test(name)
        || name.toLowerCase() === "__proto__" || /[<>:"|?*\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(name)) return;
    const address = originalUrl(attachment.url, channelId, attachment);
    if (address && address === attachment.url) return { id: attachment.id, name, address, size: attachment.size };
}

function candidates({ messageId, message, channelId }: MessageContext) {
    if (!isSnowflake(messageId) || !isSnowflake(channelId) || message?.id !== messageId || message.channel_id !== channelId
        || !hasVisibleMessageFlags(message.flags) || !Array.isArray(message.attachments)
        || !message.attachments.length || message.attachments.length > maxAttachments) return;
    const files: Candidate[] = [];
    const ids = new Set<string>();
    for (const attachment of message.attachments) {
        const file = candidate(attachment, channelId);
        if (!file || ids.has(file.id)) return;
        files.push(file);
        ids.add(file.id);
    }
    return files;
}

function sameFile(file: Candidate | undefined, expected: Candidate) {
    return file?.id === expected.id && file.name === expected.name && file.address === expected.address && file.size === expected.size;
}

function archiveNames(files: readonly Candidate[]) {
    const key = (name: string) => name.normalize("NFC").toUpperCase();
    const originals = new Set(files.map(({ name }) => key(name)));
    const used = new Set<string>();
    return files.map(({ name }) => {
        if (!used.has(key(name))) {
            used.add(key(name));
            return name;
        }
        const dot = name.lastIndexOf(".");
        const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
        let index = 1;
        let unique = `${stem}_${index}${ext}`;
        while (used.has(key(unique)) || originals.has(key(unique))) unique = `${stem}_${++index}${ext}`;
        used.add(key(unique));
        return unique;
    });
}

function archiveSize(files: readonly Candidate[], names: readonly string[]) {
    let total = 22;
    for (let index = 0; index < files.length; index++) {
        // A streamed STORE entry adds local (30), central (46) and descriptor (16) records.
        const overhead = 92 + 2 * strToU8(names[index]).byteLength;
        if (files[index].size > maxBytes - total - overhead) return;
        total += overhead + files[index].size;
    }
    return total;
}

export function registerDownloadAllAttachments(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores } = host;
    if ((host.platform !== undefined && host.platform !== "windows") || typeof ui.currentPlace !== "function"
        || typeof ui.addMessageAction !== "function" || typeof ui.offerFileDownload !== "function"
        || typeof stores?.sql !== "function" || typeof host.fetchBytes !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const offer = ui.offerFileDownload.bind(ui);
    const fetch = host.fetchBytes.bind(host);
    const sleep = host.sleep.bind(host);
    const read = stores.sql.bind(stores);
    let active = true;
    let account: string | null | undefined;
    let pending: object | undefined;
    const settings = host.settings.define({
        downloadAllAttachmentsEnabled: { type: "switch", title, default: defaults.enabled === true, onChange() { pending = undefined; } }
    });

    function select(context: MessageContext): Selection | undefined {
        const { currentUserId, channelId, messageId } = context;
        if (!active || !settings.downloadAllAttachmentsEnabled || !isSnowflake(currentUserId) || !isSnowflake(channelId)
            || !isSnowflake(messageId) || (account !== undefined && account !== currentUserId)) return;
        try {
            const foreground = place();
            if (foreground?.currentUserId !== currentUserId || foreground.channelId !== channelId
                || (foreground.guildId !== null && !isSnowflake(foreground.guildId))) return;
            return { account: currentUserId, channel: channelId, guild: foreground.guildId, message: messageId };
        } catch { }
    }

    function notify(message: string) { try { ui.toast?.(message); } catch { } }

    async function save(context: MessageContext) {
        if (pending) return;
        const selectedContext = select(context);
        const selectedFiles = candidates(context);
        if (!selectedContext || !selectedFiles) return;
        const selected = selectedContext;
        const files = selectedFiles;
        const names = archiveNames(files);
        const size = archiveSize(files, names);
        if (size === undefined) {
            notify("L’archive de ce message dépasse la limite de 8 Mio du sélecteur Sunbird.");
            return;
        }
        const job = pending = {};
        const valid = () => {
            const now = select(context);
            return pending === job && now?.account === selected.account && now.channel === selected.channel
                && now.guild === selected.guild && now.message === selected.message;
        };
        const channelKey = selected.channel.padStart(20, "0");
        const guildKey = (selected.guild ?? "").padStart(20, "0");
        const messageKey = `${channelKey}:${selected.message.padStart(20, "0")}`;

        async function cacheMatches() {
            if (!valid()) return false;
            const rows = await read<CacheRow>(cachedAttachmentsSql, selected.account, `${guildKey}:${channelKey}`, messageKey,
                selected.message, selected.channel, selected.guild ?? "");
            if (!valid() || rows.length !== files.length) return false;
            const visible = candidates(context);
            return visible?.length === files.length && files.every((file, index) => {
                const row = rows[index];
                if (!row || !hasVisibleMessageFlags(row.messageFlags ?? undefined) || !sameFile(visible[index], file)) return false;
                const cached = candidate({
                    id: row.id, filename: row.filename, url: row.url, size: row.size, flags: row.flags ?? undefined,
                    ephemeral: Boolean(row.ephemeral), is_spoiler: Boolean(row.is_spoiler), is_thumbnail: Boolean(row.is_thumbnail)
                }, selected.channel);
                return sameFile(cached, file);
            });
        }

        let body: Uint8Array | undefined;
        let archive: Uint8Array | undefined;
        const changed = "Les pièces jointes de ce message ont changé ou ne sont plus accessibles.";
        try {
            if (!await cacheMatches()) {
                if (valid()) notify(changed);
                return;
            }
            const data = archive = new Uint8Array(size);
            let written = 0;
            let complete = false;
            const zip = new Zip((error, chunk, final) => {
                if (error || written + chunk.length > data.length) throw new Error();
                data.set(chunk, written);
                written += chunk.length;
                complete = final;
            });
            for (let index = 0; index < files.length; index++) {
                if (!valid()) return;
                const file = files[index];
                const response = await fetch(file.address, { maxBytes: Math.max(1, file.size) });
                body = response.body instanceof Uint8Array ? response.body : undefined;
                if (!valid()) return;
                if (response.status !== 200 || !body || body.byteLength !== file.size) throw new Error();
                const entry = new ZipPassThrough(names[index]);
                zip.add(entry);
                if (body.byteLength === 0) entry.push(body, true);
                for (let offset = 0; offset < body.byteLength; offset += zipChunkBytes) {
                    if (offset > 0) {
                        await sleep(0);
                        if (!valid()) return;
                    }
                    const end = Math.min(offset + zipChunkBytes, body.byteLength);
                    entry.push(body.subarray(offset, end), end === body.byteLength);
                }
                body.fill(0);
                body = undefined;
                if (!await cacheMatches()) {
                    if (valid()) notify(changed);
                    return;
                }
            }
            zip.end();
            if (!complete || written !== size) throw new Error();
            if (!valid()) return;
            const result = await offer({ filename: `pieces-jointes-${selected.message}.zip`, data: archive });
            if (!valid() || result === "cancelled") return;
            if (result === "saved") notify("Archive des pièces jointes enregistrée.");
            else if (result === "exists") notify("Ce fichier existe déjà. Choisis un autre nom.");
            else notify("Impossible d’enregistrer l’archive avec le sélecteur Sunbird.");
        } catch {
            if (valid()) notify("Impossible de télécharger toutes les pièces jointes de ce message.");
        } finally {
            body?.fill(0);
            archive?.fill(0);
            if (pending === job) pending = undefined;
        }
    }

    const removeAction = ui.addMessageAction({
        label: title,
        visible: context => Boolean(select(context) && candidates(context)),
        onPress(context) { void save(context); }
    });
    host.onAccountSwitch(id => { account = isSnowflake(id) ? id : null; pending = undefined; });
    host.onUnload(() => { active = false; pending = undefined; try { removeAction?.(); } catch { } });
    return { title, description: "Enregistre ensemble les pièces jointes du message choisi dans une archive ZIP, jusqu’à 8 Mio." };
}
