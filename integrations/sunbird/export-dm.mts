/* SPDX-License-Identifier: GPL-3.0-or-later */

import { formatSunbirdExportDmAttachments, formatSunbirdExportDmExtra, isSunbirdExportDmExtraFormat, sunbirdExportDmExtraChoices,
    type SunbirdExportDmAttachment, type SunbirdExportDmExtraFormat, type SunbirdExportDmRow } from "./export-dm-formats.mts";
import { logCacheDocument, logScopeArgs, nonVisibleLogMessageFlags, verifiedPrivateLogChannel } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mjs";
import { isVisibleAttachment } from "./uncompressed-images.mjs";

type Place = { channelId?: string | null; guildId?: string | null; currentUserId?: string | null; };
type Selection = { channel: string; account: string; };
type CacheRow = { id?: unknown; channel?: unknown; author?: unknown; content?: unknown; attachments?: unknown; };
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
        exportDmOpen?: { type: "button"; title: string; onPress(): void; };
        exportDmHeaderButton?: Switch;
    }): { readonly exportDmEnabled: boolean; readonly exportDmAttachmentInfo: boolean; readonly exportDmHeaderButton?: boolean; }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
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
const formatChoices = [
    { name: "Texte", value: "txt" }, { name: "JSON", value: "json" }, ...sunbirdExportDmExtraChoices
] satisfies { name: string; value: Format; }[];
const rowLimit = 100;
const contentLimit = 4000;
const attachmentLimit = 10;
const filenameLimit = 120;
const byteLimit = 2 * 1024 * 1024;
const discordEpochMs = 1_420_070_400_000;
const attachmentLink = /https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(?:ephemeral-)?attachments\//i;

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
    CASE WHEN ?6 = '1' AND json_type(doc, '$.attachments') = 'array'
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
    END AS attachments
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

function exportRows(rows: CacheRow[], channel: string, includeAttachments: boolean): SunbirdExportDmRow[] {
    const messages = new Map<string, SunbirdExportDmRow>();
    for (const row of rows.slice(0, rowLimit)) {
        if (!isSnowflake(row?.id) || row.channel !== channel || typeof row.content !== "string" || row.content.length > contentLimit * 2
            || messages.has(row.id)) continue;
        const content = safeText(row.content);
        const attachments = includeAttachments && content === cleanText(row.content) ? readAttachments(row.attachments) : [];
        if (!content && !attachments.length) continue;
        const date = new Date(Number(BigInt(row.id) >> 22n) + discordEpochMs);
        const author = typeof row.author === "string" && row.author.length <= 160
            ? safeText(row.author).replace(/\s+/gu, " ") : "";
        messages.set(row.id, {
            id: row.id, timestamp: date.toISOString(), author: author || "Auteur Discord", content,
            ...(attachments.length && { attachments })
        });
    }
    return [...messages.values()].sort((left, right) => left.id.length - right.id.length || (left.id < right.id ? -1 : 1));
}

function encodeUtf8(text: string) {
    const encoded = encodeURIComponent(text);
    const bytes = new Uint8Array(Math.min(encoded.length, byteLimit + 1));
    let length = 0;
    for (let cursor = 0; cursor < encoded.length; cursor++) {
        if (length === byteLimit) return;
        if (encoded[cursor] === "%") {
            bytes[length++] = parseInt(encoded.slice(cursor + 1, cursor + 3), 16);
            cursor += 2;
        } else bytes[length++] = encoded.charCodeAt(cursor);
    }
    return bytes.subarray(0, length);
}

function formatExport(messages: SunbirdExportDmRow[], format: Format, channelId: string, timestamp: string) {
    if (format === "json") return JSON.stringify({ version: 1, channelId, source: "local-cache", exportedAt: timestamp, messages }, null, 2) + "\n";
    if (format !== "txt") return formatSunbirdExportDmExtra(messages, format, timestamp);
    return [`Export de messages privés en cache · ${timestamp}`, ...messages.map(({ timestamp, author, content, attachments }) => {
        const body = [content, formatSunbirdExportDmAttachments(attachments)].filter(Boolean).join("\n");
        return `[${timestamp}] ${author}\n  ${body.replaceAll("\n", "\n  ")}`;
    })].join("\n\n") + "\n";
}

