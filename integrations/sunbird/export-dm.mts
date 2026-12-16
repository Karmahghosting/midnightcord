/* SPDX-License-Identifier: GPL-3.0-or-later */

import { formatSunbirdExportDmAttachments, formatSunbirdExportDmExtra, formatSunbirdExportDmMetadata, formatSunbirdExportDmReply, isSunbirdExportDmExtraFormat, sunbirdExportDmExtraChoices,
    type SunbirdExportDmAttachment, type SunbirdExportDmExtraFormat, type SunbirdExportDmReaction, type SunbirdExportDmRow } from "./export-dm-formats.mts";
import { logCacheDocument, logScopeArgs, nonVisibleLogMessageFlags, verifiedPrivateLogChannel, verifyMessageLogScope } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mjs";
import { isVisibleAttachment } from "./uncompressed-images.mjs";

type Place = { channelId?: string | null; guildId?: string | null; currentUserId?: string | null; };
type Selection = { channel: string; account: string; };
type CacheRow = {
    id?: unknown; channel?: unknown; author?: unknown; content?: unknown; attachments?: unknown;
    reactions?: unknown; editedAt?: unknown; pinned?: unknown; replyId?: unknown;
};
type ExportCandidate = SunbirdExportDmRow & { replyId?: string; };
type DiscordMessage = Record<string, unknown> & { id: string; channel_id: string; };
type DiscordResponse = { ok: boolean; status: number; text(): string; };
type ExportSource = "local-cache" | "discord-history";
type ExtraFields = { attachments: boolean; reactions: boolean; messageDetails: boolean; replies: boolean; };
type Format = "txt" | "json" | SunbirdExportDmExtraFormat;
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Context = { currentUserId: string | null; channelId: string | null; options?: { format?: unknown; }; reply(text: string): void; };
type Report = (text: string) => void;
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
interface Host {
    platform?: string;
    settings: { define(schema: {
        exportDmEnabled: Switch;
        exportDmAttachmentInfo: Switch;
        exportDmReactions: Switch;
        exportDmMessageDetails: Switch;
        exportDmReplyContext: Switch;
        exportDmOpen?: { type: "button"; title: string; onPress(): void; };
        exportDmHistoryOpen?: { type: "button"; title: string; onPress(): void; };
        exportDmHeaderButton?: Switch;
    }): {
        readonly exportDmEnabled: boolean; readonly exportDmAttachmentInfo: boolean; readonly exportDmHeaderButton?: boolean;
        readonly exportDmReactions: boolean; readonly exportDmMessageDetails: boolean; readonly exportDmReplyContext: boolean;
    }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    discord?: { getForForeground?(account: string, path: string): Promise<DiscordResponse>; };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    commands?: { register(command: {
        name: string; description: string;
        options: { name: string; description: string; type: "text"; choices: { name: string; value: Format; }[]; }[];
        execute(args: string, context: Context): Promise<void>;
    }): (() => void) | void; };
    ui: {
        currentPlace?(): Place;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        addHeaderButton?(options: { label: string; icon: string; onPress(): void; }): () => void;
        toast?(text: string): void;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
    };
}

const title = "Exporter le DM en cache";
const historyTitle = "Exporter l’historique Discord du DM";
const formatChoices = [
    { name: "Texte", value: "txt" }, { name: "JSON", value: "json" }, ...sunbirdExportDmExtraChoices
] satisfies { name: string; value: Format; }[];
const rowLimit = 100;
const historyBatch = 500;
const discordBodyLimit = 2 * 1024 * 1024;
const contentLimit = 4000;
const attachmentLimit = 10;
const filenameLimit = 120;
const reactionLimit = 32;
const reactionNameLimit = 64;
const detailsFlags = { attachments: 1, reactions: 2, messageDetails: 4, replies: 8 };
const replyExcerptLimit = 160;
const byteLimit = 2 * 1024 * 1024;
const historyByteLimit = 8 * 1024 * 1024;
const discordEpochMs = 1_420_070_400_000;
const attachmentLink = /https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(?:ephemeral-)?attachments\//i;
const namedEmoji = /^[A-Za-z0-9_]{2,32}(?![\s\S])/u;
const unicodeEmoji = /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Emoji_Modifier}|\p{Extended_Pictographic}[\uFE0E\uFE0F\p{Emoji_Modifier}]*(?:\u200D\p{Extended_Pictographic}[\uFE0E\uFE0F\p{Emoji_Modifier}]*)*[\u{E0020}-\u{E007F}]*)(?![\s\S])/u;
const isoTimestamp = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})(?![\s\S])/u;

