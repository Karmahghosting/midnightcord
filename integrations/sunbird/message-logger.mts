/*
 * Midnightcord port of the MessageLogger plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { MidnightcordLocale } from "./auto-translate-midnightcord.mts";
import { encodeSunbirdText } from "./cloud-crypto.mts";
import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { makeEventTimelineSnapshot, type EventTimelineSource } from "./event-logs-timeline.mts";
import { logCacheDocument, messageLogCacheRetryMs, sameLogScope, verifyMessageLogScope, type MessageLogPlace } from "./message-log-cache-scope.mts";
import {
    createMessageLogArchive, messageLogArchiveLifetimeMs, messageLogArchiveRetentions, type MessageLogArchiveStorage, type MessageLogSnapshot
} from "./message-logger-archive.mts";
import { createMessageLoggerCache, verifyMessageLoggerCapture, type ConfirmedMention } from "./message-logger-cache.mts";
import {
    messageLogImportMaxBytes, messageLogRestoreMaxBytes, parseMessageLoggerImport, parseMessageLoggerRestore, type ImportedLogEntry
} from "./message-logger-import.mts";
import {
    messageLoggerExclusionFields, messageLoggerMaxExcludedIds, messageLoggerMaxExclusionLength,
    parseMessageLoggerExclusions, type MessageLoggerExclusionKey
} from "./message-logger-exclusions.mts";
import {
    createMessageLoggerLibrary, messageLoggerLibraryTitle, type SavedMessageErase, type SavedMessageExport, type SavedMessageVersion
} from "./message-logger-library.mts";
import { readMessageLogLibraryChannel, readMessageLogPrivateOrigin, sameMessageLogAuthorNames,
    verifyMessageLogLibraryChannel, type MessageLogLocation } from "./message-logger-library-cache.mts";
import { messageLoggerConsent, messageLoggerLabel } from "./message-logger-locale.mts";
import {
    isMessageLoggerCacheLimit, isMessageLoggerPageSize, messageLoggerCacheLimits, messageLoggerDefaultCacheLimit, messageLoggerPageSizes
} from "./message-logger-options.mjs";
import {
    filteredMessageLoggerHistoryPage, isMessageLoggerHistoryKind, messageLoggerDestination, messageLoggerHistoryOptions, messageLoggerHistoryPage,
    messageLoggerInlineHistory,
    messageLoggerLiveExportText, messageLoggerLiveExportTitle, messageLoggerMaxQueryLength,
    messageLoggerQueryNames, messageLoggerRedactedText, messageLoggerSearchableAuthor, normalizeMessageLoggerQuery,
    type MessageLogEntry, type MessageLoggerDestination, type MessageLoggerHistoryFilter, type MessageLogSection
} from "./message-logger-page.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

type Place = { currentUserId: string | null; guildId?: string | null; channelId: string | null; };
type MessageEvent = {
    id?: unknown;
    ids?: unknown;
    channel_id?: unknown;
    guild_id?: unknown;
    author?: { id?: unknown; bot?: unknown; system?: unknown; };
    edited_timestamp?: unknown;
    webhook_id?: unknown;
};
type ChannelEvent = Pick<MessageEvent, "id" | "guild_id"> & { parent_id?: unknown; nsfw?: unknown; };
type GatewayEventKind = "create" | "edit" | "delete";
type MessageOrigin = { author: string; webhookId?: string; };
type CaptureEvent = MessageOrigin & { id: string; bot?: boolean; } & (
    { kind: "create" | "edit"; edited: string | null; metadataRevision?: object; } | { kind: "watch"; }
);
type JournalEvent = CaptureEvent | { kind: "delete"; id: string; };
type Tracked = MessageOrigin & {
    bot: boolean; text: string; edited: string | null; mention?: ConfirmedMention; media?: number;
    attachments?: MessageLogEntry["attachments"]; metadataRevision?: object;
};
type JournalRead = { event: JournalEvent; revoked: boolean; };
type Journal = {
    scope: MessageLogPlace;
    excludedAuthors: ReadonlySet<string>;
    excludedChannels: readonly string[];
    allowedAuthors?: ReadonlySet<string>;
    ignoreBots: boolean;
    ignoreWebhooks: boolean;
    cacheLimit: number;
    detectGhostPings: boolean;
    indexMedia: boolean;
    metadataUpdates: Map<string, object>;
    inlineDeleted: Set<string>;
    until: number;
    tracked: Map<string, Tracked>;
    events: MessageLogEntry[];
    disabledDiffs: Set<string>;
    pending: JournalEvent[];
    processing: boolean;
    reading?: JournalRead;
    revision: number;
};
type Context = Place & { reply(text: string): void; subcommand?: string[]; options?: Record<string, unknown>; };
type MenuContext = {
    target: "user" | "channel" | "guild"; id: string; userId?: string; channelId?: string; guildId?: string; currentUserId: string | null;
};
type MessageContext = Place & { messageId: string; message?: MessageEvent & {
    type?: number; flags?: number; deleted?: unknown; deleted_at?: unknown; redacted?: unknown;
}; };
type InlineContext = { messageId: string; channelId?: string | null; guildId?: string | null; currentUserId?: string | null; };
type InlineAccessory = { (): void; update?(messageId?: string): void; };
type AuthorHistorySelection = { author: string; scope: MessageLogPlace; } & (
    { live: Journal; saved?: never; } | { live?: never; saved: MessageLogSnapshot; }
);
type HistorySource = { live: Journal; stored?: never; } | { live?: never; stored: MessageLogSnapshot; };
type ImportedHistory = { live: Journal; entries: ImportedLogEntry[]; expiresAt: number; };
type CommandOption = { name: string; description: string; type: "text"; maxLength: number; choices?: { name: string; value: string; }[]; };
type HistoryView = { filter: MessageLoggerHistoryFilter; messageId?: string; sortNewest?: boolean; };
type LoggerPreferences = Partial<Record<
    "enabled" | "logDeletes" | "logEdits" | "ignoreBots" | "ignoreWebhooks" | "ignoreSelf" | "ignoreSelfEdits"
    | "showEditDiffs" | "separatedDiffs" | "sortNewest" | "inlineEdits" | "showOrigin", boolean
>> & Partial<Record<MessageLoggerExclusionKey, string>> & { pageSize?: number; cacheLimit?: number; };
type CaptureListKey = MessageLoggerExclusionKey | "whitelistedIds";
type SettingKey = "messageLoggerEnabled" | "messageLoggerPrivateChannels" | "messageLoggerLogDeletes" | "messageLoggerLogEdits"
    | "messageLoggerIgnoreBots" | "messageLoggerIgnoreWebhooks" | "messageLoggerIgnoreSelf" | "messageLoggerIgnoreSelfEdits"
    | "messageLoggerShowEditDiffs" | "messageLoggerSeparatedDiffs" | "messageLoggerDetectGhostPings" | "messageLoggerSortNewest"
    | "messageLoggerIndexMedia" | "messageLoggerShowOrigin";
type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
type Select = { type: "select"; title: string; default: string; options: { label: string; value: string; }[]; onChange?(): void; };
type SettingButton = { type: "button"; title: string; onPress(): void; };
type LocalSetting =
    | "messageLoggerSaveSnapshot" | "messageLoggerOpenSnapshot" | "messageLoggerDeleteSnapshot" | "messageLoggerEditExclusions"
    | "messageLoggerEditInclusions" | "messageLoggerImportHistory" | "messageLoggerClearAccountHistory" | "messageLoggerLibrary" | "messageLoggerRestoreSnapshot";
type ArchiveAction = "save" | "open" | "erase";
type FileDownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type HistoryPage = {
    title: string;
    sections: (MessageLogSection | { type: "input"; label: string; initial?: string; maxLength: number; onSubmit(text: string): void; })[];
    onClose?(): void;
};
interface Host {
    readLocale?(): MidnightcordLocale;
    settings: { define(schema: Record<SettingKey, Switch> & Record<"messageLoggerOpen" | "messageLoggerClear", SettingButton>
        & Partial<Record<LocalSetting, SettingButton>> & {
            messageLoggerPageSize: Select; messageLoggerCacheLimit: Select; messageLoggerArchiveRetention?: Select; messageLoggerInlineEdits?: Switch;
        }):
        Readonly<Record<Exclude<SettingKey, "messageLoggerSortNewest">, boolean> & {
            messageLoggerPageSize: string; messageLoggerCacheLimit: string; messageLoggerArchiveRetention?: string; messageLoggerInlineEdits?: boolean;
        }>
        & { messageLoggerSortNewest: boolean; }; };
    commands?: { register(command: {
        name: string; description: string; subcommands: { name: string; description: string; options?: CommandOption[]; }[];
        execute(args: string, context: Context): void;
    }): void | (() => void); };
    gateway?: Partial<Record<
        "messageCreate" | "messageUpdate" | "messageDelete" | "messageDeleteBulk" | "channelUpdate" | "channelDelete" | "guildDelete", unknown
    >>;
    hook?(signal: unknown, hooks: { after(payload: MessageEvent, ok: boolean): void; }): void;
    stores?: Parameters<typeof createMessageLoggerCache>[0];
    storage?: MessageLogArchiveStorage;
    sleep?(milliseconds: number): Promise<void>;
    ui: {
        currentPlace?(): Place;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: HistoryPage): { revoke(): void; };
        addMenuAction?(options: {
            target: MenuContext["target"]; label: string; visible(context: MenuContext): boolean; onPress(context: MenuContext): void;
        }): void | (() => void);
        addMessageAction?(options: {
            label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void;
        }): void | (() => void);
        addMessageAccessory?(options: {
            placement: "content"; render(context: InlineContext): Promise<string | undefined> | undefined;
        }): InlineAccessory;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        openUrl?(url: string): void;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<FileDownloadResult>;
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Journal des messages";
const lifetime = 30 * 60_000;
const maxEntries = 80;
const maxPending = 64;
const maxBatch = 100;
const maxLiveExportBytes = 1_048_576;
const namedSearch = { namedAuthors: true, namedLocations: true };
const exclusionsTitle = "Exclusions du journal";
const inclusionsTitle = "Liste d’autorisation du journal";
const inclusionFields = [{ key: "whitelistedIds", label: "Identifiants autorisés" }] as const;
const exclusionMenuTargets = [
    { target: "user", identity: "userId", key: "ignoreUsers", label: "cet auteur" },
    { target: "channel", identity: "channelId", key: "ignoreChannels", label: "ce salon" },
    { target: "guild", identity: "guildId", key: "ignoreGuilds", label: "ce serveur" }
] as const;
const archiveExportTitle = "Exporter la copie en JSON";
const archiveClearAccountTitle = "Effacer tous mes journaux locaux";
const verifiedArchiveAccount = `WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
)
SELECT 'verified' AS result FROM owner WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?1 LIMIT 1`;
const importAction = "Ouvrir un fichier d’historique";
const restoreAction = "Restaurer une copie Midnightcord";
const localizedLogFilters = { all: "all", edit: "edits", delete: "deletions", ghost: "deletedMentions" } as const;
const importedLifetime = 2 * 60_000;
const exclusionsPrefix = "midnightcord.message-journal-exclusions.v1:";
const inclusionsPrefix = "midnightcord.message-journal-inclusions.v1:";
const defaultView: HistoryView = { filter: { kind: "all" } };
const discordWebhookEndpoint = /\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\//iu;

function observedOrigin(message: MessageEvent): MessageOrigin | undefined {
    const author = message.author?.id;
    const webhookId = message.webhook_id ?? undefined;
    if (isSnowflake(author) && (webhookId === undefined || isSnowflake(webhookId))) return { author, webhookId };
}

function safeText(value: string) {
    const secrets = inspectSecretText(value);
    if (secrets === "tooLong" || secrets.length) return messageLoggerRedactedText;
    const routes = value.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\\\//g, "/").replace(/%2f/gi, "/");
    if (discordWebhookEndpoint.test(routes)) return messageLoggerRedactedText;
    return value.replace(/[\p{Bidi_Control}\uD800-\uDFFF]/gu, "").slice(0, 4_000).replace(/[\uD800-\uDBFF]$/u, "");
}

const timelineLinks = /\b(?:www\.|[\p{L}\d.-]+[.\u3002\uff61][\p{L}]{2,}\b)|[a-z][a-z\d+.-]*:\/\/|\/\/\S|(?:%2f|%3a)|\/(?:ephemeral-)?attachments\//iu;

function containsHiddenLogText(normalized: string) {
    const compact = normalized.replace(/[\p{Cf}\p{Cc}]/gu, "");
    return compact.includes("||") || timelineLinks.test(compact) || safeText(compact) === messageLoggerRedactedText;
}

function timelinePreview(value: string) {
    const normalized = value.normalize("NFKC");
    if (containsHiddenLogText(normalized)) return messageLoggerRedactedText;
    const cleaned = safeText(normalized).replace(/[\p{Cf}\p{Cc}\u2028\u2029]/gu, " ").replace(/\s+/gu, " ")
        .replace(/<[@#][!&]?[1-9]\d{16,19}>/gu, "[mention masquée]").trim();
    return cleaned.length > 150 ? cleaned.slice(0, 149).replace(/[\uD800-\uDBFF]$/u, "") + "…" : cleaned;
}

export function registerMessageLogger(host: Host, preferences: LoggerPreferences = {}) {
    const { gateway, ui, commands, stores } = host;
    const journalLanguage = () => host.readLocale?.().language ?? "fr";
    if (!gateway?.messageCreate || !gateway.messageUpdate || !gateway.messageDelete || typeof stores?.sql !== "function"
        || typeof host.hook !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.sleep !== "function") return;
    const cache = stores;
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const copy = typeof ui.copy === "function" ? ui.copy.bind(ui) : undefined;
    const openUrl = typeof ui.openUrl === "function" && ui.supportsRevocablePageOnClose === true ? ui.openUrl.bind(ui) : undefined;
    const offer = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const choose = typeof ui.chooseLocalFile === "function" && ui.supportsRevocablePageOnClose === true ? ui.chooseLocalFile.bind(ui) : undefined;
    const sleep = host.sleep.bind(host);
    const read = createMessageLoggerCache(cache);
    const storage = host.storage;
    const canStoreExclusions = typeof storage?.get === "function" && typeof storage.set === "function";
    const archive = canStoreExclusions && typeof storage.delete === "function" && typeof storage.keys === "function"
        ? createMessageLogArchive(storage, safeText) : undefined;
    let account: string | null | undefined;
    let active = true;
    let journal: Journal | undefined;
    let consent: object | undefined;
    let archiveOperation: object | undefined;
    let liveExportOperation: object | undefined;
    let importOperation: object | undefined;
    let importedView: ImportedHistory | undefined;
    let archiveRetentionRevision = {};
    let savedView: MessageLogSnapshot | undefined;
    let library: ReturnType<typeof createMessageLoggerLibrary> | undefined;
    const supportsLibrary = ui.supportsRevocablePageOnClose === true && ui.supportsRevocablePageInput === true;
    let liveEraseOperation: object | undefined;
    let authorMenuSelection: AuthorHistorySelection | undefined;
    let authorMenuRequest: object | undefined;
    let page: { revoke(): void; } | undefined;
    let refreshLiveView: ((expected: Journal) => void) | undefined;
    let checkNamedHistory: { source: Journal | MessageLogSnapshot; check(): Promise<void>; } | undefined;
    let exclusionPage: { revoke(): void; } | undefined;
    let exclusionView = 0;
    let exclusionMenuRevision = {};
    let view = 0;
    let inlineAccessory: InlineAccessory | undefined;
    let inlineScopeCheck: object | undefined;
    let diffSettingsRevision = {};
    const settings = host.settings.define({
        messageLoggerEnabled: {
            type: "switch", title: "Autoriser un journal local des messages", default: preferences.enabled === true, onChange: stop
        },
        messageLoggerPrivateChannels: {
            type: "switch", title: "Autoriser le journal dans mes messages privés", default: false, onChange: stop
        },
        messageLoggerLogEdits: { type: "switch", title: "Consigner les modifications", default: preferences.logEdits !== false, onChange: syncInline },
        messageLoggerLogDeletes: { type: "switch", title: "Consigner les suppressions", default: preferences.logDeletes !== false },
        messageLoggerDetectGhostPings: {
            type: "switch", title: "Repérer les mentions supprimées", default: false, onChange: stop
        },
        messageLoggerIndexMedia: {
            type: "switch", title: "Filtrer par type de pièce jointe ou d’aperçu", default: false, onChange: stop
        },
        messageLoggerIgnoreBots: {
            type: "switch", title: "Ignorer les messages des bots", default: preferences.ignoreBots !== false, onChange: stop
        },
        messageLoggerIgnoreWebhooks: {
            type: "switch", title: "Ignorer les messages des webhooks", default: preferences.ignoreWebhooks !== false, onChange: stop
        },
        messageLoggerIgnoreSelf: { type: "switch", title: "Ignorer mes messages", default: preferences.ignoreSelf === true, onChange: () => redrawInline() },
        messageLoggerIgnoreSelfEdits: { type: "switch", title: "Ignorer mes propres modifications", default: preferences.ignoreSelfEdits === true, onChange: () => redrawInline() },
        ...(typeof ui.addMessageAccessory === "function" && {
            messageLoggerInlineEdits: {
                type: "switch" as const, title: "Afficher les anciennes versions sous les messages",
                default: preferences.inlineEdits === true, onChange: syncInline
            }
        }),
        messageLoggerShowEditDiffs: {
            type: "switch", title: "Mettre en évidence le texte ajouté et retiré", default: preferences.showEditDiffs === true, onChange: refreshDiffs
        },
        messageLoggerSeparatedDiffs: {
            type: "switch", title: "Séparer les ajouts et les retraits", default: preferences.separatedDiffs === true, onChange: refreshDiffs
        },
        messageLoggerShowOrigin: {
            type: "switch", title: "Afficher l’origine des messages dans le journal", default: preferences.showOrigin === true, onChange: close
        },
        messageLoggerSortNewest: {
            type: "switch", title: "Afficher les événements les plus récents d’abord", default: preferences.sortNewest !== false, onChange: close
        },
        messageLoggerCacheLimit: {
            type: "select", title: "Messages maximum suivis en mémoire",
            default: String(isMessageLoggerCacheLimit(preferences.cacheLimit) ? preferences.cacheLimit : messageLoggerDefaultCacheLimit),
            options: messageLoggerCacheLimits.map(limit => ({ label: String(limit), value: String(limit) })), onChange: stop
        },
        messageLoggerPageSize: {
            type: "select", title: "Événements par page dans le journal",
            default: String(isMessageLoggerPageSize(preferences.pageSize) ? preferences.pageSize : messageLoggerPageSizes[0]),
            options: messageLoggerPageSizes.map(size => ({ label: String(size), value: String(size) })), onChange: close
        },
        ...(canStoreExclusions && ui.supportsRevocablePageInput === true && {
            messageLoggerEditExclusions: { type: "button" as const, title: exclusionsTitle, onPress: openExclusions }
        }),
        ...(canStoreExclusions && ui.supportsRevocablePageInput === true && ui.supportsRevocablePageOnClose === true && {
            messageLoggerEditInclusions: { type: "button" as const, title: inclusionsTitle, onPress: openInclusions }
        }),
        messageLoggerOpen: { type: "button", title: "Ouvrir le journal des messages", onPress: openJournal },
        messageLoggerClear: {
            type: "button", title: "Arrêter et effacer le journal des messages", onPress() {
                stop();
                ui.toast?.("Journal des messages effacé.");
            }
        },
        ...(choose && {
            messageLoggerImportHistory: {
                type: "button" as const, title: importAction, onPress() { void importHistory(); }
            }
        }),
        ...(archive && {
            messageLoggerArchiveRetention: {
                type: "select" as const, title: "Durée de conservation des nouvelles copies du journal",
                default: String(messageLogArchiveLifetimeMs),
                options: messageLogArchiveRetentions.map(({ label, milliseconds }) => ({ label, value: String(milliseconds) })),
                onChange() { archiveRetentionRevision = {}; }
            },
            messageLoggerSaveSnapshot: {
                type: "button" as const, title: "Enregistrer l’historique de ce salon", onPress() { void manageArchive("save"); }
            },
            messageLoggerOpenSnapshot: {
                type: "button" as const, title: "Ouvrir l’historique enregistré de ce salon", onPress() { void manageArchive("open"); }
            },
            ...(supportsLibrary && { messageLoggerLibrary: {
                type: "button" as const, title: messageLoggerLibraryTitle, onPress() { library?.browse(); }
            } }),
            ...(choose && { messageLoggerRestoreSnapshot: {
                type: "button" as const, title: restoreAction, onPress() { void restoreArchive(); }
            } }),
            messageLoggerDeleteSnapshot: {
                type: "button" as const, title: "Effacer l’historique enregistré de ce salon", onPress() { void manageArchive("erase"); }
            },
            messageLoggerClearAccountHistory: {
                type: "button" as const, title: archiveClearAccountTitle, onPress() { void clearAccountHistory(); }
            }
        })
    });

    if (archive && supportsLibrary) library = createMessageLoggerLibrary({
        archive, sleep, open,
        place: archivePlace, ownsCache: ownsArchiveCache,
        channelLocation: archiveChannelLocation,
        eraseDisplayed(request) { void eraseLibraryMessages(request); },
        ...(offer && { exportMessage(request: SavedMessageExport) {
            void exportSavedSnapshot(request);
        } }),
        ...(copy && { copyVersion({ snapshot, entry, isDisplayed, authorize }: SavedMessageVersion) {
            if (snapshot.entries.includes(entry)) void copyLogVersion(entry, snapshot.scope, isDisplayed, authorize);
        } }),
        ...(openUrl && { openVersion({ snapshot, entry, isDisplayed, authorize }: SavedMessageVersion, destination: MessageLoggerDestination) {
            if (snapshot.entries.includes(entry)) void openLogDestination(entry, snapshot.scope, () => destination, isDisplayed, authorize);
        } }),
        dismissHistoryPage() {
            savedView = undefined;
            dismissHistoryPage();
            closeExclusions();
        },
        displayOptions() {
            return {
                language: journalLanguage(), newest: settings.messageLoggerSortNewest !== false,
                showEditDiffs: settings.messageLoggerShowEditDiffs,
                separatedDiffs: settings.messageLoggerSeparatedDiffs,
                pageSize: messageLoggerPageSizes.find(size => String(size) === settings.messageLoggerPageSize)
            };
        },
        toast(message) { ui.toast?.(message); }
    });

    function archivePlace() {
        if (!active || !settings.messageLoggerEnabled) return;
        try {
            const { currentUserId, channelId = null, guildId = null } = getPlace();
            if (!isSnowflake(currentUserId) || (account !== undefined && account !== currentUserId)
                || (channelId !== null && !isSnowflake(channelId)) || (guildId !== null && !isSnowflake(guildId))) return;
            return { accountId: currentUserId, channelId, guildId };
        } catch { }
    }

    async function ownsArchiveCache(accountId: string) {
        const rows = await cache.sql<{ result: unknown; }>(verifiedArchiveAccount, accountId);
        return rows.length === 1 && rows[0].result === "verified";
    }

    async function archiveChannelLocation(
        scope: MessageLogPlace, place: { accountId: string; }, authorIds?: readonly string[], includePrivateOrigin = false
    ): Promise<MessageLogLocation | undefined> {
        if (scope.accountId !== place.accountId) return;
        const channels = readCaptureList(scope.accountId, "ignoreChannels");
        const guilds = readCaptureList(scope.accountId, "ignoreGuilds");
        if (!channels || !guilds || channels.ids.has(scope.channelId)
            || (scope.guildId !== null && guilds.ids.has(scope.guildId))) return;
        if (scope.guildId === null && !sameLogScope(scope, selected())) return;
        if ((scope.guildId === null || channels.ids.size > 0)
            && await verifyMessageLoggerCapture(cache, scope, [...channels.ids]) !== "verified") return;
        if (scope.guildId === null) {
            if (!sameLogScope(scope, selected())) return;
            const privateOrigin = includePrivateOrigin ? await readMessageLogPrivateOrigin(cache, scope) : undefined;
            if (sameLogScope(scope, selected())) return { label: "Conversation privée active", privateOrigin };
            return;
        }
        return readMessageLogLibraryChannel(cache, { ...scope, guildId: scope.guildId }, authorIds);
    }

    function selected(requireEnabled = true): MessageLogPlace | undefined {
        if (!active || (requireEnabled && !settings.messageLoggerEnabled)) return;
        try {
            const place = getPlace();
            const { currentUserId, channelId, guildId } = place;
            if (!isSnowflake(currentUserId) || !isSnowflake(channelId) || (account !== undefined && account !== currentUserId)) return;
            if (isSnowflake(guildId)) return { accountId: currentUserId, channelId, guildId };
            if (guildId == null && (!requireEnabled || settings.messageLoggerPrivateChannels === true)) {
                return { accountId: currentUserId, channelId, guildId: null };
            }
        } catch { }
    }

    function exclusionsAccount() {
        if (!active) return;
        try {
            const id = getPlace().currentUserId;
            if (isSnowflake(id) && (account === undefined || account === id)) return id;
        } catch { }
    }

    function captureListStorageKey(accountId: string, key: CaptureListKey) {
        return key === "whitelistedIds" ? inclusionsPrefix + accountId : exclusionsPrefix + accountId + ":" + key;
    }

    function readCaptureList(accountId: string, key: CaptureListKey) {
        try {
            const stored = canStoreExclusions ? storage.get(captureListStorageKey(accountId, key)) : undefined;
            const configured = stored === undefined && key !== "whitelistedIds" ? preferences[key] : stored;
            return parseMessageLoggerExclusions(configured === undefined ? "" : configured);
        } catch { }
    }

    function saveCaptureList(accountId: string, key: CaptureListKey, value: string) {
        if (!canStoreExclusions) return false;
        try { storage.set(captureListStorageKey(accountId, key), value); }
        catch {
            ui.toast?.(key === "whitelistedIds" ? "Impossible d’enregistrer la liste d’autorisation." : "Impossible d’enregistrer la liste d’exclusions.");
            return false;
        }
        stop();
        return true;
    }

    function closeExclusions() {
        exclusionView++;
        const previous = exclusionPage;
        exclusionPage = undefined;
        try { previous?.revoke(); } catch { }
    }

    function openExclusions() { openCaptureLists(false); }

    function openInclusions() { openCaptureLists(true); }

    function openCaptureLists(inclusions: boolean) {
        if (!canStoreExclusions) return;
        const id = exclusionsAccount();
        if (!id) return ui.toast?.(inclusions ? "Connecte un compte Discord pour régler la liste d’autorisation."
            : "Connecte un compte Discord pour régler les exclusions.");
        library?.close();
        closeExclusions();
        const generation = exclusionView;
        const currentEditor = () => generation === exclusionView && id === exclusionsAccount();
        const fields = (inclusions ? inclusionFields : messageLoggerExclusionFields)
            .map(field => ({ ...field, list: readCaptureList(id, field.key) }));
        const sections: HistoryPage["sections"] = [{
            type: "text",
            text: `Sépare jusqu’à ${messageLoggerMaxExcludedIds} identifiants Discord par des virgules. ` + (inclusions
                ? "Une liste renseignée limite le suivi aux auteurs, salons ou serveurs indiqués. Une liste vide rétablit le suivi habituel du salon confirmé."
                : "Une liste vide retire ses exclusions.")
        }];
        if (fields.some(field => !field.list)) {
            sections.push({ type: "text", text: "Corrige les listes marquées comme invalides pour démarrer le journal." });
        }
        for (const { key, label, list } of fields) {
            sections.push({
                type: "input", label: list ? label : label + " (liste invalide)", initial: list?.value ?? "",
                maxLength: messageLoggerMaxExclusionLength,
                onSubmit(input) {
                    if (!currentEditor()) return;
                    const next = parseMessageLoggerExclusions(input);
                    if (!next) return ui.toast?.("Saisis une liste d’identifiants Discord valides, séparés par des virgules.");
                    if (next.value === readCaptureList(id, key)?.value) return;
                    if (saveCaptureList(id, key, next.value) && currentEditor()) openCaptureLists(inclusions);
                }
            });
        }
        try {
            const shown = open({ title: inclusions ? inclusionsTitle : exclusionsTitle, sections, onClose() {
                if (currentEditor()) {
                    exclusionView++;
                    exclusionPage = undefined;
                }
            } });
            if (currentEditor()) exclusionPage = shown;
            else shown.revoke();
        } catch { }
    }

    function forgetHistoryPage() {
        view++;
        if (importedView) importedView.entries.length = 0;
        importedView = undefined;
        authorMenuSelection = undefined;
        authorMenuRequest = undefined;
        liveEraseOperation = undefined;
        page = undefined;
        refreshLiveView = undefined;
        checkNamedHistory = undefined;
    }

    function dismissHistoryPage() {
        const previous = page;
        forgetHistoryPage();
        try { previous?.revoke(); } catch { }
    }

    function close() {
        library?.close();
        dismissHistoryPage();
    }

    function stop() {
        consent = undefined;
        exclusionMenuRevision = {};
        archiveOperation = undefined;
        savedView = undefined;
        const previous = journal;
        journal = undefined;
        inlineScopeCheck = undefined;
        removeInline();
        if (previous) {
            previous.tracked.clear();
            previous.metadataUpdates.clear();
            previous.inlineDeleted.clear();
            previous.pending.length = 0;
            previous.events.length = 0;
            previous.disabledDiffs.clear();
        }
        close();
    }

    function ignoresBots() {
        return settings.messageLoggerIgnoreBots !== false;
    }

    function ignoresWebhooks() {
        return settings.messageLoggerIgnoreWebhooks !== false;
    }

    function currentCacheLimit() {
        return messageLoggerCacheLimits.find(limit => String(limit) === settings.messageLoggerCacheLimit);
    }

    function current(expected: Journal) {
        if (journal !== expected) return false;
        if (Date.now() >= expected.until || expected.ignoreBots !== ignoresBots() || expected.ignoreWebhooks !== ignoresWebhooks()
            || expected.cacheLimit !== currentCacheLimit() || !sameLogScope(expected.scope, selected())) {
            stop();
            return false;
        }
        return true;
    }

    function redrawInline(messageId?: string) {
        try { inlineAccessory?.update?.(messageId); } catch { }
    }

    function removeInline() {
        const remove = inlineAccessory;
        inlineAccessory = undefined;
        try { remove?.(); } catch { }
    }

    function syncInline() {
        if (!journal || inlineScopeCheck || !settings.messageLoggerInlineEdits || !settings.messageLoggerLogEdits) return removeInline();
        if (inlineAccessory) return;
        try {
            const accessory = ui.addMessageAccessory?.({ placement: "content", render: inlineHistory });
            if (typeof accessory?.update === "function") inlineAccessory = accessory;
            else accessory?.();
        } catch { }
    }

    function refreshDiffs() {
        diffSettingsRevision = {};
        close();
        redrawInline();
    }

    function recheckChannel(event: ChannelEvent, ok: boolean) {
        if (ok === true && event?.guild_id == null && savedView?.scope.guildId === null
            && event?.id === savedView.scope.channelId) {
            savedView = undefined;
            close();
        }
        const expected = journal;
        if (ok !== true || !expected || (!inlineAccessory && !inlineScopeCheck && expected.scope.guildId !== null)
            || event?.id !== expected.scope.channelId || (event.guild_id != null && event.guild_id !== expected.scope.guildId)
            || !current(expected)) return;
        if (event.nsfw === true || (typeof event.parent_id === "string" && expected.excludedChannels.includes(event.parent_id))) {
            stop();
            return;
        }
        removeInline();
        const ticket = inlineScopeCheck = {};
        void sleep(messageLogCacheRetryMs).then(async () => {
            if (inlineScopeCheck !== ticket || !current(expected)) return;
            const allowed = await verifyMessageLoggerCapture(cache, expected.scope, expected.excludedChannels);
            if (inlineScopeCheck !== ticket || !current(expected)) return;
            if (allowed !== "verified") return stop();
            inlineScopeCheck = undefined;
            syncInline();
        }, () => { if (inlineScopeCheck === ticket) stop(); });
    }

    function inlineHistory(context: InlineContext) {
        const expected = journal;
        if (!expected || !settings.messageLoggerInlineEdits || !settings.messageLoggerLogEdits
            || !current(expected) || !isSnowflake(context?.messageId)) return;
        const { messageId, channelId, guildId, currentUserId } = context;
        const { scope } = expected;
        if ((channelId != null && channelId !== scope.channelId) || (guildId != null && guildId !== scope.guildId)
            || (currentUserId != null && currentUserId !== scope.accountId)) return;
        const tracked = expected.tracked.get(messageId);
        if (!tracked?.edited || !tracked.metadataRevision || tracked.metadataRevision !== expected.metadataUpdates.get(messageId)
            || expected.inlineDeleted.has(messageId) || ignoresAuthor(expected, tracked.author)
            || (settings.messageLoggerIgnoreSelfEdits && tracked.author === scope.accountId)) return;
        const editOfMessage = (entry: MessageLogEntry) => entry.kind === "edit" && entry.messageId === messageId
            && (tracked.webhookId ? entry.authorId === undefined : entry.authorId === tracked.author);
        if (!expected.events.some(editOfMessage)) return;
        const webhook = tracked.webhookId ? { id: tracked.webhookId, authorId: tracked.author } : undefined;
        const handle = inlineAccessory;
        return read(scope, messageId, expected.excludedChannels, !expected.ignoreBots, false, false, webhook).then(witness => {
            if (witness?.state !== "present" || witness.authorId !== tracked.author || witness.bot !== tracked.bot
                || witness.editedTimestamp !== tracked.edited || inlineAccessory !== handle
                || !current(expected) || expected.tracked.get(messageId) !== tracked || expected.inlineDeleted.has(messageId)
                || expected.metadataUpdates.get(messageId) !== tracked.metadataRevision
                || ignoresAuthor(expected, tracked.author) || (settings.messageLoggerIgnoreSelfEdits && tracked.author === scope.accountId)) return;
            const text = tracked.webhookId && witness.content.includes(tracked.webhookId) ? messageLoggerRedactedText : safeText(witness.content);
            if (text !== tracked.text) return;
            return messageLoggerInlineHistory(expected.events.filter(editOfMessage), {
                showEditDiffs: settings.messageLoggerShowEditDiffs,
                separatedDiffs: settings.messageLoggerSeparatedDiffs,
                disabledDiffs: expected.disabledDiffs
            });
        });
    }

    function display(expected: Journal, position = 0, selection = defaultView) {
        if (!current(expected)) return;
        savedView = undefined;
        render(() => expected.events, () => current(expected), position, selection, { live: expected });
    }

    function render(
        events: () => readonly MessageLogEntry[],
        stillOpen: () => boolean,
        position: number,
        selection: HistoryView,
        source: HistorySource
    ) {
        const { live, stored } = source;
        if (!stillOpen()) return;
        close();
        const generation = view;
        const isCurrent = () => view === generation && stillOpen();
        const scope = live ? live.scope : stored.scope;
        const search = scope.guildId !== null ? namedSearch : undefined;
        const all = events();
        const entries = selection.messageId ? all.filter(entry => entry.messageId === selection.messageId) : [...all];
        const showOrigin = settings.messageLoggerShowOrigin === true;
        const names = search && messageLoggerQueryNames(selection.filter.query ?? "", search);
        const namedLocation = names?.channelName || names?.guildName;
        const showOriginAuthors = showOrigin && scope.guildId !== null;
        const authors = names?.authorNames || showOriginAuthors
            ? [...new Set(entries.map(messageLoggerSearchableAuthor).filter(id => id !== undefined))].slice(0, maxEntries)
            : [];
        const hasEntries = () => live ? entries.every(entry => live.events.includes(entry)) : !!archive?.matchesStored(stored, Date.now());
        const readNames = entries.length && (namedLocation || authors.length || showOrigin)
            ? () => archiveChannelLocation(scope, scope, authors, showOrigin)
            : undefined;
        if (readNames) {
            const displayVerified = (location?: MessageLogLocation) => {
                if (!isCurrent()) return;
                const retained = hasEntries();
                if (retained || !showOrigin) draw(retained ? location : undefined);
            };
            void readNames().then(displayVerified, () => displayVerified());
        } else draw();

        function draw(location?: MessageLogLocation) {
            try {
                const hasLocationNames = (!names?.channelName || location?.channelName !== undefined)
                    && (!names?.guildName || location?.guildName !== undefined);
                const language = journalLanguage();
                const labelOrigin = (candidate?: MessageLogLocation) => {
                    if (!showOrigin || !candidate) return;
                    if (scope.guildId !== null) {
                        if (candidate.channelName && candidate.guildName) return candidate.label;
                        return;
                    }
                    const origin = candidate.privateOrigin;
                    return origin ? messageLoggerLabel(language, origin.kind === "group" ? "groupOrigin" : "directOrigin")
                        .replace("{name}", () => origin.name) : messageLoggerLabel(language, "privateOrigin");
                };
                const originLabel = labelOrigin(location);
                const originAuthors = showOriginAuthors ? location?.authorNames : undefined;
                const checkAuthors = names?.authorNames || !!originAuthors?.size;
                const authorizeNames = location && readNames && (namedLocation || checkAuthors || originLabel) ? async () => {
                    if (!isCurrent() || !hasEntries()) return false;
                    const current = await readNames();
                    return isCurrent() && hasEntries() && !!current
                        && (!(names?.channelName || originLabel) || current.channelName === location.channelName)
                        && (!(names?.guildName || originLabel) || current.guildName === location.guildName)
                        && (!checkAuthors || sameMessageLogAuthorNames(location.authorNames, current.authorNames))
                        && (!originLabel || (labelOrigin(current) === originLabel
                            && (location.privateOrigin?.kind !== "direct"
                                || (current.privateOrigin?.kind === "direct" && current.privateOrigin.peerId === location.privateOrigin.peerId))));
                } : undefined;
                const refresh = (next: number, nextSelection = selection) => {
                    if (isCurrent()) render(events, stillOpen, next, nextSelection, source);
                };
                const navigate = (next: number) => {
                    refresh(next);
                };
                const newest = selection.sortNewest ?? (settings.messageLoggerSortNewest !== false);
                // Equal timestamps keep their capture order for the selected direction.
                if (!newest) entries.reverse();
                entries.sort(newest ? (left, right) => right.timestamp - left.timestamp : (left, right) => left.timestamp - right.timestamp);
                const erase = (messageIds: readonly string[]) => {
                    if (live) void eraseLiveMessages(live, messageIds, position, selection, isCurrent, authorizeNames);
                    else void eraseSavedMessages(stored, messageIds, position, selection, isCurrent, authorizeNames);
                };
                const diffOptions = {
                    showEditDiffs: settings.messageLoggerShowEditDiffs,
                    separatedDiffs: settings.messageLoggerSeparatedDiffs,
                    disabledDiffs: live && new Set(live.disabledDiffs),
                    language
                };
                const rendered = filteredMessageLoggerHistoryPage(entries, selection.filter, position, navigate, {
                    ...diffOptions,
                    originLabel,
                    originAuthors,
                    scope: { ...scope, ...location },
                    search,
                    pageSize: messageLoggerPageSizes.find(size => String(size) === settings.messageLoggerPageSize),
                    eraseFrom: live ? "live" : undefined,
                    ...((copy || openUrl) && ui.supportsRevocablePageOnClose === true && {
                        versionActions(entry: MessageLogEntry) {
                            if (entry.imported) return [];
                            const retained = () => isCurrent() && (live
                                ? !inlineScopeCheck && live.events.includes(entry)
                                : !!archive?.matchesStored(stored, Date.now()));
                            const authorize = async () => {
                                const allowed = live
                                    ? await verifyMessageLoggerCapture(cache, scope, live.excludedChannels) === "verified"
                                    : await verifyMessageLogScope(cache, scope, true);
                                return allowed && retained() && (!authorizeNames || await authorizeNames());
                            };
                            const buttons = [];
                            if (copy) buttons.push({
                                label: messageLoggerLabel(language, "copyVersion"),
                                onPress() { void copyLogVersion(entry, scope, retained, authorize); }
                            });
                            if (openUrl) {
                                const destination = () => messageLoggerDestination(entry, events());
                                buttons.push({
                                    label: messageLoggerLabel(language, destination()),
                                    onPress() { void openLogDestination(entry, scope, destination, retained, authorize); }
                                });
                            }
                            return buttons;
                        }
                    }),
                    ...(live && offer && ui.supportsRevocablePageOnClose === true && {
                        exportSelection(matches: readonly MessageLogEntry[]) {
                            void exportLiveSelection(live, matches, diffOptions, isCurrent, authorizeNames);
                        }
                    })
                }, messageId => erase([messageId]), erase);
                const spec: HistoryPage = {
                    ...rendered,
                    ...(stored && { title: messageLoggerLabel(language, "archive") }),
                    ...(ui.supportsRevocablePageOnClose === true && {
                        onClose() { if (view === generation) forgetHistoryPage(); }
                    })
                };
                if (ui.supportsRevocablePageInput === true) spec.sections.push({
                    type: "text", text: messageLoggerLabel(language, "searchHelp")
                        + (search ? "\n" + messageLoggerLabel(language, "nameSearchHelp") : "")
                }, {
                    type: "input", label: messageLoggerLabel(language, "search"), maxLength: messageLoggerMaxQueryLength,
                    onSubmit(value) {
                        if (!isCurrent()) return;
                        const query = normalizeMessageLoggerQuery(value, search);
                        if (query === undefined) { ui.toast?.(messageLoggerLabel(journalLanguage(), "invalidSearch")); return; }
                        refresh(0, { ...selection, filter: { ...selection.filter, query } });
                    }
                });
                if (!selection.messageId) {
                    spec.sections.push({ type: "buttons", buttons: messageLoggerHistoryOptions.map(({ value }) => ({
                        label: messageLoggerLabel(language, localizedLogFilters[value]), onPress() {
                            refresh(0, { ...selection, filter: { ...selection.filter, kind: value } });
                        }
                    })) });
                }
                const controls = [{ label: messageLoggerLabel(language, "refresh"), onPress: () => navigate(0) }, {
                    label: messageLoggerLabel(language, newest ? "oldestFirst" : "newestFirst"),
                    onPress() {
                        if (!isCurrent()) return;
                        const next = !newest;
                        try { settings.messageLoggerSortNewest = next; } catch { }
                        refresh(0, { ...selection, sortNewest: settings.messageLoggerSortNewest === next ? undefined : next });
                    }
                }];
                if (selection.filter.query) controls.push({ label: messageLoggerLabel(language, "clearSearch"), onPress() {
                    refresh(0, { ...selection, filter: { kind: selection.filter.kind } });
                } });
                spec.sections.push({ type: "buttons", buttons: controls });
                if (stored && offer && hasLocationNames) spec.sections.push({ type: "buttons", buttons: [{
                    label: archiveExportTitle, onPress() { void exportSavedSnapshot({ snapshot: stored, isDisplayed: isCurrent, authorizeNames }); }
                }] });
                if (archive && ui.supportsRevocablePageOnClose === true) spec.sections.push({ type: "buttons", buttons: [{
                    label: archiveClearAccountTitle, danger: true, onPress() { void clearAccountHistory(isCurrent); }
                }] });
                const shown = open(spec);
                if (isCurrent()) {
                    page = shown;
                    if (live && ui.supportsRevocablePageOnClose === true) {
                        refreshLiveView = expected => { if (live === expected) refresh(position); };
                    }
                    if (authorizeNames) {
                        let ticks = 0;
                        checkNamedHistory = { source: live ?? stored, async check() {
                            if (++ticks < 5) return;
                            ticks = 0;
                            let authorized = false;
                            try { authorized = await authorizeNames(); } catch { }
                            if (!authorized && isCurrent()) dismissHistoryPage();
                        } };
                    }
                } else shown.revoke();
            } catch { }
        }
    }

    async function purgeExpiredArchive(scope: MessageLogPlace) {
        if (!archive || !sameLogScope(scope, selected(false))) return;
        try {
            if (await verifyMessageLogScope(cache, scope, true) && sameLogScope(scope, selected(false))) {
                archive.pruneExpired(scope.accountId, Date.now());
            }
        } catch { }
    }

    function openSaved(snapshot: MessageLogSnapshot, position = 0, selection = defaultView) {
        const alreadyOpen = savedView === snapshot;
        savedView = snapshot;
        const currentSaved = () => {
            if (savedView !== snapshot) return false;
            const same = sameLogScope(snapshot.scope, selected());
            const now = Date.now();
            const expired = now >= snapshot.expiresAt;
            if (same && !expired && now >= snapshot.savedAt) return true;
            savedView = undefined;
            close();
            if (same && expired) void purgeExpiredArchive(snapshot.scope);
            return false;
        };
        render(() => snapshot.entries, currentSaved, position, selection, { stored: snapshot });
        const monitor = async () => {
            while (currentSaved()) {
                try { await sleep(Math.min(1_000, Math.max(1, snapshot.expiresAt - Date.now()))); }
                catch { if (savedView === snapshot) { savedView = undefined; close(); } return; }
                if (currentSaved() && checkNamedHistory?.source === snapshot) await checkNamedHistory.check();
            }
        };
        if (!alreadyOpen) void monitor();
    }

    async function eraseLiveMessages(
        expected: Journal,
        messageIds: readonly string[],
        position: number,
        selection: HistoryView,
        isDisplayed: () => boolean,
        authorizeNames?: () => Promise<boolean>
    ) {
        if (liveEraseOperation || !isDisplayed() || !messageIds.length) return;
        const ids = new Set(messageIds);
        const targetsPresent = () => messageIds.every(id => hasHistory(expected, id));
        if (!targetsPresent()) return;
        const ticket = liveEraseOperation = {};
        const currentSelection = () => liveEraseOperation === ticket && isDisplayed();
        const verified = async () => currentSelection()
            && await verifyMessageLoggerCapture(cache, expected.scope, expected.excludedChannels) === "verified"
            && (!authorizeNames || await authorizeNames()) && currentSelection() && targetsPresent();
        const target = ids.size === 1 ? "ce message" : `ces ${ids.size} messages affichés`;
        const notice = (text: string) => { if (currentSelection()) ui.toast?.(text); };
        try {
            if (!await verified()) return notice("L’historique affiché ou l’accès au salon a changé.");
            const choice = await confirm({
                title: "Effacer du journal actif",
                text: `Effacer toutes les versions de ${target} du journal actif ?`,
                options: ["Effacer du journal actif", "Annuler"]
            });
            if (choice !== 0) return;
            if (!await verified()) return notice("L’historique affiché ou l’accès au salon a changé.");
            discardLiveMessages(expected, ids);
            display(expected, position, selection);
            ui.toast?.(`Historique de ${target} retiré du journal actif.`);
        } catch { notice("Impossible de retirer l’historique affiché du journal actif."); }
        finally { if (liveEraseOperation === ticket) liveEraseOperation = undefined; }
    }

    async function eraseSavedMessages(
        snapshot: MessageLogSnapshot,
        messageIds: readonly string[],
        position: number,
        selection: HistoryView,
        isDisplayed: () => boolean,
        authorizeNames?: () => Promise<boolean>
    ) {
        if (!archive || archiveOperation || !isDisplayed()) return;
        const { scope } = snapshot;
        const ticket = archiveOperation = {};
        const current = () => archiveOperation === ticket && isDisplayed() && sameLogScope(scope, selected());
        const verified = async () => current() && await verifyMessageLogScope(cache, scope, true)
            && (!authorizeNames || await authorizeNames()) && current();
        const notify = (text: string) => { if (current()) ui.toast?.(text); };
        const changed = () => {
            if (!current()) return;
            savedView = undefined;
            close();
            ui.toast?.("La copie enregistrée a changé. Rouvre-la pour vérifier son contenu.");
        };
        const several = messageIds.length > 1;
        const target = several ? `ces ${messageIds.length} messages affichés` : "ce message";
        const accessError = "Impossible de vérifier l’accès à ce salon.";
        try {
            if (!await verified()) return notify(accessError);
            if (!archive.matchesStored(snapshot, Date.now())) return changed();
            const choice = await confirm({
                title: several ? "Effacer les messages affichés" : "Effacer l’historique de ce message",
                text: `Effacer toutes les modifications et suppressions de ${target} de la copie enregistrée sur cet appareil ?`,
                options: ["Effacer de la copie", "Annuler"]
            });
            if (choice !== 0) return;
            if (!await verified()) return notify(accessError);
            const result = archive.eraseMessages(snapshot, messageIds, Date.now());
            if (result.status === "changed") return changed();
            if (result.snapshot) {
                openSaved(result.snapshot, position, selection);
            } else {
                savedView = undefined;
                close();
            }
            ui.toast?.(`Historique de ${target} effacé de la copie.`);
        } catch { notify(`Impossible d’effacer l’historique de ${target}.`); }
        finally { if (archiveOperation === ticket) archiveOperation = undefined; }
    }

    async function eraseLibraryMessages(request: SavedMessageErase) {
        if (!archive || archiveOperation || liveExportOperation || !request.isDisplayed() || !request.targets.length) return;
        const ticket = archiveOperation = {};
        const current = () => archiveOperation === ticket && request.isDisplayed();
        const verified = async () => current() && await request.authorize() && current();
        function reload(text: string) {
            if (!current()) return;
            ui.toast?.(text);
            request.reload();
        }
        const changed = "L’accès aux salons ou les copies enregistrées ont changé.";
        try {
            if (!await verified()) return reload(changed);
            const count = request.targets.reduce((sum, { messageIds }) => sum + messageIds.length, 0);
            const copies = request.targets.length;
            const messages = count === 1 ? "du message affiché" : `des ${count} messages affichés`;
            const choice = await confirm({
                title: messageLoggerLabel(journalLanguage(), "eraseDisplayedSavedMessages"),
                text: `Effacer toutes les versions ${messages} dans ${copies === 1 ? "une copie locale" : `${copies} copies locales`} ?`,
                options: ["Effacer ces versions", "Annuler"]
            });
            if (choice !== 0) return;
            if (!await verified()) return reload(changed);
            const result = archive.eraseSelection(request.accountId, request.targets, Date.now());
            if (result.status === "changed") return reload(changed);
            if (result.status === "partial") {
                return reload(`Impossible de terminer l’effacement. ${result.count} sur ${count} confirmés.`);
            }
            reload(count === 1 ? "Le message a été retiré de sa copie locale."
                : `Les ${count} messages ont été retirés de leurs copies locales.`);
        } catch { reload("Impossible d’effacer les messages affichés."); }
        finally { if (archiveOperation === ticket) archiveOperation = undefined; }
    }

    async function exportLiveSelection(
        expected: Journal, entries: readonly MessageLogEntry[], diffOptions: Parameters<typeof messageLoggerLiveExportText>[1],
        isDisplayed: () => boolean,
        authorizeNames?: () => Promise<boolean>
    ) {
        if (!offer || liveExportOperation || archiveOperation || !isDisplayed() || !entries.length || entries.length > maxEntries) return;
        const ticket = liveExportOperation = {};
        const currentSelection = () => liveExportOperation === ticket && isDisplayed();
        const retained = () => {
            const known = new Set(expected.events);
            return entries.every(entry => known.has(entry));
        };
        const verified = async () => currentSelection() && retained()
            && await verifyMessageLoggerCapture(cache, expected.scope, expected.excludedChannels) === "verified"
            && (!authorizeNames || await authorizeNames()) && currentSelection() && retained();
        const notify = (text: string) => { if (currentSelection()) ui.toast?.(text); };
        const unavailable = "Le filtre affiché ou l’accès au salon a changé. Actualise le journal pour réessayer.";
        let bytes: Uint8Array | undefined;
        try {
            if (!await verified()) return notify(unavailable);
            const count = entries.length;
            const choice = await confirm({
                title: messageLoggerLiveExportTitle,
                text: `Enregistrer ${count === 1 ? "l’événement affiché" : `les ${count} événements de ce filtre`} dans un fichier texte local en clair ?`
                    + (entries.some(entry => entry.attachments?.length) ? " Le fichier reprend les détails affichés des pièces jointes." : ""),
                options: ["Choisir où enregistrer", "Annuler"]
            });
            if (choice !== 0) return;
            if (!await verified()) return notify(unavailable);
            bytes = encodeSunbirdText(messageLoggerLiveExportText(entries, diffOptions), maxLiveExportBytes);
            if (!bytes) return notify("Le texte du journal dépasse la taille maximale de l’export.");
            if (!currentSelection() || !retained()) return;
            const date = new Date().toISOString().slice(0, 10);
            const pending = offer({ filename: `midnightcord-journal_${date}.txt`, data: bytes });
            // Sunbird copies the text before opening the native save dialog.
            bytes.fill(0);
            bytes = undefined;
            const result = await pending;
            if (result === "cancelled" || !await verified()) return;
            if (result === "saved") notify("Filtre du journal exporté.");
            else if (result === "exists") notify("Ce fichier existe déjà. Choisis un autre nom.");
            else notify("Impossible d’enregistrer le filtre avec le sélecteur Sunbird.");
        } catch { notify("Impossible d’exporter le filtre du journal."); }
        finally {
            bytes?.fill(0);
            if (liveExportOperation === ticket) liveExportOperation = undefined;
        }
    }

    async function exportSavedSnapshot(request: (Pick<SavedMessageExport, "snapshot" | "isDisplayed"> & {
        authorizeNames?(): Promise<boolean>;
    }) | SavedMessageExport) {
        const { snapshot, isDisplayed } = request;
        const message = "messageId" in request ? request : undefined;
        const authorizeNames = "authorizeNames" in request ? request.authorizeNames : undefined;
        if (!archive || !offer || liveExportOperation || archiveOperation || !isDisplayed()) return;
        const { scope } = snapshot;
        const ticket = archiveOperation = {};
        const current = () => archiveOperation === ticket && isDisplayed() && (!!message || sameLogScope(scope, selected()));
        const verified = async () => current() && await (message ? message.authorize() : verifyMessageLogScope(cache, scope, true))
            && (!authorizeNames || await authorizeNames()) && current();
        const notify = (text: string) => { if (current()) ui.toast?.(text); };
        const accessError = message ? "L’accès au salon ou la copie enregistrée a changé." : "Impossible de vérifier l’accès à ce salon.";
        let bytes: Uint8Array | undefined;
        try {
            if (!await verified()) return notify(accessError);
            const entries = message ? snapshot.entries.filter(entry => entry.messageId === message.messageId) : snapshot.entries;
            if (!entries.length) return;
            const selection = message ? "toutes les versions enregistrées de ce message" : "tous les événements de cette copie";
            const choice = await confirm({
                title: message ? messageLoggerLabel(journalLanguage(), "exportMessage") : archiveExportTitle,
                text: `Enregistrer ${selection} et leurs identifiants Discord dans un fichier JSON local en clair ? `
                    + (entries.some(entry => entry.attachments?.length) ? "Le fichier reprend aussi les détails des pièces jointes. " : "")
                    + "Le fichier restera sur l’appareil jusqu’à ce que tu l’effaces.",
                options: ["Choisir où enregistrer", "Annuler"]
            });
            if (choice !== 0) return;
            if (!await verified()) return notify(accessError);
            bytes = archive.exportSnapshot(snapshot, Date.now(), message?.messageId);
            if (!bytes) return notify("La copie enregistrée a changé. Rouvre-la avant de l’exporter.");
            if (!current()) return;
            const date = new Date(snapshot.savedAt).toISOString().slice(0, 10);
            const prefix = message ? "midnightcord-message" : "midnightcord-journal";
            const pending = offer({ filename: `${prefix}_${date}.json`, data: bytes });
            // The native API copies the snapshot before opening its save dialog.
            bytes.fill(0);
            bytes = undefined;
            const result = await pending;
            if (result === "cancelled" || !await verified()) return;
            if (result === "saved") notify(message ? "Versions du message exportées." : "Copie du journal exportée.");
            else if (result === "exists") notify("Ce fichier existe déjà. Choisis un autre nom.");
            else notify("Impossible d’enregistrer la copie avec le sélecteur Sunbird.");
        } catch { notify("Impossible d’exporter la copie du journal."); }
        finally {
            bytes?.fill(0);
            if (archiveOperation === ticket) archiveOperation = undefined;
        }
    }

    async function copyLogVersion(
        entry: MessageLogEntry, scope: MessageLogPlace, isDisplayed: () => boolean, authorize: () => Promise<boolean>
    ) {
        if (!copy || archiveOperation || !isDisplayed()) return;
        const ticket = archiveOperation = {};
        const current = () => archiveOperation === ticket && isDisplayed();
        const verified = async () => current() && await authorize() && current();
        const language = journalLanguage();
        const label = (key: Parameters<typeof messageLoggerLabel>[1]) => messageLoggerLabel(language, key);
        const notice = (key: "copyVersionFailed" | "copiedVersionField") => { if (current()) ui.toast?.(label(key)); };
        try {
            if (!await verified()) return notice("copyVersionFailed");
            const fields: { label: string; value: string; }[] = [];
            const addText = (key: "before" | "after" | "lastText", text: string | undefined) => {
                if (!text?.trim()) return;
                const safe = safeText(text);
                if (safe !== messageLoggerRedactedText && !containsHiddenLogText(safe.normalize("NFKC"))) {
                    fields.push({ label: label(key), value: safe });
                }
            };
            addText(entry.kind === "edit" ? "before" : "lastText", entry.before);
            if (entry.kind === "edit") addText("after", entry.after);
            const author = messageLoggerSearchableAuthor(entry);
            if (author) fields.push({ label: label("authorId"), value: author });
            fields.push(
                { label: label("messageId"), value: entry.messageId },
                { label: label("channelId"), value: scope.channelId }
            );
            if (scope.guildId) fields.push({ label: label("guildId"), value: scope.guildId });
            const choice = await confirm({
                title: label("copyVersion"), text: label("copyVersionField"),
                options: [...fields.map(field => field.label), label("cancel")]
            });
            const field = fields[choice];
            if (!field) return;
            if (!await verified()) return notice("copyVersionFailed");
            copy(field.value);
            notice("copiedVersionField");
        } catch { notice("copyVersionFailed"); }
        finally { if (archiveOperation === ticket) archiveOperation = undefined; }
    }

    async function openLogDestination(
        entry: MessageLogEntry, scope: MessageLogPlace, destination: () => MessageLoggerDestination,
        isDisplayed: () => boolean, authorize: () => Promise<boolean>
    ) {
        if (!openUrl || entry.imported || archiveOperation || !isDisplayed()
            || !isSnowflake(entry.messageId) || !isSnowflake(scope.channelId)
            || (scope.guildId !== null && !isSnowflake(scope.guildId))) return;
        const ticket = archiveOperation = {};
        const current = () => archiveOperation === ticket && isDisplayed();
        const unavailable = () => { if (current()) ui.toast?.(messageLoggerLabel(journalLanguage(), "openOriginalFailed")); };
        try {
            if (!await authorize()) return unavailable();
            if (!current()) return;
            const channel = "discord://-/channels/" + (scope.guildId ?? "@me") + "/" + scope.channelId;
            openUrl(destination() === "openOriginalMessage" ? channel + "/" + entry.messageId : channel);
        } catch { unavailable(); }
        finally { if (archiveOperation === ticket) archiveOperation = undefined; }
    }

    async function restoreArchive() {
        if (!choose || !archive || archiveOperation || importOperation) return;
        const place = archivePlace();
        if (!place) return ui.toast?.("Active le journal depuis ton compte Discord pour restaurer une copie.");
        const ticket = archiveOperation = {};
        const current = () => {
            const currentPlace = archivePlace();
            return archiveOperation === ticket && currentPlace?.accountId === place.accountId
                && currentPlace.channelId === place.channelId && currentPlace.guildId === place.guildId;
        };
        const notice = (text: string) => { if (current()) ui.toast?.(text); };
        const verified = async () => current() && await ownsArchiveCache(place.accountId) && current();
        let bytes: Uint8Array | null = null;
        try {
            if (!await verified()) return notice("Impossible de vérifier le compte des journaux enregistrés.");
            bytes = await choose({ maxBytes: messageLogRestoreMaxBytes });
            if (!bytes || !await verified()) return;
            const restored = parseMessageLoggerRestore(bytes, place.accountId, Date.now(), safeText);
            bytes.fill(0);
            bytes = null;
            if (!restored) return notice("La copie n’est pas valide pour ce compte ou sa conservation a expiré.");
            const label = (await archiveChannelLocation(restored.scope, place))?.label;
            if (!label || !await verified()) return notice("Impossible de vérifier l’accès au salon de cette copie.");
            const plan = archive.prepareRestore(restored, Date.now());
            if (plan.status === "duplicate") return notice("Les événements de cette copie sont déjà enregistrés.");
            if (plan.status === "limit") return notice("La fusion dépasserait la limite de stockage du journal.");
            if (plan.status !== "ready") return notice("Impossible de vérifier la copie enregistrée dans ce salon.");
            const count = plan.added === 1 ? "un événement" : `${plan.added} événements`;
            const expiration = new Date(plan.expiresAt).toISOString().replace("T", " ").slice(0, 19) + " UTC";
            const choice = await confirm({
                title: restoreAction,
                text: `Ajouter ${count} de ce fichier à ${label} ? Les lignes déjà enregistrées sont conservées. `
                    + `La copie restera en clair sur cet appareil jusqu’au ${expiration}.`,
                options: ["Restaurer sur cet appareil", "Annuler"]
            });
            if (choice !== 0 || !current()) return;
            if (!await archiveChannelLocation(restored.scope, place) || !await verified()) {
                return notice("L’accès au salon de cette copie a changé.");
            }
            const result = plan.save(Date.now());
            if (result === "saved") {
                if (savedView && sameLogScope(restored.scope, savedView.scope)) { savedView = undefined; close(); }
                else library?.close();
                notice(library ? "Copie du journal restaurée. Elle est disponible dans la bibliothèque." : "Copie du journal restaurée.");
            } else if (result === "limit") notice("La fusion dépasserait la limite de stockage du journal.");
            else notice("La copie enregistrée a changé ou sa conservation a expiré.");
        } catch { notice("Impossible de restaurer ce fichier d’historique."); }
        finally {
            bytes?.fill(0);
            if (archiveOperation === ticket) archiveOperation = undefined;
        }
    }

    async function importHistory() {
        if (!choose || importOperation || archiveOperation) return;
        const live = journal;
        if (!live || !current(live)) return ui.toast?.("Démarre le journal du salon avant d’ouvrir un fichier.");
        const generation = view;
        const ticket = importOperation = {};
        const permitted = () => importOperation === ticket && view === generation && current(live);
        const verified = async () => permitted()
            && await verifyMessageLoggerCapture(cache, live.scope, live.excludedChannels) === "verified" && permitted();
        const notify = (text: string) => { if (permitted()) ui.toast?.(text); };
        let bytes: Uint8Array | null = null;
        let entries: ImportedLogEntry[] | undefined;
        try {
            if (!await verified()) return notify("Impossible de vérifier l’accès à ce salon.");
            bytes = await choose({ maxBytes: messageLogImportMaxBytes });
            if (!bytes || !await verified()) return;
            entries = parseMessageLoggerImport(bytes, live.scope, Date.now(), safeText);
            bytes.fill(0);
            bytes = null;
            if (!entries) return notify("Ce fichier d’historique ne correspond pas au salon ou son format est invalide.");
            const choice = await confirm({
                title: importAction,
                text: `Afficher ${entries.length === 1 ? "un événement" : `${entries.length} événements`} déclarés dans ce fichier ? `
                    + "La copie s’affiche en mémoire pendant deux minutes au maximum.",
                options: ["Ouvrir la copie locale", "Annuler"]
            });
            if (choice !== 0 || !await verified()) return;
            beginImportedHistory(live, entries);
            entries = undefined;
        } catch { notify("Impossible d’ouvrir ce fichier d’historique."); }
        finally {
            bytes?.fill(0);
            if (entries) entries.length = 0;
            if (importOperation === ticket) importOperation = undefined;
        }
    }

    function currentImport(copy: ImportedHistory) {
        return importedView === copy && Date.now() < copy.expiresAt && current(copy.live);
    }

    async function verifyImportedHistory(copy: ImportedHistory) {
        return currentImport(copy)
            && await verifyMessageLoggerCapture(cache, copy.live.scope, copy.live.excludedChannels) === "verified"
            && currentImport(copy);
    }

    function beginImportedHistory(live: Journal, entries: ImportedLogEntry[]) {
        close();
        const copy: ImportedHistory = importedView = { live, entries, expiresAt: Date.now() + importedLifetime };
        showImportedHistory(copy, 0);
        const watch = async () => {
            try {
                while (currentImport(copy)) {
                    await sleep(Math.min(1_000, Math.max(1, copy.expiresAt - Date.now())));
                    if (!await verifyImportedHistory(copy)) return;
                }
            } finally { if (importedView === copy) close(); }
        };
        void watch().catch(() => {});
    }

    function showImportedHistory(copy: ImportedHistory, position: number) {
        if (!currentImport(copy)) return;
        const generation = ++view;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
        const shown = () => view === generation && currentImport(copy);
        const navigate = async (next: number) => {
            if (!shown()) return;
            if (await verifyImportedHistory(copy) && shown()) showImportedHistory(copy, next);
            else if (importedView === copy && view === generation) close();
        };
        const language = journalLanguage();
        const content = messageLoggerHistoryPage(copy.entries, position, next => { void navigate(next); }, { language });
        try {
            const nextPage = open({
                title: messageLoggerLabel(language, "imported"),
                sections: [
                    { type: "text", text: "Événements déclarés dans le fichier sélectionné." },
                    ...content.sections,
                    { type: "buttons", buttons: [{ label: "Fermer la copie", onPress() { if (shown()) close(); } }] }
                ],
                onClose() { if (importedView === copy && view === generation) forgetHistoryPage(); }
            });
            if (shown()) page = nextPage;
            else nextPage.revoke();
        } catch { if (importedView === copy) close(); }
    }

    async function clearAccountHistory(fromView?: () => boolean) {
        if (!archive || archiveOperation || fromView?.() === false) return;
        const id = exclusionsAccount();
        if (!id) return ui.toast?.("Compte Discord actif indisponible.");
        const ticket = archiveOperation = {};
        const expected = journal;
        const current = () => archiveOperation === ticket && id === exclusionsAccount() && journal === expected && fromView?.() !== false;
        const notice = (text: string) => { if (current()) ui.toast?.(text); };
        const verified = async () => {
            if (!current()) return false;
            const rows = await cache.sql<{ result: unknown; }>(verifiedArchiveAccount, id);
            return current() && rows.length === 1 && rows[0].result === "verified";
        };
        try {
            if (!await verified()) return notice("Impossible de vérifier le compte du journal.");
            const plan = archive.prepareEraseAccount(id);
            if (!plan) return notice("Impossible de vérifier les copies locales du journal.");
            if (!plan.count && !expected) return notice("Aucun journal local à effacer.");
            const copies = plan.count === 1 ? "la copie enregistrée" : `les ${plan.count} copies enregistrées`;
            const records = plan.count ? `Effacer ${copies} du compte Discord actif sur cet appareil ?` : "Effacer le journal actif ?";
            const choice = await confirm({
                title: archiveClearAccountTitle,
                text: records + (expected ? " La capture en cours s’arrêtera et son historique en mémoire sera effacé." : ""),
                options: ["Effacer mes journaux", "Annuler"]
            });
            if (choice !== 0 || !await verified()) return;
            const result = plan.erase();
            if (result.status === "changed") return notice("Les copies du journal ont changé. Vérifie-les avant de réessayer.");
            stop();
            if (result.status === "partial") {
                ui.toast?.(result.count ? "Certaines copies locales ont été effacées. Relance l’action pour les copies restantes."
                    : "Impossible d’effacer les copies locales.");
                return;
            }
            ui.toast?.("Journaux locaux effacés pour ce compte.");
        } catch { notice("Impossible d’effacer les journaux locaux."); }
        finally { if (archiveOperation === ticket) archiveOperation = undefined; }
    }

    async function manageArchive(action: ArchiveAction, fromMenu?: () => boolean) {
        if (!archive || archiveOperation || fromMenu?.() === false) return;
        const requireEnabled = action !== "erase";
        const scope = selected(requireEnabled);
        if (!scope) return ui.toast?.("Ouvre le salon textuel ou la conversation privée dont tu veux gérer l’historique.");
        const live = action === "save" ? journal : undefined;
        if (action === "save" && (!live || !current(live) || !live.events.length)) {
            return ui.toast?.("Aucune modification ni suppression à enregistrer pour ce salon.");
        }
        const retentionValue = settings.messageLoggerArchiveRetention;
        const retention = messageLogArchiveRetentions.find(option => String(option.milliseconds) === retentionValue);
        if (action === "save" && !retention) return ui.toast?.("Choisis une durée de conservation disponible dans les paramètres du journal.");
        const retentionRevision = archiveRetentionRevision;
        const revision = live?.revision;
        const ticket = archiveOperation = {};
        const stillSelected = () => archiveOperation === ticket && sameLogScope(scope, selected(requireEnabled))
            && fromMenu?.() !== false
            && (action !== "save" || (retentionRevision === archiveRetentionRevision && retentionValue === settings.messageLoggerArchiveRetention));
        const notify = (text: string) => { if (stillSelected()) ui.toast?.(text); };
        const verified = async () => stillSelected() && await verifyMessageLogScope(cache, scope, true) && stillSelected();
        try {
            if (!await verified()) return notify("Impossible de vérifier l’accès à ce salon.");
            if (action === "open") {
                const snapshot = archive.open(scope, Date.now());
                if (stillSelected() && snapshot) openSaved(snapshot);
                else notify("Aucun historique enregistré disponible pour ce salon.");
                return;
            }
            if (action === "erase") {
                const choice = await confirm({ title,
                    text: "Effacer définitivement l’historique enregistré de ce salon ? La session en cours est conservée.",
                    options: ["Effacer l’historique enregistré", "Annuler"] });
                if (choice !== 0 || !await verified()) return;
                if (savedView && sameLogScope(savedView.scope, scope)) { savedView = undefined; close(); }
                notify(archive.erase(scope) ? "Historique enregistré effacé." : "Aucun historique enregistré pour ce salon.");
                return;
            }
            if (!retention || !live || !current(live) || live.revision !== revision) return;
            const requested = archive.prepare(scope, live.events, Date.now(), retention.milliseconds);
            if (!requested) return notify("Aucun texte du journal ne peut être enregistré.");
            const choice = await confirm({ title,
                text: `Enregistrer ${requested.entries.length} événement${requested.entries.length === 1 ? "" : "s"} récent${requested.entries.length === 1 ? "" : "s"} de ce salon ? `
                    + "La copie remplace celle de ce salon et reste en clair dans le stockage local de Sunbird, sur cet appareil. "
                    + `Elle est consultable pendant ${retention.label} puis effacée au prochain accès vérifié à un historique.`,
                options: ["Enregistrer sur cet appareil", "Annuler"] });
            if (choice !== 0 || !await verified() || !current(live) || live.revision !== revision) return;
            const now = Date.now();
            const snapshot = archive.prepare(scope, requested.entries, now, retention.milliseconds);
            if (!snapshot) return;
            const result = archive.save(snapshot, now);
            if (result === "saved" && savedView && sameLogScope(savedView.scope, scope)) { savedView = undefined; close(); }
            notify(result === "saved" ? "Historique enregistré sur cet appareil."
                : result === "limit" ? "Limite de stockage atteinte. Efface un historique enregistré avant de réessayer." : "Impossible d’enregistrer cet historique.");
        } catch { notify("Impossible d’accéder à l’historique enregistré."); }
        finally { if (archiveOperation === ticket) archiveOperation = undefined; }
    }

    function openJournal() {
        const scope = selected();
        if (scope) void start(scope);
        else ui.toast?.("Active le journal et ouvre un salon textuel. Pour un DM, autorise aussi le journal dans les messages privés.");
    }

    async function start(scope: MessageLogPlace) {
        const privateChannel = scope.guildId === null;
        if (journal && current(journal)) {
            const existing = journal;
            if (privateChannel) {
                const allowed = await verifyMessageLoggerCapture(cache, scope, existing.excludedChannels);
                if (!current(existing)) return;
                if (allowed !== "verified") return stop();
            }
            return display(existing);
        }
        if (consent) return;
        const cacheLimit = currentCacheLimit();
        if (cacheLimit === undefined) return ui.toast?.("Choisis un nombre de messages suivis disponible dans les paramètres du journal.");
        const users = readCaptureList(scope.accountId, "ignoreUsers");
        const channels = readCaptureList(scope.accountId, "ignoreChannels");
        const guilds = readCaptureList(scope.accountId, "ignoreGuilds");
        if (!users || !channels || !guilds) return ui.toast?.("Corrige les exclusions dans les paramètres du journal.");
        const allowed = readCaptureList(scope.accountId, "whitelistedIds");
        if (!allowed) return ui.toast?.("Corrige la liste d’autorisation dans les paramètres du journal.");
        if (channels.ids.has(scope.channelId) || (scope.guildId !== null && guilds.ids.has(scope.guildId))) {
            return ui.toast?.("Ce salon ou ce serveur est exclu du journal.");
        }
        const excludedChannels = [...channels.ids];
        const allowedAuthors = allowed.ids.size && !allowed.ids.has(scope.channelId) && (scope.guildId === null || !allowed.ids.has(scope.guildId))
            ? allowed.ids : undefined;
        const ignoreBots = ignoresBots();
        const ignoreWebhooks = ignoresWebhooks();
        const detectGhostPings = settings.messageLoggerDetectGhostPings === true;
        const indexMedia = settings.messageLoggerIndexMedia === true;
        const ticket = consent = {};
        const stillSelected = () => consent === ticket && ignoreBots === ignoresBots() && ignoreWebhooks === ignoresWebhooks()
            && cacheLimit === currentCacheLimit()
            && detectGhostPings === (settings.messageLoggerDetectGhostPings === true)
            && indexMedia === (settings.messageLoggerIndexMedia === true) && sameLogScope(scope, selected());
        const scopeAllowed = async () => {
            const result = await verifyMessageLoggerCapture(cache, scope, excludedChannels);
            if (!stillSelected()) return false;
            if (result === "verified") return true;
            ui.toast?.(result === "excluded" ? "La catégorie de ce salon est exclue ou indisponible."
                : privateChannel ? "Impossible de vérifier l’accès à cette conversation privée."
                    : "Le journal est disponible dans les salons textuels de serveur pris en charge.");
            return false;
        };
        try {
            if (!await scopeAllowed()) return;
            const choice = await confirm(messageLoggerConsent(journalLanguage(), {
                direct: privateChannel, webhooks: !privateChannel && !ignoreWebhooks, mentions: detectGhostPings,
                media: indexMedia, allowlist: !!allowedAuthors, limit: cacheLimit
            }));
            if (choice !== 0 || !stillSelected()) return;
            if ((privateChannel || excludedChannels.length > 0) && (!await scopeAllowed() || !stillSelected())) return;
            const next: Journal = {
                scope, excludedAuthors: users.ids, excludedChannels, allowedAuthors, ignoreBots, ignoreWebhooks, cacheLimit, until: Date.now() + lifetime,
                detectGhostPings, indexMedia, metadataUpdates: new Map(), inlineDeleted: new Set(),
                tracked: new Map(), events: [], disabledDiffs: new Set(), pending: [], processing: false, revision: 0
            };
            journal = next;
            syncInline();
            const monitor = async () => {
                while (current(next)) {
                    try { await sleep(Math.min(1_000, Math.max(1, next.until - Date.now()))); }
                    catch { if (journal === next) stop(); return; }
                    if (current(next) && checkNamedHistory?.source === next) await checkNamedHistory.check();
                }
            };
            void monitor();
            display(next);
        } catch { }
        finally { if (consent === ticket) consent = undefined; }
    }

    function ignoresAuthor(expected: Journal, author: string) {
        return expected.excludedAuthors.has(author) || (expected.allowedAuthors !== undefined && !expected.allowedAuthors.has(author))
            || (settings.messageLoggerIgnoreSelf && author === expected.scope.accountId);
    }

    async function consume(expected: Journal, event: JournalEvent, reading: JournalRead) {
        const previous = expected.tracked.get(event.id);
        const origin = event.kind === "delete" ? previous : event;
        const author = origin?.author;
        const webhook = origin?.webhookId ? { id: origin.webhookId, authorId: origin.author } : undefined;
        if (author && ignoresAuthor(expected, author)) {
            expected.tracked.delete(event.id);
            return;
        }
        if (event.kind === "delete" && (!previous || (previous.bot && expected.ignoreBots))) return;
        if ((event.kind === "watch" || event.kind === "create") && previous) return;
        if (event.kind === "edit" && (previous?.author !== event.author || previous.webhookId !== event.webhookId
            || previous.edited === event.edited || (previous.edited && Date.parse(previous.edited) > Date.parse(event.edited ?? "")))) return;
        const activeRead = () => current(expected) && !reading.revoked;
        const readForCapture = async () => {
            const snapshot = await read(expected.scope, event.id, expected.excludedChannels, !expected.ignoreBots,
                expected.detectGhostPings && event.kind !== "delete", expected.indexMedia && event.kind !== "delete", webhook);
            if (activeRead() && snapshot?.state === "excluded") {
                stop();
                ui.toast?.("Journal arrêté : la catégorie de ce salon est exclue ou indisponible.");
            }
            return snapshot;
        };
        let witness = await readForCapture();
        if (!activeRead()) return;

        // The gateway callback can precede the cache commit. Retry only an absent row or the verified old version.
        const oldVersion = witness?.state === "present" && witness.authorId === author && witness.bot === previous?.bot
            && (event.kind === "delete" || (event.kind === "edit" && witness.editedTimestamp === previous?.edited));
        if (oldVersion || (event.kind !== "delete" && witness?.state === "absent")) {
            await sleep(messageLogCacheRetryMs);
            if (!activeRead()) return;
            witness = await readForCapture();
            if (!activeRead()) return;
        }
        if (author && ignoresAuthor(expected, author)) {
            expected.tracked.delete(event.id);
            return;
        }
        if (event.kind === "delete") {
            if (witness?.state !== "absent" || !previous) return;
            expected.tracked.delete(event.id);
            if (settings.messageLoggerLogDeletes) {
                const verifiedMetadata = expected.metadataUpdates.get(event.id) === previous.metadataRevision;
                const ghostPing = expected.detectGhostPings && verifiedMetadata ? previous.mention : undefined;
                const media = expected.indexMedia && verifiedMetadata ? previous.media : undefined;
                const attachments = expected.indexMedia && verifiedMetadata ? previous.attachments : undefined;
                append(expected, {
                    kind: "delete", messageId: event.id, timestamp: Date.now(), before: previous.text,
                    ...(!previous.webhookId && { authorId: previous.author }), ...(ghostPing && { ghostPing }),
                    ...(media !== undefined && { media }), ...(attachments && { attachments })
                });
            }
            return;
        }
        if (witness?.state !== "present" || witness.authorId !== event.author
            || (event.bot !== undefined && witness.bot !== event.bot) || (previous && witness.bot !== previous.bot)
            || (event.kind !== "watch" && witness.editedTimestamp !== event.edited)) {
            if (event.kind === "edit" && expected.tracked.delete(event.id)
                && settings.messageLoggerInlineEdits && hasHistory(expected, event.id)) redrawInline(event.id);
            return;
        }
        const text = webhook && witness.content.includes(webhook.id) ? messageLoggerRedactedText : safeText(witness.content);
        expected.tracked.delete(event.id);
        expected.tracked.set(event.id, {
            author: event.author, webhookId: event.webhookId, bot: witness.bot, text, edited: witness.editedTimestamp,
            ...(witness.mention && { mention: witness.mention }), ...(witness.media !== undefined && { media: witness.media }),
            ...(witness.attachments && { attachments: witness.attachments }),
            metadataRevision: event.kind === "edit" ? event.metadataRevision : undefined
        });
        if (expected.tracked.size > expected.cacheLimit) {
            const evicted = expected.tracked.keys().next().value!;
            expected.tracked.delete(evicted);
            pruneMetadataRevision(expected, evicted);
            if (settings.messageLoggerInlineEdits && hasHistory(expected, evicted)) redrawInline(evicted);
        }
        if (event.kind === "watch") ui.toast?.("Ce message est suivi pendant la session du journal.");
        if (event.kind === "edit" && previous && text !== previous.text && settings.messageLoggerLogEdits
            && (!settings.messageLoggerIgnoreSelfEdits || event.author !== expected.scope.accountId)) {
            const verifiedMetadata = expected.indexMedia && expected.metadataUpdates.get(event.id) === event.metadataRevision;
            const media = verifiedMetadata ? witness.media : undefined;
            const attachments = verifiedMetadata ? witness.attachments : undefined;
            append(expected, {
                kind: "edit", messageId: event.id, timestamp: Date.now(), before: previous.text, after: text,
                ...(!webhook && { authorId: witness.authorId }), ...(media !== undefined && { media }), ...(attachments && { attachments })
            });
        } else if (event.kind === "edit" && inlineAccessory && hasHistory(expected, event.id)) {
            redrawInline(event.id);
        }
    }

    function append(expected: Journal, entry: MessageLogEntry) {
        expected.events.unshift(entry);
        const evicted = expected.events.length > maxEntries ? expected.events.pop() : undefined;
        if (evicted?.kind === "edit" && expected.disabledDiffs.has(evicted.messageId)
            && !expected.events.some(row => row.kind === "edit" && row.messageId === evicted.messageId)) {
            expected.disabledDiffs.delete(evicted.messageId);
        }
        if (settings.messageLoggerInlineEdits) {
            if (entry.kind === "edit") redrawInline(entry.messageId);
            if (evicted?.kind === "edit" && evicted.messageId !== entry.messageId) redrawInline(evicted.messageId);
        }
    }

    async function drain(expected: Journal) {
        if (expected.processing) return;
        expected.processing = true;
        try {
            while (current(expected)) {
                const event = expected.pending.shift();
                if (!event) return;
                const reading = expected.reading = { event, revoked: false };
                try { await consume(expected, event, reading); } catch { }
                finally {
                    expected.reading = undefined;
                    pruneMetadataRevision(expected, event.id);
                }
            }
        } finally { expected.processing = false; }
    }

    function hasMetadataSource(expected: Journal, id: string) {
        return expected.tracked.has(id) || (expected.reading?.event.id === id && !expected.reading.revoked)
            || expected.pending.some(event => event.id === id);
    }

    function pruneMetadataRevision(expected: Journal, id: string) {
        if ((expected.metadataUpdates.has(id) || expected.inlineDeleted.has(id)) && !hasMetadataSource(expected, id)) {
            expected.metadataUpdates.delete(id);
            expected.inlineDeleted.delete(id);
        }
    }

    function trackMetadataRevision(expected: Journal, id: string) {
        if (!hasMetadataSource(expected, id)) return;
        if (expected.metadataUpdates.size >= expected.cacheLimit + maxPending + 1 && !expected.metadataUpdates.has(id)) {
            expected.detectGhostPings = false;
            expected.indexMedia = false;
            expected.metadataUpdates.clear();
            return;
        }
        const revision = {};
        expected.metadataUpdates.set(id, revision);
        return revision;
    }

    function knownOrigin(expected: Journal, id: string): MessageOrigin | undefined {
        const tracked = expected.tracked.get(id);
        if (tracked) return tracked;
        const reading = expected.reading;
        if (reading?.event.id === id && !reading.revoked && reading.event.kind !== "delete") return reading.event;
        return expected.pending.find((event): event is CaptureEvent => event.id === id && event.kind !== "delete");
    }

    function observe(kind: GatewayEventKind, message: MessageEvent, ok: boolean) {
        const expected = journal;
        if (ok !== true || !expected || !current(expected) || message?.channel_id !== expected.scope.channelId) return;
        const privateChannel = expected.scope.guildId === null;
        const matchingGuild = privateChannel ? message.guild_id == null : message.guild_id === expected.scope.guildId;
        if (kind === "delete") {
            if (!matchingGuild) return;
            const ids = Array.isArray(message.ids) ? message.ids : [message.id];
            if (ids.length > maxBatch) return;
            const invalidated = [];
            for (const id of new Set(ids)) {
                if (!isSnowflake(id)) continue;
                if (hasMetadataSource(expected, id)) {
                    expected.inlineDeleted.add(id);
                    if (inlineAccessory && hasHistory(expected, id)) invalidated.push(id);
                }
                if (expected.pending.length < maxPending) expected.pending.push({ kind, id });
            }
            if (invalidated.length) redrawInline(invalidated.length === 1 ? invalidated[0] : undefined);
        } else {
            const id = message.id;
            if (!isSnowflake(id) || (!matchingGuild && message.guild_id != null)) return;
            const origin = observedOrigin(message) ?? (privateChannel && kind === "edit" && message.author === undefined
                && message.webhook_id == null ? knownOrigin(expected, id) : undefined);
            const bot = message.author?.bot;
            const edited = message.edited_timestamp ?? null;
            const validVersion = kind === "create" ? edited === null
                : typeof edited === "string" && edited.length <= 40 && Number.isFinite(Date.parse(edited));
            const accepted = matchingGuild && origin !== undefined
                && !(origin.webhookId && (privateChannel || expected.ignoreWebhooks))
                && !ignoresAuthor(expected, origin.author) && expected.pending.length < maxPending
                && (bot === undefined || typeof bot === "boolean") && !(bot === true && expected.ignoreBots)
                && (message.author?.system === undefined || message.author.system === false) && validVersion;
            if (kind === "edit" && (!expected.ignoreWebhooks || message.webhook_id != null)) {
                const previous = knownOrigin(expected, id);
                // A webhook edit must repeat its exact author and origin, even across a pending read.
                if (previous && (previous.webhookId || message.webhook_id != null)
                    && (!accepted || previous.author !== origin?.author || previous.webhookId !== origin?.webhookId)) {
                    discardCaptures(expected, new Set([id]));
                    return;
                }
            }
            // Partial updates also invalidate the displayed version before SQLite catches up.
            const metadataRevision = kind === "edit" ? trackMetadataRevision(expected, id) : undefined;
            if (metadataRevision && inlineAccessory && hasHistory(expected, id)) redrawInline(id);
            if (!accepted || !origin) return;
            expected.pending.push({ kind, id, ...origin, bot, edited: kind === "edit" ? edited as string : null, metadataRevision });
        }
        void drain(expected);
    }

    try {
        host.hook(gateway.messageCreate, { after(message, ok) { observe("create", message, ok); } });
        host.hook(gateway.messageUpdate, { after(message, ok) { observe("edit", message, ok); } });
        host.hook(gateway.messageDelete, { after(message, ok) { observe("delete", message, ok); } });
        if (gateway.messageDeleteBulk) host.hook(gateway.messageDeleteBulk, { after(message, ok) { observe("delete", message, ok); } });
        if (gateway.channelUpdate) host.hook(gateway.channelUpdate, { after: recheckChannel });
        if (gateway.channelDelete) host.hook(gateway.channelDelete, { after(message, ok) {
            const scope = journal?.scope ?? savedView?.scope;
            if (ok === true && scope && message?.id === scope.channelId
                && (message.guild_id == null || message.guild_id === scope.guildId)) stop();
        } });
        if (gateway.guildDelete) host.hook(gateway.guildDelete, { after(message, ok) {
            if (ok === true && journal?.scope.guildId != null && message?.id === journal.scope.guildId) stop();
        } });
    } catch { return; }
    function messageInScope(context: MessageContext) {
        const expected = journal;
        if (!expected || !current(expected)) return;
        const { messageId, message, channelId, guildId } = context;
        const { scope } = expected;
        const bot = message?.author?.bot;
        const origin = message && observedOrigin(message);
        if (!isSnowflake(messageId) || message?.id !== messageId || channelId !== scope.channelId
            || message.channel_id !== scope.channelId || (guildId != null && guildId !== scope.guildId)
            || (message.guild_id != null && message.guild_id !== scope.guildId)
            || resolveSunbirdCommandAccount(ui, context) !== scope.accountId
            || (message.type !== 0 && message.type !== 19) || !origin
            || (origin.webhookId && (scope.guildId === null || expected.ignoreWebhooks))
            || !hasVisibleMessageFlags(message.flags)
            || (message.deleted != null && message.deleted !== false) || message.deleted_at != null
            || (message.redacted != null && message.redacted !== false)
            || (bot !== undefined && typeof bot !== "boolean") || (bot === true && expected.ignoreBots)
            || (message.author?.system !== undefined && message.author.system !== false)
            || ignoresAuthor(expected, origin.author)) return;
        return { expected, messageId, origin, bot };
    }

    function hasHistory(expected: Journal, id: string) {
        return expected.events.some(entry => entry.messageId === id);
    }

    function selectMessageDiff(context: MessageContext, disabled: boolean) {
        if (!settings.messageLoggerShowEditDiffs) return;
        const found = messageInScope(context);
        if (!found) return;
        const { expected, messageId, origin } = found;
        if (expected.disabledDiffs.has(messageId) === disabled || expected.inlineDeleted.has(messageId)
            || (settings.messageLoggerIgnoreSelfEdits && origin.author === expected.scope.accountId)) return;
        const tracked = expected.tracked.get(messageId);
        const version = tracked?.metadataRevision;
        if (!tracked || !version || version !== expected.metadataUpdates.get(messageId)
            || tracked.author !== origin.author || tracked.webhookId !== origin.webhookId
            || !expected.events.some(entry => entry.kind === "edit" && entry.messageId === messageId
                && entry.authorId === (origin.webhookId ? undefined : origin.author))) return;
        return { expected, messageId, version, settingsRevision: diffSettingsRevision };
    }

    function messageDiffAction(disabled: boolean) {
        let selection: ReturnType<typeof selectMessageDiff>;
        return ui.addMessageAction?.({
            label: disabled ? "Masquer les différences de ce message" : "Afficher les différences de ce message",
            visible(context) {
                selection = selectMessageDiff(context, disabled);
                return selection !== undefined;
            },
            onPress(context) {
                const choice = selection;
                selection = undefined;
                if (!choice) return;
                const { expected, messageId, version, settingsRevision } = choice;
                const stillSelected = () => {
                    const target = selectMessageDiff(context, disabled);
                    return target?.expected === expected && target.messageId === messageId
                        && target.version === version && target.settingsRevision === settingsRevision;
                };
                if (!stillSelected()) return;
                void verifyMessageLoggerCapture(cache, expected.scope, expected.excludedChannels).then(allowed => {
                    if (allowed !== "verified" || !stillSelected()) return;
                    if (disabled) expected.disabledDiffs.add(messageId);
                    else expected.disabledDiffs.delete(messageId);
                    redrawInline(messageId);
                    refreshLiveView?.(expected);
                });
            }
        });
    }

    function discardCaptures(expected: Journal, ids: ReadonlySet<string>) {
        expected.pending = expected.pending.filter(event => !ids.has(event.id));
        if (expected.reading && ids.has(expected.reading.event.id)) expected.reading.revoked = true;
        for (const id of ids) {
            expected.tracked.delete(id);
            pruneMetadataRevision(expected, id);
            if (settings.messageLoggerInlineEdits) redrawInline(id);
        }
    }

    function discardLiveMessages(expected: Journal, ids: ReadonlySet<string>) {
        expected.revision++;
        expected.events = expected.events.filter(entry => !ids.has(entry.messageId));
        for (const id of ids) expected.disabledDiffs.delete(id);
        discardCaptures(expected, ids);
    }

    function authorMenuTarget(context: MenuContext, accountId: string) {
        return context?.target === "user" && isSnowflake(context.id) && context.userId === context.id
            && context.currentUserId === accountId ? context.id : undefined;
    }

    function hasAuthorHistory(entries: readonly MessageLogEntry[], author: string) {
        return entries.some(entry => entry.authorId === author);
    }

    function eligibleSavedAuthor(snapshot: MessageLogSnapshot, scope: MessageLogPlace, author: string) {
        const now = Date.now();
        return snapshot === savedView && sameLogScope(snapshot.scope, scope) && now >= snapshot.savedAt && now < snapshot.expiresAt
            && hasAuthorHistory(snapshot.entries, author);
    }

    function selectAuthorHistory(context: MenuContext): AuthorHistorySelection | undefined {
        const scope = selected();
        const author = scope && authorMenuTarget(context, scope.accountId);
        if (!scope || !author) return;
        const saved = savedView;
        if (archive && saved && eligibleSavedAuthor(saved, scope, author)) return { scope, author, saved };
        const live = journal;
        if (live && current(live) && hasAuthorHistory(live.events, author)) return { scope, author, live };
    }

    async function openAuthorHistory(context: MenuContext) {
        const choice = authorMenuSelection;
        authorMenuSelection = undefined;
        if (!choice || choice.author !== authorMenuTarget(context, choice.scope.accountId) || !sameLogScope(choice.scope, selected())) return;
        const { scope, author } = choice;
        const ticket = authorMenuRequest = {};
        const stillSelected = () => authorMenuRequest === ticket && sameLogScope(scope, selected());
        const selection: HistoryView = { filter: { kind: "all", query: `from:${author}` } };
        try {
            if (choice.live) {
                if (!current(choice.live) || !hasAuthorHistory(choice.live.events, author)) return;
                const verified = await verifyMessageLoggerCapture(cache, scope, choice.live.excludedChannels);
                if (verified === "verified" && stillSelected() && current(choice.live) && hasAuthorHistory(choice.live.events, author)) {
                    display(choice.live, 0, selection);
                }
            } else if (archive && !archiveOperation && eligibleSavedAuthor(choice.saved, scope, author)
                && await verifyMessageLogScope(cache, scope, true) && stillSelected() && !archiveOperation
                && eligibleSavedAuthor(choice.saved, scope, author) && archive.matchesStored(choice.saved, Date.now())) {
                openSaved(choice.saved, 0, selection);
            }
        } catch { }
        finally { if (authorMenuRequest === ticket) authorMenuRequest = undefined; }
    }

    function channelHistoryScope(context: MenuContext) {
        const scope = selected();
        if (scope && context?.target === "channel" && context.currentUserId === scope.accountId
            && context.id === scope.channelId && context.channelId === scope.channelId) return scope;
    }

    function channelHistoryAction(saved: boolean) {
        let offered: { scope: MessageLogPlace; live?: Journal; generation: number; } | undefined;
        return ui.addMenuAction?.({
            target: "channel",
            label: saved ? "Historique enregistré de ce salon" : "Historique de ce salon",
            visible(context) {
                offered = undefined;
                const scope = channelHistoryScope(context);
                if (!scope) return false;
                const live = saved ? undefined : journal;
                if (saved ? !archive : !live || !current(live)) return false;
                offered = { scope, live, generation: view };
                return true;
            },
            onPress(context) {
                const choice = offered;
                offered = undefined;
                if (!choice) return;
                const { scope, live, generation } = choice;
                const stillSelected = () => generation === view && sameLogScope(scope, channelHistoryScope(context))
                    && (!live || current(live));
                if (!stillSelected()) return;
                if (live) {
                    void verifyMessageLoggerCapture(cache, scope, live.excludedChannels).then(allowed => {
                        if (allowed === "verified" && stillSelected()) display(live);
                    });
                } else void manageArchive("open", stillSelected);
            }
        });
    }

    function guildHistoryAction(savedLibrary: NonNullable<typeof library>) {
        function guildMenuScope(context: MenuContext) {
            const scope = selected();
            if (scope && scope.guildId !== null && context?.target === "guild" && context.currentUserId === scope.accountId
                && context.id === scope.guildId && context.guildId === scope.guildId) return scope;
        }

        let offered: { scope: MessageLogPlace; generation: number; } | undefined;
        return ui.addMenuAction?.({
            target: "guild",
            label: messageLoggerLabel(journalLanguage(), "serverArchives"),
            visible(context) {
                const scope = guildMenuScope(context);
                offered = scope && { scope, generation: view };
                return offered !== undefined;
            },
            onPress(context) {
                const choice = offered;
                offered = undefined;
                if (choice?.generation === view && sameLogScope(choice.scope, guildMenuScope(context))) {
                    savedLibrary.browseGuild(choice.scope);
                }
            }
        });
    }

    function savedAuthorAction(savedLibrary: NonNullable<typeof library>) {
        let offered: { place: NonNullable<ReturnType<typeof archivePlace>>; authorId: string; generation: number; } | undefined;
        return ui.addMenuAction?.({
            target: "user",
            label: messageLoggerLabel(journalLanguage(), "authorArchives"),
            visible(context) {
                const place = archivePlace();
                const authorId = place && authorMenuTarget(context, place.accountId);
                offered = place && authorId ? { place, authorId, generation: view } : undefined;
                return offered !== undefined;
            },
            onPress(context) {
                const choice = offered;
                offered = undefined;
                if (choice?.generation === view && authorMenuTarget(context, choice.place.accountId) === choice.authorId) {
                    savedLibrary.browseAuthor(choice.place, choice.authorId);
                }
            }
        });
    }

    function captureListMenuAction(
        { target, identity, key, label }: typeof exclusionMenuTargets[number], remove: boolean, inclusions = false
    ) {
        const listKey = inclusions ? "whitelistedIds" : key;
        function identify(context: MenuContext) {
            const scope = selected();
            if (!scope || context?.target !== target || context.currentUserId !== scope.accountId
                || !isSnowflake(context.id) || context[identity] !== context.id) return;
            const id = context.id;
            if ((target === "channel" && id !== scope.channelId) || (target === "guild" && id !== scope.guildId)) return;
            const list = readCaptureList(scope.accountId, listKey);
            if (list && list.ids.has(id) === remove) return { scope, id, list, revision: exclusionMenuRevision };
        }

        let offered: ReturnType<typeof identify>;
        return ui.addMenuAction?.({
            target,
            label: inclusions
                ? (remove ? "Retirer " + label + " des autorisations du journal" : "Ajouter " + label + " aux autorisations du journal")
                : (remove ? "Retirer " + label + " des exclusions du journal" : "Exclure " + label + " du journal"),
            visible(context) {
                offered = identify(context);
                return offered !== undefined;
            },
            onPress(context) {
                const expected = offered;
                offered = undefined;
                if (!expected || expected.revision !== exclusionMenuRevision) return;
                const current = identify(context);
                if (!current || current.id !== expected.id || !sameLogScope(expected.scope, current.scope)
                    || expected.list.value !== current.list.value) return;
                const { id, list, scope } = current;
                if (remove) list.ids.delete(id);
                else list.ids.add(id);
                const next = parseMessageLoggerExclusions([...list.ids].join(", "));
                if (!next) return ui.toast?.(`Cette liste est limitée à ${messageLoggerMaxExcludedIds} ` + (inclusions ? "autorisations." : "exclusions."));
                if (!saveCaptureList(scope.accountId, listKey, next.value)) return;
                closeExclusions();
                ui.toast?.(inclusions ? (remove ? "Autorisation retirée." : "Autorisation enregistrée.")
                    : (remove ? "Exclusion retirée." : "Exclusion enregistrée."));
            }
        });
    }

    const menuActions = [
        ...(canStoreExclusions && typeof ui.addMenuAction === "function"
            ? exclusionMenuTargets.flatMap(target => [
                captureListMenuAction(target, false), captureListMenuAction(target, true),
                captureListMenuAction(target, false, true), captureListMenuAction(target, true, true)
            ]) : []),
        channelHistoryAction(false),
        ...(archive ? [channelHistoryAction(true)] : []),
        ...(library ? [guildHistoryAction(library), savedAuthorAction(library)] : []),
        ui.addMenuAction?.({
            target: "user", label: "Historique de cet auteur dans ce salon",
            visible(context) {
                authorMenuSelection = selectAuthorHistory(context);
                return authorMenuSelection !== undefined;
            },
            onPress(context) { void openAuthorHistory(context); }
        }),
        ui.addMessageAction?.({
            label: "Suivre ce message dans le journal",
            visible(context) {
                const found = messageInScope(context);
                return Boolean(found && !found.expected.tracked.has(found.messageId));
            },
            onPress(context) {
                const found = messageInScope(context);
                if (!found || found.expected.pending.length >= maxPending) return;
                const { expected, messageId, origin, bot } = found;
                expected.pending.push({ kind: "watch", id: messageId, ...origin, bot });
                void drain(expected);
            }
        }),
        ui.addMessageAction?.({
            label: "Historique de ce message",
            visible(context) {
                const found = messageInScope(context);
                return Boolean(found && hasHistory(found.expected, found.messageId));
            },
            onPress(context) {
                const found = messageInScope(context);
                if (found && hasHistory(found.expected, found.messageId)) {
                    display(found.expected, 0, { filter: { kind: "all" }, messageId: found.messageId });
                }
            }
        }),
        messageDiffAction(true),
        messageDiffAction(false),
        ui.addMessageAction?.({
            label: "Effacer l’historique de ce message",
            visible(context) {
                const found = messageInScope(context);
                return Boolean(found && hasHistory(found.expected, found.messageId));
            },
            onPress(context) {
                const found = messageInScope(context);
                if (!found || !hasHistory(found.expected, found.messageId)) return;
                const { expected, messageId } = found;
                discardLiveMessages(expected, new Set([messageId]));
                close();
                ui.toast?.("Historique de ce message effacé.");
            }
        })
    ];

    const timeline: EventTimelineSource = async accountId => {
        const expected = journal;
        if (!expected || expected.scope.accountId !== accountId || expected.scope.guildId === null || !current(expected)) return;
        const scope = { ...expected.scope, guildId: expected.scope.guildId };
        const mayShow = (entry: MessageLogEntry) => !entry.imported && expected.events.includes(entry)
            && (!entry.authorId || !ignoresAuthor(expected, entry.authorId))
            && !(entry.kind === "edit" && settings.messageLoggerIgnoreSelfEdits && entry.authorId === scope.accountId);
        const scopeReady = () => current(expected) && !inlineScopeCheck;
        const authorize = async (entries: readonly MessageLogEntry[]) => {
            if (!scopeReady()) return;
            if (await verifyMessageLoggerCapture(cache, scope, expected.excludedChannels) !== "verified" || !scopeReady()) return;
            if (await verifyMessageLogLibraryChannel(cache, scope) && scopeReady()) return entries.filter(mayShow);
        };
        const language = journalLanguage();
        return makeEventTimelineSnapshot("messages", [...expected.events].filter(mayShow), entry => {
            const before = timelinePreview(entry.before);
            const after = entry.kind === "edit" && entry.after !== undefined ? timelinePreview(entry.after) : undefined;
            const summarize = (label: "before" | "after" | "lastText", value: string) => value && messageLoggerLabel(language, label) + " · " + value;
            const detail = after === undefined ? summarize("lastText", before)
                : [summarize("before", before), summarize("after", after)].filter(Boolean).join(" · ");
            return { at: entry.timestamp, title: messageLoggerLabel(language, entry.kind === "edit" ? "edited" : "deleted"),
                detail: detail || undefined, messageKind: entry.kind };
        }, scopeReady, mayShow, authorize, { guildId: scope.guildId });
    };

    const journalCommand: Parameters<NonNullable<Host["commands"]>["register"]>[0] = {
        name: "midnightcord-journal", description: "Gérer le journal local du salon actif",
        subcommands: [
            { name: "demarrer", description: "Démarrer le journal du salon actif" },
            { name: "afficher", description: "Afficher le journal de ce salon", options: [
                { name: "type", description: "Afficher un type d’événement", type: "text", maxLength: 6, choices: [...messageLoggerHistoryOptions] },
                { name: "recherche", description: "Chercher dans le texte du journal", type: "text", maxLength: messageLoggerMaxQueryLength }
            ] },
            { name: "effacer", description: "Arrêter et effacer le journal" }
        ],
        execute(_args, context) {
            const scope = selected();
            if (!scope || context.channelId !== scope.channelId || (context.guildId != null && context.guildId !== scope.guildId)
                || resolveSunbirdCommandAccount(ui, context) !== scope.accountId) return;
            switch (context.subcommand?.[0]) {
                case "demarrer": void start(scope); break;
                case "afficher": {
                    if (!journal || !current(journal)) { context.reply("Démarre le journal pour ce salon."); break; }
                    const kind = context.options?.type ?? "all";
                    const query = normalizeMessageLoggerQuery(context.options?.recherche ?? "", scope.guildId !== null ? namedSearch : undefined);
                    if (!isMessageLoggerHistoryKind(kind) || query === undefined) {
                        context.reply("Ce filtre est indisponible.");
                        break;
                    }
                    display(journal, 0, { filter: { kind, query } });
                    break;
                }
                case "effacer":
                    stop();
                    context.reply("Journal effacé.");
                    break;
            }
        }
    };
    let removeCommand: void | (() => void);
    try { removeCommand = commands?.register?.(journalCommand); } catch { }
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        closeExclusions();
        stop();
    });
    host.onUnload(() => {
        active = false;
        closeExclusions();
        stop();
        for (const remove of menuActions) remove?.();
        removeCommand?.();
    });

    return {
        get title() { return messageLoggerLabel(journalLanguage(), "journal"); },
        get description() { return messageLoggerLabel(journalLanguage(), "description"); },
        timeline,
        buttons: [
            { get label() { return messageLoggerLabel(journalLanguage(), "open"); }, onPress: openJournal },
            ...(canStoreExclusions && ui.supportsRevocablePageInput === true && ui.supportsRevocablePageOnClose === true
                ? [{ label: inclusionsTitle, onPress: openInclusions }] : []),
            ...(choose ? [{ label: importAction, onPress() { void importHistory(); } }] : []),
            ...(choose && archive ? [{ label: restoreAction, onPress() { void restoreArchive(); } }] : []),
            ...(library ? [{ label: messageLoggerLibraryTitle, onPress: library.browse }] : []),
            ...(archive ? [{ label: archiveClearAccountTitle, onPress() { void clearAccountHistory(); } }] : [])
        ]
    };
}