export function registerExportDm(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui, stores, commands } = host;
    if ((host.platform !== undefined && host.platform !== "windows") || typeof ui.currentPlace !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.offerFileDownload !== "function" || typeof stores?.sql !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const nativeChoose = typeof ui.toast === "function" && typeof ui.choose === "function" ? ui.choose.bind(ui) : undefined;
    const addHeader = nativeChoose && typeof ui.addHeaderButton === "function" ? ui.addHeaderButton.bind(ui) : undefined;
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
        ...(nativeChoose && { exportDmOpen: { type: "button", title: "Choisir un format d’export DM", onPress: openNative } }),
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

    async function exportConversation(selected: Selection, report: Report, format?: Format) {
        if (pending) return report("Un export est déjà en cours.");
        pending = true;
        const expected = revision;
        const includeAttachments = settings.exportDmAttachmentInfo === true;
        const current = () => {
            const next = foreground();
            return expected === revision && settings.exportDmEnabled && next?.account === selected.account && next.channel === selected.channel;
        };
        const snapshot = async () => {
            if (!current()) return;
            const args = logScopeArgs({ accountId: selected.account, channelId: selected.channel, guildId: null }, true);
            if (!args) return;
            const raw = await read<CacheRow>(cachedDmSql, ...args, selected.channel.padStart(20, "0"), includeAttachments ? "1" : "0");
            if (!current()) return;
            return exportRows(raw, selected.channel, includeAttachments);
        };
        let bytes: Uint8Array | undefined;
        try {
            if (format === undefined) {
                if (!nativeChoose) return;
                const index = await nativeChoose({ title: "Format de l’export du DM", options: formatChoices.map(choice => choice.name) });
                if (!current() || !Number.isInteger(index) || index < 0 || index >= formatChoices.length) return;
                format = formatChoices[index].value;
            }

            const messages = await snapshot();
            if (!messages || !current()) return;
            if (!messages.length) return report("Aucun message récent exportable en cache dans ce DM.");
            const mediaSummary = messages.some(row => row.attachments?.length)
                ? "\nLes noms et tailles des pièces jointes visibles sont inclus." : "";
            const type = mediaSummary ? "" : " texte";
            const summary = messages.length === 1 ? `1 message${type} du DM ouvert sera exporté` : `${messages.length} messages${type} du DM ouvert seront exportés`;
            const pick = await confirm({
                title,
                text: `${summary} en ${format.toUpperCase()}.\n`
                    + "L’export couvre le cache récent et masque les messages contenant des spoilers ou des données sensibles détectées."
                    + mediaSummary,
                options: ["Continuer vers l’enregistrement", "Annuler"]
            });
            if (pick !== 0 || !current()) return;
            const checked = await snapshot();
            if (!checked || !current()) return;
            if (JSON.stringify(checked) !== JSON.stringify(messages)) return report("Le contenu en cache a changé. Relance l’export.");
            const timestamp = new Date(now()).toISOString();
            bytes = encodeUtf8(formatExport(checked, format, selected.channel, timestamp));
            if (!bytes) return report("L’export texte dépasse 2 Mio.");
            if (!current()) return;
            const result = await offer({ filename: `midnightcord-dm-${timestamp.slice(0, 10)}.${format}`, data: bytes });
            if (!current() || result === "cancelled") return;
            if (result === "saved") report("Export du DM enregistré.");
            else if (result === "exists") report("Le fichier existe déjà. Choisis un autre nom.");
            else report("Impossible d’enregistrer l’export avec le sélecteur Sunbird.");
        } catch {
            if (current()) report("Impossible d’exporter les messages en cache de ce DM.");
        } finally {
            bytes?.fill(0);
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
        description: "Enregistre les messages récents en cache du DM ouvert.",
        get buttons() {
            return nativeChoose && active && settings.exportDmEnabled ? [{ label: title, onPress: openNative }] : [];
        },
        refresh
    };
}