// Match the exact foreground account and zero-guild channel row first. The indexed key
// range contains only the currently open DM, and the candidate rows are bounded before projection.
const cachedDmSql = verifiedPrivateLogChannel + `, recent AS (
    SELECT k, ${logCacheDocument} AS doc
    FROM messages
    WHERE k >= ?5 || ':' AND k < ?5 || ';'
        AND LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*'
        AND EXISTS (SELECT 1 FROM scope)
    ORDER BY k DESC LIMIT ${rowLimit}
)
SELECT LTRIM(SUBSTR(k, 22), '0') AS id,
    CAST(json_extract(doc, '$.channel_id') AS TEXT) AS channel,
    SUBSTR(COALESCE(json_extract(doc, '$.author.global_name'), json_extract(doc, '$.author.username')), 1, 80) AS author,
    json_extract(doc, '$.content') AS content,
    CASE WHEN (CAST(?6 AS INTEGER) & ${detailsFlags.attachments}) <> 0 AND json_type(doc, '$.attachments') = 'array'
        AND json_array_length(doc, '$.attachments') BETWEEN 1 AND ${attachmentLimit}
        THEN (SELECT json_group_array(json_object(
            'id', CASE WHEN json_type(file.value, '$.id') = 'text' AND LENGTH(json_extract(file.value, '$.id')) BETWEEN 17 AND 20
                THEN json_extract(file.value, '$.id') END,
            'name', CASE WHEN json_type(file.value, '$.filename') = 'text'
                AND LENGTH(CAST(json_extract(file.value, '$.filename') AS BLOB)) <= ${filenameLimit * 4}
                THEN json_extract(file.value, '$.filename') END,
            'size', CASE WHEN json_type(file.value, '$.size') = 'integer' THEN json_extract(file.value, '$.size') END,
            'flags', CASE COALESCE(json_type(file.value, '$.flags'), 'null')
                WHEN 'null' THEN NULL WHEN 'integer' THEN json_extract(file.value, '$.flags') ELSE -1 END,
            'private', CASE WHEN COALESCE(json_type(file.value, '$.ephemeral'), 'false') NOT IN ('null', 'false')
                OR COALESCE(json_type(file.value, '$.is_spoiler'), 'false') NOT IN ('null', 'false')
                OR COALESCE(json_type(file.value, '$.spoiler'), 'false') NOT IN ('null', 'false')
                OR COALESCE(json_type(file.value, '$.is_thumbnail'), 'false') NOT IN ('null', 'false') THEN 1 ELSE 0 END
        )) FROM json_each(json_extract(doc, '$.attachments')) AS file WHERE file.type = 'object')
    END AS attachments,
    CASE WHEN (CAST(?6 AS INTEGER) & ${detailsFlags.reactions}) <> 0 AND json_type(doc, '$.reactions') = 'array'
        AND json_array_length(doc, '$.reactions') BETWEEN 1 AND ${reactionLimit}
        THEN (SELECT json_group_array(json_object(
            'custom', CASE WHEN COALESCE(json_type(reaction.value, '$.emoji.id'), 'null') = 'null' THEN 0 ELSE 1 END,
            'id', CASE WHEN json_type(reaction.value, '$.emoji.id') = 'text'
                AND LENGTH(json_extract(reaction.value, '$.emoji.id')) BETWEEN 17 AND 20 THEN json_extract(reaction.value, '$.emoji.id') END,
            'name', CASE WHEN json_type(reaction.value, '$.emoji.name') = 'text'
                AND LENGTH(CAST(json_extract(reaction.value, '$.emoji.name') AS BLOB)) <= ${reactionNameLimit * 4}
                THEN json_extract(reaction.value, '$.emoji.name') END,
            'count', CASE WHEN json_type(reaction.value, '$.count') = 'integer' THEN json_extract(reaction.value, '$.count') END
        )) FROM json_each(json_extract(doc, '$.reactions')) AS reaction
            WHERE reaction.type = 'object' AND json_type(reaction.value, '$.emoji') = 'object')
    END AS reactions,
    CASE WHEN (CAST(?6 AS INTEGER) & ${detailsFlags.messageDetails}) <> 0 AND json_type(doc, '$.edited_timestamp') = 'text'
        AND LENGTH(CAST(json_extract(doc, '$.edited_timestamp') AS BLOB)) BETWEEN 20 AND 32 THEN json_extract(doc, '$.edited_timestamp') END AS editedAt,
    CASE WHEN (CAST(?6 AS INTEGER) & ${detailsFlags.messageDetails}) <> 0 AND json_type(doc, '$.pinned') IN ('true', 'false')
        THEN json_extract(doc, '$.pinned') END AS pinned,
    CASE WHEN (CAST(?6 AS INTEGER) & ${detailsFlags.replies}) <> 0 AND json_extract(doc, '$.type') = 19
        AND json_type(doc, '$.message_reference') = 'object'
        AND (json_type(doc, '$.message_reference.type') IS NULL OR (json_type(doc, '$.message_reference.type') = 'integer'
            AND json_extract(doc, '$.message_reference.type') = 0))
        AND (json_type(doc, '$.message_reference.channel_id') IS NULL OR (json_type(doc, '$.message_reference.channel_id') = 'text'
            AND json_extract(doc, '$.message_reference.channel_id') = ?3))
        AND COALESCE(json_type(doc, '$.message_reference.guild_id'), 'null') = 'null'
        AND json_type(doc, '$.message_reference.message_id') = 'text'
        AND LENGTH(CAST(json_extract(doc, '$.message_reference.message_id') AS BLOB)) BETWEEN 17 AND 20
        THEN json_extract(doc, '$.message_reference.message_id') END AS replyId
FROM recent
WHERE CAST(json_extract(doc, '$.id') AS TEXT) = LTRIM(SUBSTR(k, 22), '0')
    AND CAST(json_extract(doc, '$.channel_id') AS TEXT) = ?3
    AND (json_type(doc, '$.guild_id') IS NULL OR json_type(doc, '$.guild_id') = 'null')
    AND (json_type(doc, '$.channel_type') IS NULL OR json_extract(doc, '$.channel_type') IN (1, 3))
    AND json_type(doc, '$.type') = 'integer' AND json_extract(doc, '$.type') IN (0, 19)
    AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'
        AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
    AND COALESCE(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(json_type(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(json_type(doc, '$.ephemeral'), 'null') IN ('null', 'false')
    AND json_type(doc, '$.content') = 'text' AND LENGTH(json_extract(doc, '$.content')) BETWEEN 0 AND ${contentLimit}
    AND LENGTH(CAST(json_extract(doc, '$.content') AS BLOB)) <= ${contentLimit * 4}
    AND INSTR(json_extract(doc, '$.content'), CHAR(0)) = 0
ORDER BY k DESC`;

