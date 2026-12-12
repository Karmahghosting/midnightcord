/*
 * Midnightcord port of IRememberYou by zoodogood and keircn.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logCacheKey, messageLogCacheRetryMs, nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Scope = { account: string; channel: string; guild: string | null; };
type MessageEvent = { id?: unknown; channel_id?: unknown; guild_id?: unknown; author?: { id?: unknown; }; type?: unknown; mentions?: unknown; };
type ArchiveEntry = { user: string; username: string; guild: string | null; guildName?: string; seenAt: number; };
type Row = { user?: unknown; username?: unknown; guildName?: unknown; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };

interface Host {
    settings: { define(schema: {
        iRememberYouEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        iRememberYouOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly iRememberYouEnabled: boolean; }; };
    storage?: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void; delete(key: string): void; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    gateway?: { messageCreate?: unknown; };
    sleep?(milliseconds: number): Promise<void>;
    on?(signal: unknown, handler: (message: MessageEvent) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): Place;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        choose?(options: { title: string; message: string; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        toast?(message: string): void;
    };
}

const title = "Contacts mentionnés et réponses";
const storagePrefix = "midnightcord.i-remember-you.v1:";
const maxEntries = 200;
const maxMentioned = 32;
const maxPending = 8;
const pageSize = 8;
const unsafeText = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;

const contactsSql = `
WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), channel AS (
    SELECT ${logCacheDocument} AS doc FROM channels WHERE k = ?2
), message AS (
    SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?5
), source AS (
    SELECT message.doc FROM message, owner, channel
    WHERE CAST(JSON_EXTRACT(owner.doc, '$.id') AS TEXT) = ?1
        AND CAST(JSON_EXTRACT(channel.doc, '$.id') AS TEXT) = ?3
        AND (JSON_EXTRACT(channel.doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(channel.doc, '$.guild_id') AS TEXT) = ?4)
        AND JSON_EXTRACT(channel.doc, '$.type') IN (0, 1, 3, 5, 10, 11, 12, 15, 16)
        AND COALESCE(JSON_TYPE(channel.doc, '$.nsfw'), 'false') = 'false'
        AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & 131072) = 0))
        AND CAST(JSON_EXTRACT(message.doc, '$.id') AS TEXT) = ?6
        AND CAST(JSON_EXTRACT(message.doc, '$.author.id') AS TEXT) = ?1
        AND CAST(JSON_EXTRACT(message.doc, '$.channel_id') AS TEXT) = ?3
        AND (JSON_EXTRACT(message.doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(message.doc, '$.guild_id') AS TEXT) = ?4)
        AND JSON_EXTRACT(message.doc, '$.type') IN (0, 19)
        AND COALESCE(JSON_TYPE(message.doc, '$.webhook_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(message.doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(message.doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(message.doc, '$.redacted'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(message.doc, '$.flags') IS NULL OR (JSON_TYPE(message.doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(message.doc, '$.flags') BETWEEN 0 AND 4294967295
            AND (JSON_EXTRACT(message.doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
), target_users AS (
    SELECT CASE WHEN entry.type = 'object' THEN entry.value END AS doc
    FROM source CROSS JOIN JSON_EACH(CASE WHEN JSON_TYPE(source.doc, '$.mentions') = 'array'
        AND JSON_ARRAY_LENGTH(source.doc, '$.mentions') BETWEEN 1 AND ${maxMentioned}
        THEN JSON_EXTRACT(source.doc, '$.mentions') END) AS entry
    UNION ALL
    SELECT JSON_EXTRACT(source.doc, '$.referenced_message.author') AS doc FROM source
    WHERE JSON_EXTRACT(source.doc, '$.type') = 19
        AND COALESCE(JSON_EXTRACT(source.doc, '$.message_reference.type'), 0) = 0
        AND JSON_TYPE(source.doc, '$.referenced_message.author') = 'object'
        AND CAST(JSON_EXTRACT(source.doc, '$.message_reference.channel_id') AS TEXT) = ?3
        AND CAST(JSON_EXTRACT(source.doc, '$.referenced_message.channel_id') AS TEXT) = ?3
        AND CAST(JSON_EXTRACT(source.doc, '$.message_reference.message_id') AS TEXT) = CAST(JSON_EXTRACT(source.doc, '$.referenced_message.id') AS TEXT)
        AND COALESCE(JSON_TYPE(source.doc, '$.referenced_message.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(source.doc, '$.referenced_message.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(source.doc, '$.referenced_message.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(source.doc, '$.referenced_message.webhook_id'), 'null') = 'null'
        AND (JSON_TYPE(source.doc, '$.referenced_message.flags') IS NULL OR (JSON_TYPE(source.doc, '$.referenced_message.flags') = 'integer'
            AND JSON_EXTRACT(source.doc, '$.referenced_message.flags') BETWEEN 0 AND 4294967295
            AND (JSON_EXTRACT(source.doc, '$.referenced_message.flags') & ${nonVisibleLogMessageFlags}) = 0))
), guild AS (
    SELECT ${logCacheDocument} AS doc FROM guilds WHERE k IN (?4, ?7) AND ?4 <> ''
    ORDER BY LENGTH(k) DESC LIMIT 1
)
SELECT CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) AS user,
    SUBSTR(JSON_EXTRACT(doc, '$.username'), 1, 80) AS username,
    (SELECT SUBSTR(COALESCE(JSON_EXTRACT(doc, '$.properties.name'), JSON_EXTRACT(doc, '$.name')), 1, 100) FROM guild) AS guildName
FROM target_users WHERE JSON_TYPE(doc, '$.username') = 'text'
    AND COALESCE(JSON_TYPE(doc, '$.bot'), 'false') = 'false'
    AND COALESCE(JSON_TYPE(doc, '$.system'), 'false') = 'false'
    AND CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) <> ?1
LIMIT ${maxMentioned + 1}`;

function safeLabel(value: unknown, limit: number) {
    if (typeof value !== "string" || value.length > limit || unsafeText.test(value)) return;
    return value.trim() || undefined;
}

function archiveId(entry: Pick<ArchiveEntry, "guild" | "user">) {
    return (entry.guild ?? "dm") + ":" + entry.user;
}

function readArchive(value: unknown) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > maxEntries) return;
    const archive: ArchiveEntry[] = [];
    const identities = new Set<string>();
    for (const raw of value) {
        if (!raw || typeof raw !== "object") return;
        const { user, username, guild, guildName, seenAt } = raw;
        const name = safeLabel(username, 80);
        const source = safeLabel(guildName, 200);
        if (!isSnowflake(user) || !name || (guild !== null && !isSnowflake(guild))
            || (guildName !== undefined && !source) || !Number.isSafeInteger(seenAt) || seenAt < 1 || seenAt > 8.64e15) return;
        const entry: ArchiveEntry = { user, username: name, guild, seenAt, ...(source && { guildName: source }) };
        const id = archiveId(entry);
        if (identities.has(id)) return;
        identities.add(id);
        archive.push(entry);
    }
    return archive;
}

function samePlace(a: Scope, b: Scope | undefined) {
    return a.account === b?.account && a.channel === b.channel && a.guild === b.guild;
}

export function registerIRememberYou(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, storage, stores, gateway } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.choose !== "function" || typeof ui.copy !== "function" || typeof storage?.get !== "function"
        || typeof storage.set !== "function" || typeof storage.delete !== "function" || typeof stores?.sql !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.on !== "function"
        || typeof host.sleep !== "function"
        || gateway?.messageCreate == null) return;
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const choose = ui.choose.bind(ui);
    const sql = stores.sql.bind(stores);
    const sleep = host.sleep.bind(host);
    const local = storage;
    let active = true;
    let notedAccount: string | null | undefined;
    let page: Page | undefined;
    let confirming = false;
    const pending = new Map<string, object>();
    const settings = host.settings.define({
        iRememberYouEnabled: { type: "switch", title: "Mémoriser les contacts de mes mentions et réponses", default: defaults.enabled === true, onChange: () => pending.clear() },
        iRememberYouOpen: { type: "button", title, onPress: browse }
    });

    function foreground() {
        if (!active) return;
        try {
            const here = getPlace();
            if (isSnowflake(here?.currentUserId) && (notedAccount === undefined || here.currentUserId === notedAccount)) return here;
        } catch { }
    }

    function captureScope(): Scope | undefined {
        if (settings.iRememberYouEnabled !== true) return;
        const here = foreground();
        if (isSnowflake(here?.currentUserId) && isSnowflake(here.channelId) && (here.guildId == null || isSnowflake(here.guildId))) {
            return { account: here.currentUserId, channel: here.channelId, guild: here.guildId ?? null };
        }
    }

    function notice(message: string) { try { ui.toast?.(message); } catch { } }

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    async function capture(scope: Scope, message: string, ticket: object) {
        const seenAt = Date.now();
        const valid = () => pending.get(message) === ticket && samePlace(scope, captureScope());
        const read = () => sql<Row>(contactsSql, scope.account, logCacheKey(scope.guild ?? "", scope.channel), scope.channel,
            scope.guild ?? "", logCacheKey(scope.channel, message), message, scope.guild?.padStart(20, "0") ?? "");
        try {
            let rows = await read();
            if (valid() && rows.length === 0) {
                await sleep(messageLogCacheRetryMs);
                if (!valid()) return;
                rows = await read();
            }
            if (!valid() || !rows.length || rows.length > maxMentioned + 1) return;
            const key = storagePrefix + scope.account;
            const archive = readArchive(local.get(key));
            if (!archive) return;
            const merged = new Map(archive.map(entry => [archiveId(entry), entry]));
            let modified = false;
            for (const { user, username, guildName } of rows) {
                const name = safeLabel(username, 80);
                if (!isSnowflake(user) || user === scope.account || !name) continue;
                const server = safeLabel(guildName, 200);
                const entry: ArchiveEntry = { user, username: name, guild: scope.guild, seenAt, ...(server && { guildName: server }) };
                const id = archiveId(entry);
                if ((merged.get(id)?.seenAt ?? 0) > seenAt) continue;
                merged.set(id, entry);
                modified = true;
            }
            if (modified) local.set(key, [...merged.values()].sort((a, b) => b.seenAt - a.seenAt).slice(0, maxEntries));
        } catch { }
        finally { if (pending.get(message) === ticket) pending.delete(message); }
    }

    function received(event: MessageEvent) {
        const scope = captureScope();
        if (!scope || event?.author?.id !== scope.account || event.channel_id !== scope.channel
            || (event.guild_id != null && event.guild_id !== scope.guild) || !isSnowflake(event.id)
            || (event.type !== 19 && !(Array.isArray(event.mentions) && event.mentions.length > 0 && event.mentions.length <= maxMentioned))
            || pending.has(event.id) || pending.size >= maxPending) return;
        const ticket = {};
        pending.set(event.id, ticket);
        void capture(scope, event.id, ticket);
    }

    function browse() {
        const account = foreground()?.currentUserId;
        if (!isSnowflake(account)) return notice("Compte Discord actif indisponible.");
        let entries: ArchiveEntry[] | undefined;
        try { entries = readArchive(local.get(storagePrefix + account)); } catch { }
        show(account, entries, 0);
    }

    function show(account: string, entries: ArchiveEntry[] | undefined, offset: number) {
        if (foreground()?.currentUserId !== account) return;
        closePage();
        let panel: Page | undefined;
        const canInteract = () => panel && page === panel && foreground()?.currentUserId === account;
        const sections: Section[] = [];
        if (entries) {
            for (const entry of entries.slice(offset, offset + pageSize)) {
                const origin = entry.guild === null ? "Messages privés" : entry.guildName ?? "Serveur " + entry.guild;
                sections.push({ type: "text", title: entry.username, text: origin });
                sections.push({ type: "buttons", buttons: [{ label: "Copier l’identifiant", onPress() {
                    if (!canInteract()) return;
                    try { copy(entry.user); notice("Identifiant copié."); } catch { notice("Impossible de copier l’identifiant."); }
                } }] });
            }
            if (!entries.length) sections.push({ type: "text", text: "Aucun contact mémorisé sur ce compte." });
        } else {
            sections.push({ type: "text", text: "Impossible de lire la liste locale de contacts." });
        }
        const nav: Button[] = [];
        if (offset > 0) nav.push({ label: "Précédente", onPress() { if (canInteract()) show(account, entries, offset - pageSize); } });
        if (entries && offset + pageSize < entries.length) {
            nav.push({ label: "Suivante", onPress() { if (canInteract()) show(account, entries, offset + pageSize); } });
        }
        if (entries === undefined || entries.length) nav.push({ label: "Vider la liste locale", onPress() {
            if (!canInteract() || confirming) return;
            confirming = true;
            void clear(account, canInteract);
        } });
        if (nav.length) sections.push({ type: "buttons", buttons: nav });
        try { panel = page = open({ title, sections, onClose() { if (panel && page === panel) closePage(); } }); }
        catch { notice("Impossible d’afficher les contacts mémorisés."); }
    }

    async function clear(account: string, current: () => boolean | undefined) {
        try {
            const answer = await choose({
                title: "Effacer les contacts mémorisés ?",
                message: "La liste locale du compte actif sera supprimée.",
                options: ["Annuler", "Effacer"]
            });
            if (answer !== 1 || !current()) return;
            pending.clear();
            local.delete(storagePrefix + account);
            show(account, [], 0);
        } catch { if (current()) notice("Impossible d’effacer les contacts mémorisés."); }
        finally { confirming = false; }
    }

    host.on(gateway.messageCreate, received);
    host.onAccountSwitch(id => {
        notedAccount = isSnowflake(id) ? id : null;
        pending.clear();
        closePage();
    });
    host.onUnload(() => {
        active = false;
        pending.clear();
        closePage();
    });
    return {
        title: "IRememberYou",
        description: "Retrouve les contacts que tu as mentionnés ou auxquels tu as répondu.",
        enabledSetting: "iRememberYouEnabled" as const,
        buttons: [{ label: title, onPress: browse }]
    };
}
