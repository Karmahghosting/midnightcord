/* Midnightcord port of the EventLogs direct-mention journal. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { makeEventTimelineSnapshot, type EventTimelineSource } from "./event-logs-timeline.mts";
import {
    logCacheDocument, logCacheKey, logScopeArgs, messageLogCacheRetryMs, nonVisibleLogMessageFlags, sameLogScope,
    verifiedLogChannel, verifyMessageLogScope, type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import type { MessageLogArchiveStorage } from "./message-logger-archive.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";
type Place = { currentUserId: string | null; guildId?: string | null; channelId: string | null; };
type Incoming = { id?: unknown; ids?: unknown; guild_id?: unknown; channel_id?: unknown; author?: { id?: unknown; }; mentions?: unknown; edited_timestamp?: unknown; };
type Context = Place & { reply(text: string): void; subcommand?: string[]; };
type Button = { label: string; danger?: boolean; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(value: string): void; };
type Page = { revoke(): void; };
type MentionKind = "received" | "edited";
type Filter = "all" | "unread" | "deleted" | MentionKind;
type MentionSearch = { query: string; id?: string; from?: string; message?: string; after?: number; before?: number; };
type Entry = { id: string; authorId: string; receivedAt: number; kind: MentionKind; unread: boolean; deletedAt?: number; };
type Preview = { entry: Entry; expiresAt?: number; };
type SourceAction = "copyLink" | "copyDetails" | "open";
type SourceRequest = { entry: Entry; invalidated?: true; };
type PendingReceipt = { deleted?: true; };
type SavedChannel = Pick<MessageLogScope, "guildId" | "channelId"> & { entries: Entry[]; };
type Archive = { value: string | undefined; channels: SavedChannel[]; };
type Session = {
    scope: MessageLogScope; expiresAt: number; filter: Filter; search: MentionSearch;
    pending: Map<string, PendingReceipt>; entries: Map<string, Entry | undefined>;
    archive?: Archive;
};
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Header = { remove?(): void; };

interface Host {
    settings: { define(schema: {
        eventLogsMentionsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        eventLogsMentionsHeader?: { type: "switch"; title: string; default: boolean; onChange(): void; };
        eventLogsMentionsKeep?: { type: "switch"; title: string; default: boolean; onChange(): void; };
        eventLogsMentionsOpen: { type: "button"; title: string; onPress(): void; };
        eventLogsMentionsClear: { type: "button"; title: string; onPress(): void; };
    }): { readonly eventLogsMentionsEnabled: boolean; readonly eventLogsMentionsHeader?: boolean; readonly eventLogsMentionsKeep?: boolean; }; };
    commands?: { register?(command: {
        name: string; description: string; subcommands: { name: string; description: string; }[];
        execute(args: string, context: Context): void;
    }): void | (() => void); };
    gateway?: { messageCreate?: unknown; messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    hook?(signal: unknown, hooks: { after(payload: Incoming, ok: boolean): void; }): void;
    stores?: MessageLogStores;
    storage?: Pick<MessageLogArchiveStorage, "get" | "set" | "delete">;
    sleep?(milliseconds: number): Promise<void>;
    ui: {
        currentPlace?(): Place;
        addHeaderButton?(options: { label: string; icon: string; onPress(): void; }): () => void;
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): Page;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        copy?(text: string): void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Journal des mentions";
const exportTitle = "Exporter les mentions";
const clearFilterTitle = "Effacer les mentions du filtre";
const eraseArchiveTitle = "Effacer les mentions enregistrées de ce salon";
const copyInformationTitle = "Copier des informations";
const openMentionTitle = "Ouvrir cette mention dans Discord";
const copyInformationOptions = [
    { field: "author", label: "Copier l’identifiant de l’auteur" },
    { field: "username", label: "Copier le nom d’utilisateur" },
    { field: "channel", label: "Copier l’identifiant du salon" }
] as const;
const durationMs = 30 * 60_000;
const maxEntries = 80;
const maxSavedChannels = 8;
const maxArchiveLength = 100_000;
const archiveKey = (accountId: string) => `midnightcord.event-logs-mentions.v1:${accountId}`;
const maxPending = 8;
const pageSize = 3;
const maxSearchLength = 120;
const maxPreviewSource = 4_000;
const maxPreviewLength = 2_000;
const previewLifetimeMs = 30_000;
const urlLike = /\b[a-z][a-z\d+.-]*:\S|\/\/\S|[\p{L}\p{M}\p{N}-][.\u3002\uff61][\p{L}\p{M}\p{N}-]{2}|\b(?:\d{1,3}\.){3}\d{1,3}\b|\[[a-f\d]*:[a-f\d:.]+\]/iu;
const filterLabels: Record<Filter, string> = {
    all: "Toutes les mentions",
    unread: "Mentions non lues",
    received: "Nouveaux messages",
    edited: "Messages modifiés",
    deleted: "Messages supprimés"
};
const editTimestamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/;

function validEditTimestamp(value: unknown): value is string {
    if (typeof value !== "string" || !editTimestamp.test(value) || !Number.isFinite(Date.parse(value))) return false;
    const date = new Date(value.slice(0, 10) + "T00:00:00Z");
    return date.getUTCDate() === Number(value.slice(8, 10));
}

function previewText(value: unknown) {
    if (typeof value !== "string" || value.length > maxPreviewSource * 2) return;
    const text = value.replace(/\r\n?/gu, "\n")
        .replace(/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/gu, char => char === "\n" || char === "\t" ? char : "")
        .trim();
    if (!text) return;
    const inspection = text.normalize("NFKC").replace(/\p{Cf}/gu, "");
    if (inspection.includes("||")) return "[message contenant un spoiler masqué]";
    const secrets = inspectSecretText(inspection);
    if (secrets === "tooLong" || secrets.length) return "[message contenant une donnée sensible masquée]";
    if (urlLike.test(inspection)) return "[message contenant un lien masqué]";
    if (text.length <= maxPreviewLength) return text;
    return text.slice(0, maxPreviewLength - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

function parseSearch(input: unknown): MentionSearch | undefined {
    if (typeof input !== "string" || input.length > maxSearchLength || /[^a-z0-9:\- ]/i.test(input)) return;
    const search: MentionSearch = { query: input.trim().toLowerCase() };
    if (!search.query) return search;
    for (const token of search.query.split(/ +/)) {
        if (isSnowflake(token)) {
            if (search.id !== undefined) return;
            search.id = token;
            continue;
        }
        const operator = /^(from|message|before|after):([0-9-]+)$/.exec(token);
        if (!operator) return;
        const key = operator[1] as "from" | "message" | "before" | "after";
        const value = operator[2];
        if (search[key] !== undefined) return;
        if (key === "from" || key === "message") {
            if (!isSnowflake(value)) return;
            search[key] = value;
        } else {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
            const date = new Date(value + "T00:00:00Z");
            const midnight = date.getTime();
            if (!Number.isFinite(midnight) || date.toISOString().slice(0, 10) !== value) return;
            search[key] = midnight;
        }
    }
    return search;
}

function matchesSearch(entry: Entry, { id, from, message, after, before }: MentionSearch) {
    return (!id || id === entry.id || id === entry.authorId) && (!from || from === entry.authorId) && (!message || message === entry.id)
        && (after === undefined || entry.receivedAt >= after) && (before === undefined || entry.receivedAt < before);
}

function sortedEntries(expected: Session) {
    const { filter, search } = expected;
    const time = (entry: Entry) => filter === "deleted" ? entry.deletedAt ?? entry.receivedAt : entry.receivedAt;
    return Array.from(expected.entries.values())
        .filter((entry): entry is Entry => entry !== undefined
            && (filter === "all" || entry.kind === filter || (filter === "unread" && entry.unread)
                || (filter === "deleted" && entry.deletedAt !== undefined))
            && matchesSearch(entry, search))
        .sort((left, right) => time(right) - time(left)
            || right.id.length - left.id.length || (right.id > left.id ? 1 : -1));
}

function readArchive(value: unknown, accountId: string, now: number): Archive | undefined {
    if (value === undefined) return { value, channels: [] };
    if (typeof value !== "string" || value.length > maxArchiveLength) return;
    const raw = JSON.parse(value);
    if (raw?.version !== 1 || raw.accountId !== accountId || !Array.isArray(raw.channels) || raw.channels.length > maxSavedChannels) return;
    const channels: SavedChannel[] = [];
    for (const channel of raw.channels) {
        if (!isSnowflake(channel?.guildId) || !isSnowflake(channel.channelId) || !Array.isArray(channel.entries)
            || !channel.entries.length || channel.entries.length > maxEntries
            || channels.some(item => item.channelId === channel.channelId)) return;
        const entries: Entry[] = [];
        for (const entry of channel.entries) {
            if (!isSnowflake(entry?.id) || !isSnowflake(entry.authorId) || entry.authorId === accountId
                || entries.some(item => item.id === entry.id) || (entry.kind !== "received" && entry.kind !== "edited")
                || !Number.isSafeInteger(entry.receivedAt) || entry.receivedAt <= 0 || entry.receivedAt > now
                || (entry.deletedAt !== undefined && (!Number.isSafeInteger(entry.deletedAt)
                    || entry.deletedAt < entry.receivedAt || entry.deletedAt > now))) return;
            const { id, authorId, receivedAt, kind, deletedAt } = entry;
            entries.push({ id, authorId, receivedAt, kind, deletedAt, unread: false });
        }
        channels.push({ guildId: channel.guildId, channelId: channel.channelId, entries });
    }
    return { value, channels };
}

function matchesChannel(channel: SavedChannel, scope: MessageLogScope) {
    return channel.channelId === scope.channelId && channel.guildId === scope.guildId;
}

function availableEntry(expected: Session, entry: Entry) {
    return entry.deletedAt === undefined && expected.entries.get(entry.id) === entry;
}

function timestampUtc(receivedAt: number) {
    return new Date(receivedAt).toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function sourcePath({ guildId, channelId }: MessageLogScope, id: string) {
    return `/channels/${guildId}/${channelId}/${id}`;
}

function sourceLink(scope: MessageLogScope, id: string) {
    return "https://discord.com" + sourcePath(scope, id);
}

function copyableUsername(value: unknown) {
    if (typeof value !== "string" || value.trim() !== value || !/^[\p{L}\p{M}\p{N}_. -]{2,32}(?![\s\S])/u.test(value)) return;
    const secrets = inspectSecretText(value.normalize("NFKC"));
    if (secrets !== "tooLong" && !secrets.length) return value;
}

const visibleMessage = `CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = ?3
    AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?4)
    AND CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) <> ?1
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))`;
const mentionsAccount = `EXISTS (
        SELECT 1 FROM JSON_EACH(CASE WHEN JSON_TYPE(doc, '$.mentions') = 'array'
            AND JSON_ARRAY_LENGTH(doc, '$.mentions') BETWEEN 1 AND 100 THEN JSON_EXTRACT(doc, '$.mentions') END) AS recipient
        WHERE CAST(JSON_EXTRACT(CASE WHEN recipient.type = 'object' THEN recipient.value END, '$.id') AS TEXT) = ?1
    )`;

const exactMention = verifiedLogChannel + `, message AS (
    SELECT k, ${logCacheDocument} AS doc FROM messages WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
), candidate AS (
    SELECT k, doc FROM message WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?6
        AND (?7 = '' OR CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) = ?7)
        AND ${visibleMessage}
), eligible AS (
    SELECT k, doc FROM candidate WHERE ${mentionsAccount}
)`;

// The cache reports an absent exact row only after independently proving the scope.
const verifiedMention = exactMention + `
SELECT CASE WHEN message.k IS NULL THEN 'absent' ELSE 'verified' END AS result
FROM scope LEFT JOIN message ON 1 = 1 LEFT JOIN eligible ON eligible.k = message.k
WHERE message.k IS NULL OR eligible.k IS NOT NULL LIMIT 1`;
const verifiedEditedMention = exactMention + `
SELECT CASE WHEN message.k IS NULL THEN 'absent'
    WHEN JSON_EXTRACT(candidate.doc, '$.edited_timestamp') = ?8
        THEN CASE WHEN eligible.k IS NOT NULL THEN 'verified' END
    WHEN COALESCE(JSON_TYPE(candidate.doc, '$.edited_timestamp'), 'null') IN ('null', 'text')
        THEN 'unpublished'
END AS result
FROM scope LEFT JOIN message ON 1 = 1 LEFT JOIN candidate ON candidate.k = message.k
    LEFT JOIN eligible ON eligible.k = candidate.k
WHERE message.k IS NULL OR candidate.k IS NOT NULL LIMIT 1`;
const verifiedMentionPreview = exactMention + `
SELECT JSON_EXTRACT(doc, '$.content') AS content FROM eligible
WHERE JSON_TYPE(doc, '$.content') = 'text'
    AND LENGTH(JSON_EXTRACT(doc, '$.content')) BETWEEN 1 AND ${maxPreviewSource}
    AND LENGTH(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB)) <= ${maxPreviewSource * 4}
    AND INSTR(JSON_EXTRACT(doc, '$.content'), CHAR(0)) = 0
LIMIT 1`;
const verifiedMentionUsername = exactMention + `
SELECT JSON_EXTRACT(doc, '$.author.username') AS username FROM eligible
WHERE JSON_TYPE(doc, '$.author.username') = 'text'
    AND LENGTH(JSON_EXTRACT(doc, '$.author.username')) BETWEEN 2 AND 32
    AND INSTR(JSON_EXTRACT(doc, '$.author.username'), CHAR(0)) = 0
LIMIT 1`;

export function registerEventLogsMentions(host: Host) {
    const { gateway, ui, commands, stores, storage } = host;
    if (!gateway?.messageCreate || typeof host.hook !== "function" || typeof stores?.sql !== "function"
        || typeof ui.currentPlace !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const offer = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const addHeader = typeof ui.addHeaderButton === "function" ? ui.addHeaderButton.bind(ui) : undefined;
    const copy = ui.copy.bind(ui);
    const openUrl = ui.supportsRevocablePageOnClose === true && typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    const logStore: MessageLogStores = stores;
    const sql = logStore.sql.bind(logStore);
    const sleep = host.sleep.bind(host);
    const canStore = typeof storage?.get === "function" && typeof storage.set === "function" && typeof storage.delete === "function";
    const stoppedText = canStore ? "Suivi des mentions arrêté." : "Journal des mentions effacé.";
    let account: string | null | undefined;
    let active = true;
    let session: Session | undefined;
    let consent: object | undefined;
    let page: Page | undefined;
    let sourceInFlight: SourceRequest | undefined;
    let preview: Preview | undefined;
    let exportInFlight = false;
    let clearInFlight: object | undefined;
    let editsAvailable = false;
    let deletionsAvailable = false;
    let view = 0;
    let header: Header | undefined;
    const settings = host.settings.define({
        eventLogsMentionsEnabled: {
            type: "switch", title: "Autoriser un journal local des mentions", default: false, onChange() {
                stop();
                refreshHeader();
            }
        },
        ...(addHeader && {
            eventLogsMentionsHeader: {
                type: "switch" as const, title: "Afficher le journal des mentions dans l’en-tête", default: false, onChange: refreshHeader
            }
        }),
        ...(canStore && { eventLogsMentionsKeep: {
            type: "switch" as const, title: "Conserver les mentions sur cet appareil", default: false, onChange: stop
        } }),
        eventLogsMentionsOpen: { type: "button", title: "Ouvrir le journal des mentions", onPress: openMentions },
        eventLogsMentionsClear: {
            type: "button", title: canStore ? "Arrêter le suivi des mentions" : "Arrêter et effacer le journal des mentions", onPress() {
                stop();
                ui.toast?.(stoppedText);
            }
        }
    });

    function selected(): MessageLogScope | undefined {
        if (!active || settings.eventLogsMentionsEnabled !== true) return;
        try {
            const { currentUserId, channelId, guildId } = getPlace();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (account === undefined || account === currentUserId)) return { accountId: currentUserId, channelId, guildId };
        } catch { }
    }

    function forgetView() {
        view++;
        sourceInFlight = undefined;
        clearInFlight = undefined;
        preview = undefined;
        page = undefined;
    }

    function close() {
        const previous = page;
        forgetView();
        try { previous?.revoke(); } catch { }
    }

    function stop() {
        consent = undefined;
        const previous = session;
        session = undefined;
        if (previous) {
            previous.entries.clear();
            previous.pending.clear();
            previous.archive = undefined;
        }
        close();
    }

    function current(expected: Session) {
        if (session !== expected) return false;
        if (Date.now() >= expected.expiresAt || !sameLogScope(expected.scope, selected())) {
            stop();
            return false;
        }
        return true;
    }

    async function readMentionWitness(scope: MessageLogScope, id: string, authorId = "", edited?: string) {
        const args = logScopeArgs(scope);
        if (!args) return;
        try {
            const query = edited ? verifiedEditedMention : verifiedMention;
            const rows = await sql<{ result?: unknown; }>(query, ...args, logCacheKey(scope.channelId, id), id, authorId,
                ...(edited ? [edited] : []));
            const result = rows.length === 1 ? rows[0].result : undefined;
            if (result === "verified" || result === "absent" || (edited && result === "unpublished")) return result;
        } catch { }
    }

    async function readExportWitnesses(scope: MessageLogScope, snapshot: Entry[]) {
        const args = logScopeArgs(scope);
        if (!args || !snapshot.length || snapshot.length > maxEntries) return;
        const requested = snapshot.map(() => "(?,?,?)").join(",");
        const entries = snapshot.flatMap(({ id, authorId }) => [logCacheKey(scope.channelId, id), id, authorId]);
        try {
            // The scope witness and the exact message witnesses come from one cache snapshot.
            const rows = await sql<{ id?: unknown; }>(verifiedLogChannel + `, requested(k, id, author) AS (VALUES ${requested}), message AS (
                SELECT requested.id, requested.author, ${logCacheDocument} AS doc
                FROM scope CROSS JOIN requested JOIN messages ON messages.k = requested.k
            ) SELECT NULL AS id FROM scope UNION ALL
            SELECT id FROM message WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = id
                AND CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) = author AND ${visibleMessage} AND ${mentionsAccount}`,
            ...args, ...entries);
            if (rows.length <= snapshot.length + 1 && rows.some(row => row?.id === null)) {
                return new Set(rows.map(row => row?.id).filter(isSnowflake));
            }
        } catch { }
    }

    async function watch(expected: Session) {
        try {
            while (current(expected)) {
                const now = Date.now();
                if (preview?.expiresAt !== undefined && (now >= preview.expiresAt || expected.entries.get(preview.entry.id) !== preview.entry)) close();
                const deadline = Math.min(expected.expiresAt, preview?.expiresAt ?? expected.expiresAt);
                await sleep(Math.min(1_000, Math.max(1, deadline - now)));
            }
        } catch {
            if (session === expected) stop();
        }
    }

    function refreshHeader() {
        if (!active || settings.eventLogsMentionsEnabled !== true || settings.eventLogsMentionsHeader !== true) {
            const previous = header;
            header = undefined;
            try { previous?.remove?.(); } catch { }
            return;
        }
        if (!addHeader || header) return;
        const mounted: Header = header = {};
        try {
            mounted.remove = addHeader({ label: title, icon: "res://ic_mana_link", onPress() {
                if (header === mounted) openMentions();
            } });
        } catch { header = undefined; }
    }

    function openMentions() {
        const scope = selected();
        if (scope) void acquire(scope);
        else ui.toast?.("Active le journal puis ouvre un salon textuel de serveur.");
    }

    async function acquire(scope: MessageLogScope) {
        if (session && current(session)) return display(session);
        if (consent) return;
        const ticket = consent = {};
        const stillSelected = () => consent === ticket && sameLogScope(scope, selected());
        try {
            if (!await verifyMessageLogScope(logStore, scope) || !stillSelected()) return;
            const keep = canStore && settings.eventLogsMentionsKeep === true;
            const choice = await confirm({
                title, text: (editsAvailable
                    ? "Garder les liens des mentions directes reçues dans ce salon, y compris dans les messages modifiés, pendant 30 minutes ? "
                    : "Garder les liens des mentions directes de ce salon pendant 30 minutes ? ")
                    + (deletionsAvailable ? "Après une suppression, le journal garde seulement les identifiants et les heures, sans lien ni texte. " : "")
                    + (keep ? "Les 80 dernières mentions vérifiées du salon restent sur cet appareil après la session, sans le texte des messages."
                        : "Le journal reste en mémoire et s’efface si tu quittes le salon, changes de compte ou arrêtes le plugin."),
                options: ["Démarrer pour ce salon", "Annuler"]
            });
            if (choice !== 0 || !stillSelected()) return;
            let archive: Archive | undefined;
            if (keep) {
                if (!await verifyMessageLogScope(logStore, scope) || !stillSelected()) return;
                try { archive = readArchive(storage.get(archiveKey(scope.accountId)), scope.accountId, Date.now()); } catch { }
                if (!stillSelected()) return;
                if (archive?.channels.some(channel => channel.channelId === scope.channelId && !matchesChannel(channel, scope))) archive = undefined;
                if (!archive) ui.toast?.("Impossible de relire les mentions enregistrées. Le suivi reste en mémoire.");
            }
            const saved = archive?.channels.find(channel => matchesChannel(channel, scope));
            const next: Session = {
                scope, expiresAt: Date.now() + durationMs, filter: "all", search: { query: "" },
                entries: new Map(saved?.entries.map(entry => [entry.id, { ...entry }])), pending: new Map(), archive
            };
            session = next;
            void watch(next);
            display(next);
        } catch { }
        finally { if (consent === ticket) consent = undefined; }
    }

    function rememberEntry(expected: Session, id: string, entry: Entry | undefined) {
        expected.entries.set(id, entry);
        if (expected.entries.size > maxEntries) expected.entries.delete(expected.entries.keys().next().value!);
    }

    function writeArchive(scope: MessageLogScope, channels: readonly SavedChannel[]) {
        if (!canStore) throw new Error("Unavailable mention storage");
        const key = archiveKey(scope.accountId);
        if (!channels.length) {
            storage.delete(key);
            if (storage.get(key) !== undefined) throw new Error("Mention archive could not be removed");
            return;
        }
        const value = JSON.stringify({ version: 1, accountId: scope.accountId, channels: channels.map(({ guildId, channelId, entries }) => ({
            guildId, channelId, entries: entries.map(({ id, authorId, receivedAt, kind, deletedAt }) => ({ id, authorId, receivedAt, kind, deletedAt }))
        })) });
        if (value.length > maxArchiveLength) throw new Error("Mention archive exceeds the size limit");
        storage.set(key, value);
        if (storage.get(key) !== value) throw new Error("Mention archive could not be written");
        return value;
    }

    function save(expected: Session) {
        const { archive, scope } = expected;
        if (!canStore || !archive || !current(expected)) return;
        try {
            if (storage.get(archiveKey(scope.accountId)) !== archive.value) throw new Error("Mention archive changed");
            if (!current(expected)) return;
            const entries = Array.from(expected.entries.values()).filter((entry): entry is Entry => entry !== undefined);
            const channels = archive.channels.filter(channel => !matchesChannel(channel, scope));
            if (entries.length) channels.unshift({ guildId: scope.guildId, channelId: scope.channelId, entries });
            archive.channels = channels.slice(0, maxSavedChannels);
            archive.value = writeArchive(scope, archive.channels);
        } catch {
            if (current(expected)) {
                expected.archive = undefined;
                ui.toast?.("Impossible d’enregistrer les mentions. Le suivi reste en mémoire.");
            }
        }
    }

    async function record(expected: Session, id: string, authorId: string, edited?: string) {
        const receivedAt = Date.now();
        const pending: PendingReceipt = {};
        expected.pending.set(id, pending);
        try {
            let witness = await readMentionWitness(expected.scope, id, authorId, edited);
            if (!current(expected) || pending.deleted) return;
            if (witness === "absent" || witness === "unpublished") {
                // A handled event can precede the cache write. Recheck just this key once.
                await sleep(messageLogCacheRetryMs);
                if (!current(expected) || pending.deleted) return;
                witness = await readMentionWitness(expected.scope, id, authorId, edited);
            }
            if (witness !== "verified" || !current(expected) || pending.deleted) return;
            rememberEntry(expected, id, { id, authorId, receivedAt, kind: edited ? "edited" : "received", unread: true });
            save(expected);
        } catch { }
        finally { expected.pending.delete(id); }
    }

    async function useSource(expected: Session, entry: Entry, isVisible: () => boolean, action: SourceAction) {
        const permitted = () => isVisible() && current(expected) && availableEntry(expected, entry);
        if (sourceInFlight || (action === "open" && !openUrl) || !permitted()) return;
        const request: SourceRequest = sourceInFlight = { entry };
        const currentRequest = () => sourceInFlight === request && !request.invalidated && permitted();
        try {
            let field: "link" | (typeof copyInformationOptions)[number]["field"] = "link";
            if (action === "copyDetails") {
                const choice = await confirm({
                    title: copyInformationTitle, text: "Choisis une information de cette mention à copier.",
                    options: [...copyInformationOptions.map(option => option.label), "Annuler"]
                });
                const option = copyInformationOptions[choice];
                if (!option || !currentRequest()) return;
                field = option.field;
            }
            if (field === "username") {
                const args = logScopeArgs(expected.scope);
                if (!args) return;
                const rows = await sql<{ username?: unknown; }>(verifiedMentionUsername, ...args,
                    logCacheKey(expected.scope.channelId, entry.id), entry.id, entry.authorId);
                if (!currentRequest()) return;
                const username = rows.length === 1 ? copyableUsername(rows[0].username) : undefined;
                if (username) copy(username);
                else ui.toast?.("Le nom d’utilisateur vérifié de cette mention est indisponible.");
                return;
            }
            const witness = await readMentionWitness(expected.scope, entry.id, entry.authorId);
            if (!currentRequest()) return;
            if (witness !== "verified") {
                ui.toast?.("Ce message n’est plus disponible dans le salon actif.");
                return;
            }
            if (action === "open") {
                openUrl?.("discord://-" + sourcePath(expected.scope, entry.id));
                if (currentRequest()) close();
            } else if (field === "author") copy(entry.authorId);
            else if (field === "channel") copy(expected.scope.channelId);
            else copy(sourceLink(expected.scope, entry.id));
        } catch { }
        finally { if (sourceInFlight === request) sourceInFlight = undefined; }
    }

    async function showPreview(expected: Session, entry: Entry, position: number, isVisible: () => boolean) {
        const eligible = () => current(expected) && availableEntry(expected, entry);
        if (preview || !isVisible() || !eligible()) return;
        const args = logScopeArgs(expected.scope);
        if (!args) return;
        const request: Preview = preview = { entry };
        let displayed = false;
        try {
            const rows = await sql<{ content?: unknown; }>(verifiedMentionPreview, ...args,
                logCacheKey(expected.scope.channelId, entry.id), entry.id, entry.authorId);
            if (preview !== request || !isVisible() || !eligible()) return;
            const text = rows.length === 1 ? previewText(rows[0].content) : undefined;
            if (!text) {
                ui.toast?.("Aucun aperçu de texte disponible pour cette mention.");
                return;
            }
            close();
            request.expiresAt = Date.now() + previewLifetimeMs;
            preview = request;
            const isCurrentPreview = () => preview === request && eligible();
            const shown = open({
                title: "Aperçu de la mention",
                sections: [
                    { type: "text", text },
                    { type: "buttons", buttons: [{ label: "Retour aux mentions", onPress() {
                        if (isCurrentPreview()) display(expected, position);
                    } }] }
                ]
            });
            if (isCurrentPreview()) {
                page = shown;
                displayed = true;
            } else shown.revoke();
        } catch { }
        finally { if (!displayed && preview === request) preview = undefined; }
    }

    function observeDeletion(message: Incoming, ok: boolean, bulk: boolean) {
        const expected = session;
        if (ok !== true || !expected || !current(expected) || message?.channel_id !== expected.scope.channelId
            || (message.guild_id != null && message.guild_id !== expected.scope.guildId)) return;
        const ids = bulk ? message.ids : [message.id];
        if (!Array.isArray(ids) || !ids.length || ids.length > 100) return;
        const deletedAt = Date.now();
        let changed = false;
        for (const id of ids) {
            if (!isSnowflake(id)) continue;
            const pending = expected.pending.get(id);
            if (pending) {
                pending.deleted = true;
                rememberEntry(expected, id, undefined);
            }
            const entry = expected.entries.get(id);
            if (!entry || entry.deletedAt !== undefined) continue;
            entry.deletedAt = deletedAt;
            changed = true;
            invalidateEntryActions(entry);
        }
        if (changed && expected.archive) void verifyMessageLogScope(logStore, expected.scope).then(verified => {
            if (verified) save(expected);
        });
    }

    function invalidateEntryActions(entry: Entry) {
        if (sourceInFlight?.entry === entry) sourceInFlight.invalidated = true;
        if (preview?.entry !== entry) return;
        if (preview.expiresAt === undefined) preview = undefined;
        else close();
    }

    async function exportMentions(expected: Session, isVisible: () => boolean) {
        const permitted = () => isVisible() && current(expected);
        if (!offer || exportInFlight || !permitted()) return;
        const snapshot = sortedEntries(expected).filter(entry => availableEntry(expected, entry));
        if (!snapshot.length) {
            ui.toast?.("Aucune mention à exporter.");
            return;
        }

        exportInFlight = true;
        let bytes: Uint8Array | undefined;
        try {
            const choice = await confirm({
                title: exportTitle,
                text: expected.filter === "all"
                    ? "Enregistrer les heures et les liens des mentions encore accessibles de ce salon dans un fichier texte local ?"
                    : "Enregistrer les heures et les liens des mentions encore accessibles qui correspondent au filtre sélectionné ?",
                options: ["Continuer vers l’enregistrement", "Annuler"]
            });
            if (choice !== 0 || !permitted()) return;
            const candidates = snapshot.filter(entry => availableEntry(expected, entry));
            if (!candidates.length) {
                ui.toast?.("Aucune mention disponible à exporter.");
                return;
            }
            const verified = await readExportWitnesses(expected.scope, candidates);
            if (!permitted()) return;
            if (!verified) {
                ui.toast?.("Ce salon n’est plus disponible pour l’export.");
                return;
            }

            const lines = candidates.filter(entry => verified.has(entry.id) && availableEntry(expected, entry))
                .map(entry => `${timestampUtc(entry.receivedAt)}\t${sourceLink(expected.scope, entry.id)}`);
            if (!lines.length) {
                ui.toast?.("Aucune mention disponible à exporter.");
                return;
            }
            const date = new Date().toISOString().slice(0, 10);
            // Timestamps and links contain only ASCII, encoded identically in UTF-8.
            bytes = Uint8Array.from(lines.join("\r\n") + "\r\n", character => character.charCodeAt(0));
            const result = await offer({ filename: `midnightcord_mentions_${date}.txt`, data: bytes });
            if (!permitted() || result === "cancelled") return;
            if (result === "saved") ui.toast?.("Journal des mentions enregistré.");
            else if (result === "exists") ui.toast?.("Ce fichier existe déjà. Choisis un autre nom.");
            else ui.toast?.("Impossible d’enregistrer le journal avec le sélecteur Sunbird.");
        } catch {
            if (permitted()) ui.toast?.("Impossible d’exporter le journal des mentions.");
        } finally {
            bytes?.fill(0);
            // The native dialog owns its copy. Keep one export outstanding even if the page is replaced.
            exportInFlight = false;
        }
    }

    async function clearFilteredMentions(expected: Session, entries: readonly Entry[], isVisible: () => boolean) {
        if (clearInFlight || !isVisible() || !current(expected)) return;
        const snapshot = entries.filter(entry => expected.entries.get(entry.id) === entry);
        if (!snapshot.length) return;
        const ticket = clearInFlight = {};
        const permitted = () => clearInFlight === ticket && isVisible() && current(expected);
        const verified = async () => permitted() && await verifyMessageLogScope(logStore, expected.scope) && permitted();
        const notify = (text: string) => { if (permitted()) ui.toast?.(text); };
        try {
            if (!await verified()) return notify("Ce salon n’est plus disponible.");
            const count = snapshot.length;
            const choice = await confirm({
                title: clearFilterTitle,
                text: `Effacer ${count === 1 ? "cette mention" : `ces ${count} mentions`} du journal de ce salon ? Le suivi continue.`,
                options: ["Effacer du journal", "Annuler"]
            });
            if (choice !== 0 || !await verified()) return;
            for (const entry of snapshot) {
                if (expected.entries.get(entry.id) !== entry) continue;
                // Keep only the ID in the existing bounded map so a replay cannot recreate the cleared row.
                expected.entries.set(entry.id, undefined);
            }
            save(expected);
            display(expected);
        } catch { notify("Impossible d’effacer les mentions du filtre."); }
        finally { if (clearInFlight === ticket) clearInFlight = undefined; }
    }

    async function eraseArchive(expected: Session, isVisible: () => boolean) {
        if (!canStore || clearInFlight || !isVisible() || !current(expected)) return;
        const ticket = clearInFlight = {};
        const permitted = () => clearInFlight === ticket && isVisible() && current(expected);
        const verified = async () => permitted() && await verifyMessageLogScope(logStore, expected.scope) && permitted();
        const notify = (text: string) => { if (permitted()) ui.toast?.(text); };
        try {
            if (!await verified()) return;
            const { scope } = expected;
            const key = archiveKey(scope.accountId);
            const archive = readArchive(storage.get(key), scope.accountId, Date.now());
            if (!archive) return notify("Impossible de vérifier les mentions enregistrées.");
            const previous = archive.channels.find(channel => matchesChannel(channel, scope));
            if (!previous) return notify("Aucune mention enregistrée dans ce salon.");
            const choice = await confirm({
                title: eraseArchiveTitle, text: "Supprimer les mentions enregistrées de ce compte dans le salon actif ? Le suivi continue.",
                options: ["Effacer les mentions enregistrées", "Annuler"]
            });
            if (choice !== 0 || !await verified()) return;
            if (storage.get(key) !== archive.value) return notify("Les mentions enregistrées ont changé. Relance l’effacement.");
            if (!permitted()) return;
            const channels = archive.channels.filter(channel => channel !== previous);
            const value = writeArchive(scope, channels);
            if (!permitted()) return;
            for (const { id } of previous.entries) {
                if (expected.entries.has(id)) expected.entries.set(id, undefined);
                const pending = expected.pending.get(id);
                if (pending) pending.deleted = true;
            }
            if (expected.archive) expected.archive = { value, channels };
            display(expected);
        } catch { notify("Impossible d’effacer les mentions enregistrées."); }
        finally { if (clearInFlight === ticket) clearInFlight = undefined; }
    }

    function display(expected: Session, index = 0) {
        if (!current(expected)) return;
        close();
        const generation = view;
        const isVisible = () => view === generation;
        const entries = sortedEntries(expected);
        const last = Math.max(0, Math.ceil(entries.length / pageSize) - 1);
        const position = Math.min(index, last);
        const sections: Section[] = [];
        if (!entries.length) {
            let text = "Aucune mention dans ce filtre.";
            if (expected.search.query) text = "Aucune mention ne correspond à la recherche.";
            else if (expected.filter === "all") text = "Aucune mention directe enregistrée.";
            else if (expected.filter === "unread") text = "Aucune mention non lue.";
            else if (expected.filter === "deleted") text = "Aucune mention supprimée dans ce salon.";
            sections.push({ type: "text", text });
        }
        if (last > 0) sections.push({ type: "text", text: `Page ${position + 1} sur ${last + 1}` });
        const displayed = entries.slice(position * pageSize, (position + 1) * pageSize);
        for (const entry of displayed) {
            const label = entry.kind === "edited" ? "Mention dans un message modifié" : "Mention directe";
            sections.push({
                type: "text", text: `${label} · ${timestampUtc(entry.receivedAt)}`
                    + (entry.deletedAt === undefined ? "" : ` · Message supprimé le ${timestampUtc(entry.deletedAt)}`)
                    + (entry.unread ? " · Nouvelle" : "")
            });
            if (availableEntry(expected, entry)) sections.push({ type: "buttons", buttons: [
                { label: "Voir l’aperçu", onPress() { void showPreview(expected, entry, position, isVisible); } },
                ...(openUrl ? [{
                    label: openMentionTitle, onPress() { void useSource(expected, entry, isVisible, "open"); }
                }] : []),
                { label: "Copier le lien", onPress() { void useSource(expected, entry, isVisible, "copyLink"); } },
                ...(ui.supportsRevocablePageOnClose === true ? [{
                    label: copyInformationTitle, onPress() { void useSource(expected, entry, isVisible, "copyDetails"); }
                }] : [])
            ] });
        }
        const navigate = (next: number) => { if (isVisible() && current(expected)) display(expected, next); };
        const navigation: Button[] = [{ label: "Actualiser", onPress() { navigate(0); } }];
        if (position > 0) navigation.push({ label: "Page précédente", onPress() { navigate(position - 1); } });
        if (position < last) navigation.push({ label: "Page suivante", onPress() { navigate(position + 1); } });
        if (expected.search.query) navigation.push({ label: "Effacer la recherche", onPress() {
            if (!isVisible() || !current(expected)) return;
            expected.search = { query: "" };
            display(expected);
        } });
        sections.push({ type: "buttons", buttons: navigation });
        if (ui.supportsRevocablePageInput === true) sections.push({
            type: "text", text: "Recherche par identifiant exact, par auteur (from:ID), par message (message:ID) "
                + "ou par date UTC (after:AAAA-MM-JJ, before:AAAA-MM-JJ)."
        }, {
            type: "input", label: "Rechercher dans les mentions", initial: expected.search.query, maxLength: maxSearchLength,
            onSubmit(value) {
                if (!isVisible() || !current(expected)) return;
                const search = parseSearch(value);
                if (!search) return ui.toast?.("Saisis un identifiant Discord ou un filtre de recherche valide.");
                expected.search = search;
                display(expected);
            }
        });
        const unread = [...expected.entries.values()].filter(entry => entry?.unread).length;
        if (unread) sections.push({ type: "text", text: `Mentions non lues dans ce salon · ${unread}` });
        if (displayed.some(entry => entry.unread)) sections.push({ type: "buttons", buttons: [{
            label: "Marquer les mentions affichées comme lues", onPress() {
                if (!isVisible() || !current(expected)) return;
                for (const entry of displayed) if (expected.entries.get(entry.id) === entry) entry.unread = false;
                display(expected, expected.filter === "unread" ? 0 : position);
            }
        }] });
        sections.push({ type: "text", text: `Filtre · ${filterLabels[expected.filter]}` });
        const filters: Filter[] = ["all", "unread"];
        if (editsAvailable) filters.push("received", "edited");
        if (deletionsAvailable) filters.push("deleted");
        sections.push({ type: "buttons", buttons: filters.filter(filter => filter !== expected.filter)
            .map(filter => ({ label: filterLabels[filter], onPress() {
                if (!isVisible() || !current(expected)) return;
                expected.filter = filter;
                display(expected);
            } }))
        });
        if (entries.length) sections.push({ type: "buttons", buttons: [{
            label: clearFilterTitle, danger: true, onPress() { void clearFilteredMentions(expected, entries, isVisible); }
        }] });
        if (canStore) sections.push({ type: "buttons", buttons: [{
            label: eraseArchiveTitle, danger: true, onPress() { void eraseArchive(expected, isVisible); }
        }] });
        if (offer && expected.filter !== "deleted") {
            sections.push({ type: "buttons", buttons: [{ label: exportTitle, onPress() { void exportMentions(expected, isVisible); } }] });
        }
        try {
            const shown = open({
                title, sections,
                ...(ui.supportsRevocablePageOnClose === true && { onClose() { if (isVisible()) forgetView(); } })
            });
            if (isVisible() && current(expected)) page = shown;
            else shown.revoke();
        } catch { }
    }

    function observe(message: Incoming, ok: boolean, kind: MentionKind) {
        const expected = session;
        if (ok !== true || !expected || !current(expected)) return;
        const { id, channel_id: channelId, guild_id: guildId, author, mentions, edited_timestamp } = message ?? {};
        const authorId = author?.id;
        if (channelId !== expected.scope.channelId || guildId !== expected.scope.guildId
            || !isSnowflake(id) || !isSnowflake(authorId) || authorId === expected.scope.accountId) return;
        let edited: string | undefined;
        if (kind === "edited") {
            if (!validEditTimestamp(edited_timestamp)) return;
            edited = edited_timestamp;
            const known = expected.entries.get(id);
            if (known?.authorId === authorId) invalidateEntryActions(known);
        }
        if (expected.pending.size >= maxPending || expected.pending.has(id) || expected.entries.has(id)
            || !Array.isArray(mentions) || mentions.length > 100
            || !mentions.some(item => item && typeof item === "object" && item.id === expected.scope.accountId)) return;
        void record(expected, id, authorId, edited);
    }

    try { host.hook(gateway.messageCreate, { after(message, ok) { observe(message, ok, "received"); } }); }
    catch { return; }
    if (gateway.messageUpdate) {
        try {
            host.hook(gateway.messageUpdate, { after(message, ok) { observe(message, ok, "edited"); } });
            editsAvailable = true;
        } catch { }
    }
    for (const [signal, bulk] of [[gateway.messageDelete, false], [gateway.messageDeleteBulk, true]] as const) {
        if (signal) {
            try {
                host.hook(signal, { after(message, ok) { observeDeletion(message, ok, bulk); } });
                deletionsAvailable = true;
            } catch { }
        }
    }

    const removeCommand = commands?.register?.({
        name: "midnightcord-mentions", description: "Gérer le journal des mentions directes du salon actif",
        subcommands: [
            { name: "demarrer", description: "Démarrer le journal du salon actif" },
            { name: "afficher", description: "Afficher les mentions de ce salon" },
            { name: "effacer", description: "Arrêter le suivi et vider le journal de la session" }
        ],
        execute(_args, context) {
            const scope = selected();
            if (!scope || context.channelId !== scope.channelId
                || resolveSunbirdCommandAccount(ui, context) !== scope.accountId) return;
            switch (context.subcommand?.[0]) {
                case "demarrer": void acquire(scope); break;
                case "afficher":
                    if (session && current(session)) display(session);
                    else context.reply("Démarre le journal des mentions pour ce salon.");
                    break;
                case "effacer":
                    stop();
                    context.reply(stoppedText);
                    break;
            }
        }
    });
    const timeline: EventTimelineSource = async accountId => {
        const expected = session;
        if (!expected || expected.scope.accountId !== accountId || !current(expected)) return;
        const entries = Array.from(expected.entries.values()).flatMap(entry => entry
            ? [{ entry, deletedAt: entry.deletedAt }] : []);
        return makeEventTimelineSnapshot("mentions", entries, ({ entry, deletedAt }) => ({
            at: deletedAt ?? entry.receivedAt,
            title: deletedAt !== undefined ? "Mention supprimée"
                : entry.kind === "edited" ? "Mention dans un message modifié" : "Mention directe"
        }), () => current(expected),
        ({ entry, deletedAt }) => expected.entries.get(entry.id) === entry && entry.deletedAt === deletedAt,
        async candidates => {
            const live = candidates.flatMap(({ entry, deletedAt }) => deletedAt === undefined ? [entry] : []);
            if (!live.length) return await verifyMessageLogScope(logStore, expected.scope) ? candidates : undefined;
            const verified = await readExportWitnesses(expected.scope, live);
            return verified && candidates.filter(({ entry, deletedAt }) => deletedAt !== undefined || verified.has(entry.id));
        }, {
            guildId: expected.scope.guildId,
            readState: { unread: ({ entry }) => entry.unread, markRead({ entry }) { entry.unread = false; } }
        });
    };

    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        stop();
    });
    host.onUnload(() => { active = false; stop(); refreshHeader(); removeCommand?.(); });
    refreshHeader();

    return {
        title, description: "Garde les liens des mentions directes du salon actif pendant 30 minutes, après confirmation.",
        timeline, buttons: [{ label: "Ouvrir le journal des mentions", onPress: openMentions }]
    };
}