function cleanText(text: string) {
    return text.replace(/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/gu, char => char === "\n" || char === "\t" ? char : " ").trim();
}

function safeText(value: string) {
    const text = cleanText(value);
    if (text.includes("||")) return "[message contenant un spoiler masqué]";
    const detected = inspectSecretText(text);
    if (attachmentLink.test(text) || detected === "tooLong" || detected.length) return "[message contenant une donnée sensible masquée]";
    return text;
}

function readAttachments(value: unknown): SunbirdExportDmAttachment[] {
    if (typeof value !== "string" || value.length > attachmentLimit * (filenameLimit * 6 + 128)) return [];
    try {
        const rows: unknown = JSON.parse(value);
        if (!Array.isArray(rows) || rows.length > attachmentLimit) return [];
        const files = new Map<string, SunbirdExportDmAttachment>();
        for (const value of rows as unknown[]) {
            if (!value || typeof value !== "object" || Array.isArray(value)) continue;
            const row = value as Record<string, unknown>;
            if (row.private !== 0 || !isSnowflake(row.id) || typeof row.name !== "string"
                || !row.name || row.name.length > filenameLimit || cleanText(row.name) !== row.name || /\p{Cf}/u.test(row.name)
                || typeof row.size !== "number" || !Number.isSafeInteger(row.size) || row.size < 0
                || (row.flags != null && typeof row.flags !== "number") || files.has(row.id)) continue;
            if (!isVisibleAttachment({ id: row.id, filename: row.name, flags: row.flags ?? undefined }) || safeText(row.name) !== row.name) continue;
            files.set(row.id, { filename: row.name, size: row.size });
        }
        return [...files.values()];
    } catch { return []; }
}

