/*
 * Midnightcord port of UniversalMention by justjxke.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logScopeArgs, sameLogScope, type MessageLogPlace, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { verifiedReplyChannel } from "./quick-reply-cache.mts";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Key = "universalMentionEnabled" | "universalMentionGlobalMention" | "universalMentionOnlyDMUsers";
type Mode = "guild" | "global" | "dm";
type Contact = { id: string; label: string; };
type Mount = { remove?: () => void; };
type Row = { kind: unknown; id: unknown; username?: unknown; display?: unknown; bounded?: unknown; };
type ResultSection = { type: "text"; text: string; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Section = ResultSection | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type PanelContent = { sections: (ResultSection | { type: "field"; title: string; value: string; onInput(text: string): void; })[]; };
type Panel = { update(content: PanelContent): boolean; close(): void; };
type View = { scope: MessageLogPlace; mode: Mode; page?: { revoke(): void; }; busy: boolean; };

interface Host {
    settings: { define(schema: Record<Key, Switch>): Readonly<Record<Key, boolean>>; };
    stores?: MessageLogStores;
    sleep?(ms: number): Promise<void>;
    ui: {
        supportsRevocablePageInput?: boolean;
        supportsRevocablePageOnClose?: boolean;
        supportsComposerPanelAnchor?: boolean;
        showFloatingPanel?(options: PanelContent & { anchor: "composer"; width: number; maxHeight: number; onClose(): void; }): Panel;
        currentPlace?(): Place;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): { revoke(): void; };
        addComposerButton?(options: { label: string; icon: string; backpackId: string; backpackLabel: string; onPress(place?: Place): void; }): () => void;
        insertComposerForForeground?(draft: { accountId: string; channelId: string; text: string; }): Promise<boolean>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Mentionner une personne";
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20h5v-2h-5a8 8 0 1 1 8-8v1a1.5 1.5 0 1 1-3 0V7h-2v1a5 5 0 1 0 .76 7.3A3.5 3.5 0 0 0 22 13v-1A10 10 0 0 0 12 2Zm0 7a3 3 0 1 1 0 6 3 3 0 1 1 0-6Z"/></svg>';
const unavailable = "Impossible de vérifier les contacts de ce compte.";
const maxQuery = 64;
const maxResults = 8;
const locations = { dm: "Messages privés individuels", guild: "Membres de ce serveur", global: "Mes serveurs et messages privés individuels" };
const maxMembers = 4096;
const maxDms = 1024;
const zeroes = "00000000000000000000";

function document(column: string, limit = 16_384) {
    return `CASE WHEN LENGTH(CAST(${column} AS BLOB)) <= ${limit} AND JSON_VALID(CAST(${column} AS TEXT)) THEN CAST(${column} AS TEXT) END`;
}

function present(doc: string) {
    return `${doc} IS NOT NULL AND COALESCE(JSON_TYPE(${doc}, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(${doc}, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(${doc}, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(${doc}, '$.unavailable'), 'null') IN ('null', 'false')`;
}

function member(doc: string, id: string) {
    return `${present(doc)} AND JSON_EXTRACT(${doc}, '$.user_id') = ${id}
        AND (JSON_EXTRACT(${doc}, '$.user') IS NULL OR JSON_EXTRACT(${doc}, '$.user.id') = ${id})
        AND COALESCE(JSON_EXTRACT(${doc}, '$.guild_id'), guild) = guild
        AND COALESCE(JSON_TYPE(${doc}, '$.pending'), 'null') IN ('null', 'false')`;
}

// A user profile alone proves neither membership nor a DM. Join against membership keys
// only after checking the active account's own membership, or use a one-to-one recipient.
// The same projection runs again by exact ID before inserting a mention.
function lookupSql(exact: boolean) {
    return verifiedReplyChannel + `
, origin AS (
    SELECT ?1 AS owner FROM scope CROSS JOIN channel WHERE ${present("channel.doc")}
        AND COALESCE(JSON_TYPE(channel.doc, '$.thread_metadata.archived'), 'false') = 'false'
), guild_cache AS MATERIALIZED (
    SELECT guilds.k AS prefix, LTRIM(guilds.k, '0') AS guild, ${document("guilds.v", 1_048_576)} AS server,
        ${document("members.v")} AS self
    FROM guilds JOIN members ON members.k = guilds.k || ':' || SUBSTR('${zeroes}' || ?1, -20)
    WHERE EXISTS (SELECT 1 FROM origin) AND (?5 = 'global' OR guilds.k = SUBSTR('${zeroes}' || ?4, -20))
        AND LENGTH(guilds.k) = 20 AND guilds.k NOT GLOB '*[^0-9]*' AND LENGTH(LTRIM(guilds.k, '0')) >= 17
    LIMIT 256
), accessible AS MATERIALIZED (
    SELECT prefix, guild FROM guild_cache WHERE ${present("server")}
        AND COALESCE(JSON_EXTRACT(server, '$.id'), JSON_EXTRACT(server, '$.properties.id')) = guild
        AND COALESCE(JSON_EXTRACT(server, '$.properties.id'), guild) = guild
        AND COALESCE(JSON_TYPE(server, '$.properties.unavailable'), 'null') IN ('null', 'false')
        AND ${member("self", "?1")}
), verified AS (
    SELECT owner FROM origin WHERE ?4 = '' OR EXISTS (SELECT 1 FROM accessible WHERE guild = ?4)
), sampled AS MATERIALIZED (
    SELECT m.k AS key, guild, LTRIM(SUBSTR(m.k, 22), '0') AS id
    FROM accessible CROSS JOIN members AS m
    WHERE ?5 <> 'dm' AND EXISTS (SELECT 1 FROM verified) AND ${exact
        ? "m.k = prefix || ':' || SUBSTR('" + zeroes + "' || ?6, -20)"
        : "m.k >= prefix || ':' AND m.k < prefix || ';'"}
    LIMIT ${maxMembers + 1}
), peers AS (
    SELECT guild, id, ${document("m.v")} AS doc FROM sampled JOIN members AS m ON m.k = sampled.key
    WHERE LENGTH(sampled.key) = 41 LIMIT ${maxMembers}
), privates AS MATERIALIZED (
    SELECT k, ${document("v", 65_536)} AS doc FROM channels
    WHERE ?5 <> 'guild' AND EXISTS (SELECT 1 FROM verified)
        AND k >= '${zeroes}:' AND k < '${zeroes};'
    ORDER BY k DESC LIMIT ${maxDms + 1}
), recipients AS (
    SELECT JSON_EXTRACT(doc, '$.recipients[0].id') AS id, JSON_EXTRACT(doc, '$.recipients[0]') AS embedded
    FROM (SELECT * FROM privates ORDER BY k DESC LIMIT ${maxDms})
    WHERE ${present("doc")} AND JSON_EXTRACT(doc, '$.type') = 1 AND JSON_EXTRACT(doc, '$.guild_id') IS NULL
        AND LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*'
        AND JSON_EXTRACT(doc, '$.id') = LTRIM(SUBSTR(k, 22), '0') AND LENGTH(LTRIM(SUBSTR(k, 22), '0')) >= 17
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
        AND JSON_ARRAY_LENGTH(doc, '$.recipients') = 1 AND JSON_TYPE(doc, '$.recipients[0]') = 'object'
), candidates AS (
    SELECT id, JSON_EXTRACT(doc, '$.user') AS embedded FROM peers WHERE ${member("doc", "id")}
    UNION ALL SELECT id, embedded FROM recipients
), profiles AS (
    SELECT id, embedded, users.k AS profile_key, ${document("users.v")} AS profile FROM candidates
    LEFT JOIN users ON users.k = SUBSTR('${zeroes}' || id, -20)
    WHERE TYPEOF(id) = 'text' AND id <> ?1 AND (?6 = '' OR id = ?6) AND LENGTH(CAST(id AS BLOB)) BETWEEN 17 AND 20
        AND id NOT GLOB '*[^0-9]*' AND SUBSTR(id, 1, 1) <> '0' AND (LENGTH(id) < 20 OR id <= '18446744073709551615')
), identities AS (
    SELECT id, CASE WHEN profile_key IS NULL THEN embedded ELSE profile END AS doc FROM profiles
), names AS (
    SELECT id, CASE WHEN JSON_TYPE(doc, '$.username') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.username')) <= 64
        THEN JSON_EXTRACT(doc, '$.username') END AS username,
        CASE WHEN JSON_TYPE(doc, '$.global_name') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.global_name')) <= 64
        THEN JSON_EXTRACT(doc, '$.global_name') END AS display
    FROM identities WHERE ${present("doc")} AND JSON_EXTRACT(doc, '$.id') = id
), matches AS (
    SELECT id, MIN(username) AS username, MIN(display) AS display FROM names
    WHERE ?6 = id OR INSTR(LOWER(username), LOWER(?7)) > 0 OR INSTR(LOWER(display), LOWER(?7)) > 0
    GROUP BY id ORDER BY LOWER(MIN(username)) = LOWER(?7) DESC, LOWER(MIN(username)), id LIMIT ${maxResults + 1}
)
SELECT 'owner' AS kind, owner AS id, NULL AS username, NULL AS display,
    (SELECT COUNT(*) FROM sampled) > ${maxMembers} OR (SELECT COUNT(*) FROM privates) > ${maxDms} AS bounded FROM verified
UNION ALL SELECT 'contact', id, username, display, NULL FROM matches`;
}

const byName = lookupSql(false);
const byId = lookupSql(true);

async function contacts(store: MessageLogStores, { scope, mode }: View, query: string) {
    const args = logScopeArgs(scope, true);
    if (!args) throw new Error();
    const id = isSnowflake(query) ? query : "";
    const rows = await store.sql<Row>(id ? byId : byName, ...args, mode, id, query);
    if (!Array.isArray(rows) || rows[0]?.kind !== "owner" || rows[0].id !== scope.accountId || rows.length > maxResults + 2) throw new Error();
    const found = new Map<string, Contact>();
    for (const row of rows.slice(1)) {
        if (row?.kind !== "contact" || !isSnowflake(row.id) || row.id === scope.accountId || found.has(row.id) || (id && id !== row.id)) throw new Error();
        const username = safeProfileName(row.username)?.trim();
        const display = safeProfileName(row.display)?.trim();
        const name = display && username && display !== username ? display + " · @" + username : username ? "@" + username : display;
        found.set(row.id, { id: row.id, label: name ? name + " · " + row.id : row.id });
    }
    return { entries: [...found.values()].slice(0, maxResults), more: found.size > maxResults, bounded: rows[0].bounded === 1 };
}

export function registerUniversalMention(host: Host, defaults: { enabled?: boolean; globalMention?: boolean; onlyDMUsers?: boolean; } = {}) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof ui.currentPlace !== "function" || typeof ui.addComposerButton !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.insertComposerForForeground !== "function"
        || typeof stores?.sql !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const cache = stores;
    const place = ui.currentPlace.bind(ui);
    const add = ui.addComposerButton.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const insert = ui.insertComposerForForeground.bind(ui);
    let account: string | null | undefined;
    let active = true;
    let mounted: Mount | undefined;
    let view: View | undefined;
    let inserting = false;
    const settings = host.settings.define({
        universalMentionEnabled: { type: "switch", title: "Rechercher une personne à mentionner dans le brouillon", default: defaults.enabled === true, onChange: refresh },
        universalMentionGlobalMention: { type: "switch", title: "Inclure mes autres serveurs et mes contacts privés", default: defaults.globalMention === true, onChange: close },
        universalMentionOnlyDMUsers: { type: "switch", title: "Limiter la recherche aux contacts en message privé", default: defaults.onlyDMUsers === true, onChange: close }
    });

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function close() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function foreground(context?: Place): MessageLogPlace | undefined {
        if (!active || !mounted || settings.universalMentionEnabled !== true) return;
        try {
            const { currentUserId: accountId, channelId, guildId } = place();
            if (!isSnowflake(accountId) || !isSnowflake(channelId) || (guildId != null && !isSnowflake(guildId))
                || (account !== undefined && accountId !== account) || (context?.currentUserId != null && accountId !== context.currentUserId)
                || (context?.channelId != null && channelId !== context.channelId) || (context?.guildId != null && guildId !== context.guildId)) return;
            return { accountId, channelId, guildId: guildId ?? null };
        } catch { }
    }

    function mode(scope: MessageLogPlace): Mode {
        if (settings.universalMentionOnlyDMUsers === true) return "dm";
        if (settings.universalMentionGlobalMention === true) return "global";
        return scope.guildId ? "guild" : "dm";
    }

    function current(ticket: View) {
        if (view !== ticket) return false;
        if (sameLogScope(ticket.scope, foreground()) && mode(ticket.scope) === ticket.mode) return true;
        close();
        return false;
    }

    async function select(ticket: View, contact: Contact) {
        if (!current(ticket) || ticket.busy || inserting) return;
        ticket.busy = true;
        try {
            const { entries } = await contacts(cache, ticket, contact.id);
            if (!current(ticket)) return;
            if (entries.length !== 1 || entries[0].label !== contact.label) {
                close();
                return notice("Ce contact a changé. Relance la recherche.");
            }
        } catch {
            if (current(ticket)) { close(); notice(unavailable); }
            return;
        }
        const { accountId, channelId } = ticket.scope;
        inserting = true;
        const page = ticket.page;
        ticket.page = undefined;
        try {
            page?.revoke();
            if (!current(ticket)) return;
            const ok = await insert({ accountId, channelId, text: "<@" + contact.id + "> " });
            if (!ok && current(ticket)) notice("Le champ du message n’est pas disponible.");
        } catch {
            if (current(ticket)) notice("Le champ du message n’est pas disponible.");
        } finally {
            inserting = false;
            if (view === ticket) close();
        }
    }

    function searchTerm(value: string) {
        if (typeof value !== "string" || value.length > maxQuery
            || /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u.test(value)) return;
        return value.trim().replace(/^@/u, "").trim();
    }

    async function search(ticket: View, value: string) {
        if (!current(ticket) || ticket.busy) return;
        const query = searchTerm(value);
        if (query === undefined) return;
        if (!query) return notice("Saisis un nom ou un identifiant Discord.");
        ticket.busy = true;
        try {
            const results = await contacts(cache, ticket, query);
            if (current(ticket)) present(ticket.scope, query, results);
        } catch {
            if (current(ticket)) { ticket.busy = false; notice(unavailable); }
        }
    }

    function suggestions(results: Awaited<ReturnType<typeof contacts>>, choose: (contact: Contact) => void) {
        const rows: ResultSection[] = [];
        if (results.entries.length) rows.push({
            type: "buttons", buttons: results.entries.map(contact => ({ label: contact.label, onPress: () => choose(contact) }))
        });
        else rows.push({ type: "text", text: "Aucun contact trouvé dans le cache consulté." });
        if (results.more) rows.push({ type: "text", text: "Précise ta recherche pour limiter les résultats." });
        if (results.bounded) rows.push({ type: "text", text: "Recherche partielle dans le cache local." });
        return rows;
    }

    function autocomplete(scope: MessageLogPlace) {
        if (!ui.supportsComposerPanelAnchor || !ui.showFloatingPanel || !host.sleep) return present(scope, "");
        const sleep = host.sleep.bind(host);
        close();
        const ticket: View = view = { scope, mode: mode(scope), busy: false };
        let revision = 0;
        let panel: Panel;
        const content = (value: string, rows: ResultSection[]): PanelContent => ({
            sections: [{ type: "field", title: "@ · " + locations[ticket.mode], value, onInput }, ...rows]
        });
        function update(value: string, rows: ResultSection[]) {
            try { if (panel.update(content(value, rows))) return true; } catch { }
            if (current(ticket)) close();
            return false;
        }
        async function onInput(value: string) {
            if (!current(ticket) || ticket.busy) return;
            const requested = ++revision;
            const fresh = () => requested === revision && current(ticket) && !ticket.busy;
            const query = searchTerm(value);
            if (!update(query === undefined ? "" : value, []) || !query) return;
            try {
                await sleep(220);
                if (!fresh()) return;
                const results = await contacts(cache, ticket, query);
                if (fresh()) update(value, suggestions(results, contact => {
                    if (fresh()) return select(ticket, contact);
                }));
            } catch {
                if (fresh()) update(value, [{ type: "text", text: unavailable }]);
            }
        }
        try {
            panel = ui.showFloatingPanel({
                ...content("", []), anchor: "composer", width: 410, maxHeight: 340,
                onClose() { if (view === ticket && !inserting) close(); }
            });
            if (current(ticket)) ticket.page = { revoke: () => panel.close() };
            else panel.close();
        } catch {
            // A Backpack action may not carry the original native composer anchor.
            if (current(ticket)) present(scope, "");
        }
    }

    function present(scope: MessageLogPlace, query: string, results?: Awaited<ReturnType<typeof contacts>>) {
        close();
        const ticket: View = { scope, mode: mode(scope), busy: false };
        view = ticket;
        const sections: Section[] = [
            { type: "text", text: locations[ticket.mode] + " · Choisis une personne pour insérer sa mention sans envoyer le message." },
            { type: "input", label: "Nom ou identifiant Discord", initial: query, maxLength: maxQuery, onSubmit: value => search(ticket, value) }
        ];
        if (results) sections.push(...suggestions(results, contact => select(ticket, contact)));
        try {
            const page = open({ title, sections, onClose() { if (view === ticket && !inserting) close(); } });
            if (current(ticket)) ticket.page = page;
            else page.revoke();
        } catch {
            if (current(ticket)) { close(); notice("Impossible d’ouvrir la recherche."); }
        }
    }

    function refresh() {
        if (!active || settings.universalMentionEnabled !== true) {
            close();
            const previous = mounted;
            mounted = undefined;
            try { previous?.remove?.(); } catch { }
            return;
        }
        if (mounted) return;
        const button: Mount = {};
        mounted = button;
        try {
            button.remove = add({
                label: title, icon, backpackId: "UniversalMention", backpackLabel: title,
                onPress(context) {
                    if (button !== mounted || inserting) return;
                    const scope = foreground(context);
                    if (scope) autocomplete(scope);
                }
            });
        } catch { mounted = undefined; }
    }

    host.onAccountSwitch(value => { account = isSnowflake(value) ? value : null; close(); });
    host.onUnload(() => { active = false; refresh(); });
    refresh();
    return { title: "UniversalMention", description: "Recherche un membre ou un contact privé dans le cache local et insère sa mention dans le brouillon.", refresh };
}