function readReactions(value: unknown): SunbirdExportDmReaction[] {
    if (typeof value !== "string" || value.length > reactionLimit * (reactionNameLimit * 6 + 128)) return [];
    try {
        const rows: unknown = JSON.parse(value);
        if (!Array.isArray(rows) || rows.length > reactionLimit) return [];
        const reactions = new Map<string, SunbirdExportDmReaction>();
        for (const value of rows as unknown[]) {
            if (!value || typeof value !== "object" || Array.isArray(value)) continue;
            const { name, id, count, custom } = value as Record<string, unknown>;
            if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > 0x7fffffff) continue;
            if (custom === 1 && isSnowflake(id) && !reactions.has(id)) {
                const emoji = typeof name === "string" && namedEmoji.test(name) && safeText(name) === name ? name : id;
                reactions.set(id, { emoji, count });
            } else if (custom === 0 && typeof name === "string" && name.length <= reactionNameLimit && unicodeEmoji.test(name) && !reactions.has(name)) {
                reactions.set(name, { emoji: name, count });
            }
        }
        return [...reactions.values()];
    } catch { return []; }
}

function editedTimestamp(value: unknown, created: Date) {
    if (typeof value !== "string" || value.length > 32) return;
    const iso = isoTimestamp.exec(value);
    if (!iso) return;
    const [year, month, day, hours, minutes, seconds] = iso.slice(1, 7).map(Number);
    if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()
        || hours > 23 || minutes > 59 || seconds > 59) return;
    const millis = (iso[7] ?? "").padEnd(3, "0").slice(0, 3);
    const edited = new Date(`${value.slice(0, 19)}.${millis}${iso[8]}`);
    return Number.isFinite(edited.getTime()) && edited >= created ? edited.toISOString() : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function compareSnowflakes(left: string, right: string) {
    return left.length - right.length || (left === right ? 0 : left < right ? -1 : 1);
}

function decodeDiscordPage(body: string, channel: string, before: string | undefined): DiscordMessage[] {
    if (typeof body !== "string" || body.length > discordBodyLimit) throw new Error("Page Discord trop volumineuse.");
    const parsed: unknown = JSON.parse(body);
    if (!Array.isArray(parsed) || parsed.length > rowLimit) throw new Error("Liste Discord invalide.");
    const page: DiscordMessage[] = [];
    for (const value of parsed as unknown[]) {
        const row = object(value);
        if (!row || row.channel_id !== channel || !isSnowflake(row.id) || (before && compareSnowflakes(row.id, before) >= 0)) {
            throw new Error("L’historique Discord reçu est incohérent.");
        }
        before = row.id;
        page.push({ ...row, id: row.id, channel_id: channel });
    }
    return page;
}

function projectedList(value: unknown, limit: number, project: (row: Record<string, unknown>) => unknown) {
    if (!Array.isArray(value) || value.length > limit) return;
    return JSON.stringify((value as unknown[]).map(object).flatMap(row => {
        if (!row) return [];
        return [project(row)];
    }));
}

function remoteReplyId(message: DiscordMessage) {
    if (message.type !== 19) return;
    const reference = object(message.message_reference);
    if (reference && (reference.type === undefined || reference.type === 0)
        && (reference.channel_id === undefined || reference.channel_id === message.channel_id)
        && reference.guild_id == null && isSnowflake(reference.message_id)) return reference.message_id;
}

function remoteCacheRow(message: DiscordMessage, fields: ExtraFields): CacheRow | undefined {
    const { flags, pinned, content } = message;
    if (message.guild_id != null || (message.channel_type != null && message.channel_type !== 1 && message.channel_type !== 3)
        || (message.type !== 0 && message.type !== 19)
        || (flags != null && (typeof flags !== "number" || !Number.isInteger(flags)
            || flags < 0 || flags > 0xffffffff || (flags & nonVisibleLogMessageFlags) !== 0))
        || message.deleted_at != null || [message.deleted, message.redacted, message.ephemeral].some(flag => flag != null && flag !== false)
        || typeof content !== "string" || content.length > contentLimit * 2 || content.includes("\0")) return;
    const author = object(message.author);
    const attachments = fields.attachments && projectedList(message.attachments, attachmentLimit, file => ({
        id: isSnowflake(file.id) ? file.id : undefined,
        name: typeof file.filename === "string" && file.filename.length <= filenameLimit ? file.filename : undefined,
        size: typeof file.size === "number" ? file.size : undefined,
        flags: file.flags == null || typeof file.flags === "number" ? file.flags : -1,
        private: [file.ephemeral, file.is_spoiler, file.spoiler, file.is_thumbnail].some(flag => flag != null && flag !== false) ? 1 : 0
    }));
    const reactions = fields.reactions && projectedList(message.reactions, reactionLimit, reaction => {
        const emoji = object(reaction.emoji);
        if (!emoji) return {};
        return {
            custom: emoji.id == null ? 0 : 1,
            id: isSnowflake(emoji.id) ? emoji.id : undefined,
            name: typeof emoji.name === "string" && emoji.name.length <= reactionNameLimit ? emoji.name : undefined,
            count: typeof reaction.count === "number" ? reaction.count : undefined
        };
    });
    return {
        id: message.id, channel: message.channel_id, author: author?.global_name ?? author?.username,
        content, attachments, reactions, editedAt: fields.messageDetails ? message.edited_timestamp : undefined,
        pinned: fields.messageDetails && typeof pinned === "boolean" ? Number(pinned) : undefined,
        replyId: fields.replies ? remoteReplyId(message) : undefined
    };
}

function exportRows(rows: CacheRow[], channel: string, fields: ExtraFields): ExportCandidate[] {
    const messages = new Map<string, ExportCandidate>();
    for (const row of rows.slice(0, rowLimit)) {
        if (!isSnowflake(row?.id) || row.channel !== channel || typeof row.content !== "string" || row.content.length > contentLimit * 2
            || messages.has(row.id)) continue;
        const content = safeText(row.content);
        const visible = content === cleanText(row.content);
        const attachments = fields.attachments && visible ? readAttachments(row.attachments) : [];
        if (!content && !attachments.length) continue;
        const date = new Date(Number(BigInt(row.id) >> 22n) + discordEpochMs);
        const reactions = fields.reactions && visible ? readReactions(row.reactions) : [];
        const editedAt = fields.messageDetails && visible ? editedTimestamp(row.editedAt, date) : undefined;
        const pinned = fields.messageDetails && visible && (row.pinned === 0 || row.pinned === 1) ? row.pinned === 1 : undefined;
        const replyId = fields.replies && visible && isSnowflake(row.replyId) && compareSnowflakes(row.replyId, row.id) < 0 ? row.replyId : undefined;
        const author = typeof row.author === "string" && row.author.length <= 160
            ? safeText(row.author).replace(/\s+/gu, " ") : "";
        messages.set(row.id, {
            id: row.id, timestamp: date.toISOString(), author: author || "Auteur Discord", content,
            ...(attachments.length && { attachments }), ...(reactions.length && { reactions }),
            ...(editedAt !== undefined && { editedAt }), ...(pinned !== undefined && { pinned }), ...(replyId && { replyId })
        });
    }
    return [...messages.values()].sort((left, right) => compareSnowflakes(left.id, right.id));
}

function resolveExportReplies(rows: readonly ExportCandidate[]): SunbirdExportDmRow[] {
    const byId = new Map(rows.map(row => [row.id, row]));
    return rows.map(({ replyId, ...row }) => {
        const parent = replyId ? byId.get(replyId) : undefined;
        if (!parent) return row;
        const characters = Array.from(parent.content.replace(/\s+/gu, " "));
        const content = characters.length > replyExcerptLimit ? characters.slice(0, replyExcerptLimit - 1).join("") + "…" : characters.join("");
        return { ...row, referencedMessage: { id: parent.id, authorName: parent.author, content } };
    });
}

function encodeUtf8(text: string, limit: number) {
    const encoded = encodeURIComponent(text);
    const bytes = new Uint8Array(Math.min(encoded.length, limit));
    let length = 0;
    for (let cursor = 0; cursor < encoded.length; cursor++) {
        if (length === limit) return;
        if (encoded[cursor] === "%") {
            bytes[length++] = parseInt(encoded.slice(cursor + 1, cursor + 3), 16);
            cursor += 2;
        } else bytes[length++] = encoded.charCodeAt(cursor);
    }
    return bytes.subarray(0, length);
}

function formatExport(messages: SunbirdExportDmRow[], format: Format, channelId: string, timestamp: string, source: ExportSource) {
    if (format === "json") return JSON.stringify({ version: 1, channelId, source, exportedAt: timestamp, messages }, null, 2) + "\n";
    const heading = "Export de messages privés " + (source === "local-cache" ? "en cache" : "depuis Discord");
    if (format !== "txt") return formatSunbirdExportDmExtra(messages, format, timestamp, heading);
    return [`${heading} · ${timestamp}`, ...messages.map(row => {
        const { timestamp, author, content, attachments, referencedMessage } = row;
        const body = [formatSunbirdExportDmReply(referencedMessage), content, formatSunbirdExportDmAttachments(attachments),
            formatSunbirdExportDmMetadata(row)].filter(Boolean).join("\n");
        return `[${timestamp}] ${author}\n  ${body.replaceAll("\n", "\n  ")}`;
    })].join("\n\n") + "\n";
}

export function registerExportDm(host: Host, defaults: { enabled?: boolean; includeReactions?: boolean; includeMessageDetails?: boolean; } = {}, now = Date.now) {
    const { ui, stores, commands, discord } = host;
    if ((host.platform !== undefined && host.platform !== "windows") || typeof ui.currentPlace !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.offerFileDownload !== "function" || typeof stores?.sql !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const nativeChoose = typeof ui.toast === "function" && typeof ui.choose === "function" ? ui.choose.bind(ui) : undefined;
    const addHeader = nativeChoose && typeof ui.addHeaderButton === "function" ? ui.addHeaderButton.bind(ui) : undefined;
    const getHistory = nativeChoose && typeof discord?.getForForeground === "function" ? discord.getForForeground.bind(discord) : undefined;
    const registerCommand = typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    if (!nativeChoose && !registerCommand) return;
    const place = ui.currentPlace.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const offer = ui.offerFileDownload.bind(ui);
    const read = stores.sql.bind(stores);
    let active = true;
    let account: string | null | undefined;
    let header: (() => void) | undefined;
    let pending = false;
    let revision = 0;
    const settings = host.settings.define({
        exportDmEnabled: {
            type: "switch", title, default: defaults.enabled === true,
            onChange() { revision++; refresh(); }
        },
        exportDmAttachmentInfo: {
            type: "switch", title: "Inclure les noms et tailles des pièces jointes dans les exports DM", default: false,
            onChange() { revision++; }
        },
        exportDmReactions: {
            type: "switch", title: "Inclure les totaux de réactions dans les exports DM", default: defaults.includeReactions === true,
            onChange() { revision++; }
        },
        exportDmMessageDetails: {
            type: "switch", title: "Inclure les dates de modification et l’état d’épinglage dans les exports DM", default: defaults.includeMessageDetails === true,
            onChange() { revision++; }
        },
        exportDmReplyContext: {
            type: "switch", title: "Inclure le contexte des réponses dans les exports DM", default: false,
            onChange() { revision++; }
        },
        ...(nativeChoose && { exportDmOpen: { type: "button", title: "Choisir un format d’export DM", onPress: openNative } }),
        ...(getHistory && { exportDmHistoryOpen: { type: "button", title: historyTitle, onPress: openHistory } }),
        ...(addHeader && { exportDmHeaderButton: {
            type: "switch", title: "Afficher le bouton d’export dans la barre du salon",
            default: false, onChange: refresh
        } })
    });

    function foreground(): Selection | undefined {
        if (!active) return;
        try {
            const current = place();
            if (current?.guildId == null && isSnowflake(current?.channelId) && isSnowflake(current.currentUserId)
                && (account === undefined || account === current.currentUserId)) return { channel: current.channelId, account: current.currentUserId };
        } catch { }
    }

    function notice(text: string) {
        try { ui.toast?.(text); } catch { }
    }

    function openNative() {
        if (!active || !nativeChoose) return;
        if (!settings.exportDmEnabled) return notice("Active l’export des DM dans les réglages Midnightcord.");
        const selected = foreground();
        if (!selected) return notice("Ouvre la conversation privée à exporter.");
        void exportConversation(selected, notice);
    }

    function openHistory() {
        if (!active || !getHistory) return;
        if (!settings.exportDmEnabled) return notice("Active l’export des DM dans les réglages Midnightcord.");
        const selected = foreground();
        if (!selected) return notice("Ouvre la conversation privée à exporter.");
        void exportConversation(selected, notice, undefined, true);
    }

    function refresh() {
        if (!active || !settings.exportDmEnabled || settings.exportDmHeaderButton !== true) {
            const previous = header;
            header = undefined;
            try { previous?.(); } catch { }
            return;
        }
        if (!header && addHeader) {
            const mounted = addHeader({ label: title, icon: "res://ic_mana_angle_brackets", onPress() {
                if (header === mounted) openNative();
            } });
            header = mounted;
        }
    }

    async function exportConversation(selected: Selection, report: Report, format?: Format, history = false) {
        if (pending) return report("Un export est déjà en cours.");
        pending = true;
        const expected = revision;
        const fields = {
            attachments: settings.exportDmAttachmentInfo === true,
            reactions: settings.exportDmReactions === true,
            messageDetails: settings.exportDmMessageDetails === true,
            replies: settings.exportDmReplyContext === true
        };
        const flag = String((fields.attachments ? detailsFlags.attachments : 0) | (fields.reactions ? detailsFlags.reactions : 0)
            | (fields.messageDetails ? detailsFlags.messageDetails : 0) | (fields.replies ? detailsFlags.replies : 0));
        const current = () => {
            const next = foreground();
            return expected === revision && settings.exportDmEnabled && next?.account === selected.account && next.channel === selected.channel;
        };
        const snapshot = async () => {
            if (!current()) return;
            const args = logScopeArgs({ accountId: selected.account, channelId: selected.channel, guildId: null }, true);
            if (!args) return;
            const raw = await read<CacheRow>(cachedDmSql, ...args, selected.channel.padStart(20, "0"), flag);
            if (!current()) return;
            return resolveExportReplies(exportRows(raw, selected.channel, fields));
        };
        async function save(messages: SunbirdExportDmRow[], format: Format, source: ExportSource, before?: string) {
            const timestamp = new Date(now()).toISOString();
            const date = timestamp.slice(0, 10);
            const portion = source === "local-cache" ? "" : `-historique-${before ?? "recent"}`;
            const bytes = encodeUtf8(formatExport(messages, format, selected.channel, timestamp, source),
                source === "local-cache" ? byteLimit : historyByteLimit);
            if (!bytes) {
                report(`L’export dépasse ${source === "local-cache" ? "2" : "8"} Mio.`);
                return false;
            }
            try {
                if (!current()) return false;
                const result = await offer({ filename: `midnightcord-dm-${date}${portion}.${format}`, data: bytes });
                if (!current() || result === "cancelled") return false;
                if (result === "saved") report("Export du DM enregistré.");
                else if (result === "exists") report("Le fichier existe déjà. Choisis un autre nom.");
                else report("Impossible d’enregistrer l’export avec le sélecteur Sunbird.");
                return result === "saved";
            } finally { bytes.fill(0); }
        }

        async function exportHistory(readHistory: NonNullable<typeof getHistory>, format: Format) {
            const scope = { accountId: selected.account, channelId: selected.channel, guildId: null };
            const canRead = async () => current() && await verifyMessageLogScope({ sql: read }, scope, true) && current();
            if (!await canRead()) {
                if (current()) report("Impossible de confirmer la conversation privée dans Discord.");
                return;
            }
            let before: string | undefined;
            let finished = false;
            while (current() && !finished) {
                const pick = await confirm({
                    title: historyTitle,
                    text: `Discord va lire jusqu’à ${historyBatch} messages ${before ? "plus anciens" : "récents"} dans la conversation privée ouverte. `
                        + "L’export est enregistré sur ce PC. Les spoilers et les données sensibles détectées seront masqués.",
                    options: [before ? "Charger la tranche précédente" : "Lire cet historique", "Annuler"]
                });
                if (pick !== 0 || !current()) return;
                const start = before;
                const candidates: ExportCandidate[] = [];
                for (let loaded = 0; loaded < historyBatch; loaded += rowLimit) {
                    if (!await canRead()) return;
                    const path = `/channels/${selected.channel}/messages?limit=${rowLimit}` + (before ? `&before=${before}` : "");
                    const response = await readHistory(selected.account, path);
                    if (!current()) return;
                    if (response.status === 429) return report("Discord limite la lecture. Attends avant de relancer l’export.");
                    if (!response.ok || response.status !== 200) return report("Impossible de lire l’historique de ce DM dans Discord.");
                    const page = decodeDiscordPage(response.text(), selected.channel, before);
                    const rows = page.flatMap(message => remoteCacheRow(message, fields) ?? []);
                    candidates.push(...exportRows(rows, selected.channel, fields));
                    before = page.at(-1)?.id ?? before;
                    finished = page.length < rowLimit;
                    if (finished) break;
                }
                if (!await canRead()) return;
                if (!candidates.length) {
                    report(finished ? "Aucun autre message exportable dans ce DM." : "Cette tranche ne contient aucun message exportable.");
                    continue;
                }
                candidates.sort((left, right) => compareSnowflakes(left.id, right.id));
                const messages = resolveExportReplies(candidates);
                const count = messages.length;
                const ready = await confirm({
                    title: historyTitle,
                    text: `${count} ${count === 1 ? "message sera enregistré" : "messages seront enregistrés"} en ${format.toUpperCase()}.`,
                    options: ["Continuer vers l’enregistrement", "Annuler"]
                });
                if (ready !== 0 || !await canRead()) return;
                if (!await save(messages, format, "discord-history", start)) return;
            }
        }

        try {
            if (format === undefined) {
                if (!nativeChoose) return;
                const index = await nativeChoose({ title: "Format de l’export du DM", options: formatChoices.map(choice => choice.name) });
                if (!current() || !Number.isInteger(index) || index < 0 || index >= formatChoices.length) return;
                format = formatChoices[index].value;
            }

            if (history && getHistory) {
                await exportHistory(getHistory, format);
                return;
            }
            const messages = await snapshot();
            if (!messages || !current()) return;
            if (!messages.length) return report("Aucun message récent exportable en cache dans ce DM.");
            const mediaSummary = messages.some(row => row.attachments?.length)
                ? "\nLes noms et tailles des pièces jointes visibles sont inclus." : "";
            const reactionSummary = messages.some(row => row.reactions?.length)
                ? "\nLes totaux de réactions en cache sont inclus." : "";
            const detailsSummary = messages.some(row => row.editedAt !== undefined || row.pinned !== undefined)
                ? "\nLes dates de modification et l’épinglage connus sont inclus." : "";
            const replySummary = messages.some(row => row.referencedMessage)
                ? "\nLes réponses aux messages présents dans cet export sont incluses." : "";
            const type = mediaSummary ? "" : " texte";
            const summary = messages.length === 1 ? `1 message${type} du DM ouvert sera exporté` : `${messages.length} messages${type} du DM ouvert seront exportés`;
            const pick = await confirm({
                title,
                text: `${summary} en ${format.toUpperCase()}.\n`
                    + "L’export couvre le cache récent et masque les messages contenant des spoilers ou des données sensibles détectées."
                    + mediaSummary + reactionSummary + detailsSummary + replySummary,
                options: ["Continuer vers l’enregistrement", "Annuler"]
            });
            if (pick !== 0 || !current()) return;
            const checked = await snapshot();
            if (!checked || !current()) return;
            if (JSON.stringify(checked) !== JSON.stringify(messages)) return report("Le contenu en cache a changé. Relance l’export.");
            await save(checked, format, "local-cache");
        } catch {
            if (current()) report(history ? "Impossible d’exporter l’historique de ce DM." : "Impossible d’exporter les messages en cache de ce DM.");
        } finally {
            pending = false;
        }
    }

    const removeCommand = registerCommand?.({
        name: "midnightcord-exporter-dm",
        description: "Exporter les messages récents en cache dans le DM actuellement ouvert",
        options: [{ name: "format", description: "Format du fichier (texte par défaut)", type: "text", choices: formatChoices }],
        async execute(_args, context) {
            const reply = (value: string) => { try { context.reply(value); } catch { } };
            const selected = foreground();
            if (!selected || selected.channel !== context.channelId
                || (context.currentUserId != null && selected.account !== context.currentUserId)) return;
            if (!settings.exportDmEnabled) return reply("Active l’export des DM dans les réglages Midnightcord.");
            const format = context.options?.format ?? "txt";
            if (format === "txt" || format === "json" || isSunbirdExportDmExtraFormat(format)) {
                await exportConversation(selected, reply, format);
            }
        }
    });
    host.onAccountSwitch(id => { account = isSnowflake(id) ? id : null; revision++; });
    host.onUnload(() => {
        active = false;
        revision++;
        refresh();
        removeCommand?.();
    });
    return {
        title,
        description: getHistory ? "Enregistre le cache ou l’historique Discord du DM ouvert." : "Enregistre les messages récents en cache du DM ouvert.",
        get buttons() {
            if (!nativeChoose || !active || !settings.exportDmEnabled) return [];
            return [{ label: title, onPress: openNative }, ...(getHistory ? [{ label: historyTitle, onPress: openHistory }] : [])];
        },
        refresh
    };
}
