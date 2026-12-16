/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheKey, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";
import { type MutualContact, readMutualMembers, verifyMutualMembersPage } from "./server-info-mutual-members.mts";

type Place = { account: string; guild: string; channel: string | null; };
type NativePlace = { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
type GuildMenu = { target: string; id: string; currentUserId?: string | null; guildId?: string | null; };
type Contact = { id: string; username?: string; displayName?: string; mutualGuilds?: string[]; };
type Feed = { contacts: Contact[]; bounded: boolean; };
type Section = { type: "text"; title?: string; text: string; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Page = { revoke(): void; };
type List = "friends" | "blocked" | "ignored" | "mutual";
type Selection = { list: List; checkingPage?: boolean; };
type Ticket = { place: Place; expiresAt: number; selection?: Selection; page?: Page; visibleMutuals?: MutualContact[]; };
type Sort = "username" | "displayname" | "none";
type Preferences = { enabled?: boolean; sorting?: Sort; };

interface Host {
    settings: { define(schema: {
        serverInfoFriendsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        serverInfoFriendsSorting: {
            type: "select"; title: string; default: Sort; options: { value: Sort; label: string; }[]; onChange(): void;
        };
    }): { readonly serverInfoFriendsEnabled: boolean; readonly serverInfoFriendsSorting: Sort; }; };
    stores?: MessageLogStores;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): NativePlace;
        addMenuAction?(options: {
            target: "guild"; label: string; visible(context: GuildMenu): boolean; onPress(context: GuildMenu): void;
        }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(text: string): void;
    };
}

const title = "Amis dans ce serveur";
const maxRelationships = 2_048;
const maxContacts = 100;
const pageSize = 8;
const viewLifetime = 30_000;
const lists = ["friends", "blocked", "ignored", "mutual"] as const;
const listLabels = {
    friends: { button: "Amis", title, singular: "ami", plural: "amis" },
    blocked: { button: "Utilisateurs bloqués", title: "Utilisateurs bloqués dans ce serveur", singular: "utilisateur bloqué", plural: "utilisateurs bloqués" },
    ignored: { button: "Utilisateurs ignorés", title: "Utilisateurs ignorés dans ce serveur", singular: "utilisateur ignoré", plural: "utilisateurs ignorés" },
    mutual: { button: "Serveurs en commun", title: "Membres de serveurs en commun", singular: "membre en commun", plural: "membres en commun" }
};
const options: { value: Sort; label: string; }[] = [
    { value: "displayname", label: "Nom d’affichage" },
    { value: "username", label: "Nom d’utilisateur" },
    { value: "none", label: "Ordre du cache" }
];

function document(column: string, limit: number) {
    return "CASE WHEN LENGTH(CAST(" + column + " AS BLOB)) <= " + limit
        + " AND JSON_VALID(CAST(" + column + " AS TEXT)) THEN CAST(" + column + " AS TEXT) END";
}

function present(document: string) {
    return "COALESCE(JSON_TYPE(" + document + ", '$.deleted'), 'null') IN ('null', 'false')"
        + " AND COALESCE(JSON_TYPE(" + document + ", '$.deleted_at'), 'null') = 'null'"
        + " AND COALESCE(JSON_TYPE(" + document + ", '$.redacted'), 'null') IN ('null', 'false')";
}

function nameField(doc: string, field: string) {
    const path = "'$." + field + "'";
    const value = "JSON_EXTRACT(" + doc + ", " + path + ")";
    return "CASE WHEN JSON_TYPE(" + doc + ", " + path + ") = 'text' AND LENGTH(CAST(" + value
        + " AS BLOB)) <= 512 THEN " + value + " END";
}

// An exact relationship and an exact server membership must both exist in the active account's cache.
const contactsInGuildSql = `
WITH owner AS (
    SELECT ${document("v", 65_536)} AS doc FROM meta WHERE k = 'me'
), guild AS (
    SELECT ${document("v", 1_048_576)} AS doc FROM guilds WHERE k = ?3
), own_membership AS (
    SELECT ${document("v", 16_384)} AS doc FROM members WHERE k = ?4
), scope AS (
    SELECT 1 FROM owner CROSS JOIN guild CROSS JOIN own_membership AS membership
    WHERE JSON_EXTRACT(owner.doc, '$.id') = ?1
        AND CAST(COALESCE(JSON_EXTRACT(guild.doc, '$.id'), JSON_EXTRACT(guild.doc, '$.properties.id')) AS TEXT) = ?2
        AND (JSON_EXTRACT(guild.doc, '$.properties.id') IS NULL OR CAST(JSON_EXTRACT(guild.doc, '$.properties.id') AS TEXT) = ?2)
        AND COALESCE(JSON_TYPE(guild.doc, '$.unavailable'), 'null') IN ('null', 'false') AND ${present("guild.doc")}
        AND CAST(JSON_EXTRACT(membership.doc, '$.user_id') AS TEXT) = ?1
        AND (JSON_EXTRACT(membership.doc, '$.user') IS NULL OR CAST(JSON_EXTRACT(membership.doc, '$.user.id') AS TEXT) = ?1)
        AND (JSON_EXTRACT(membership.doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(membership.doc, '$.guild_id') AS TEXT) = ?2)
        AND ${present("membership.doc")}
), candidates AS (
    SELECT k, v FROM relationships WHERE EXISTS (SELECT 1 FROM scope) ORDER BY k LIMIT ${maxRelationships + 1}
), relationships_at_keys AS (
    SELECT LTRIM(k, '0') AS id, ${document("v", 8192)} AS doc
    FROM (SELECT * FROM candidates ORDER BY k LIMIT ${maxRelationships})
    WHERE LENGTH(k) BETWEEN 17 AND 20 AND k NOT GLOB '*[^0-9]*'
        AND (k = LTRIM(k, '0') OR LENGTH(k) = 20)
), selected_relationships AS (
    SELECT id, doc FROM relationships_at_keys
    WHERE LENGTH(id) BETWEEN 17 AND 20 AND id <> ?1
        AND (LENGTH(id) < 20 OR id <= '18446744073709551615')
    GROUP BY id
    HAVING COUNT(*) = 1
        AND (SELECT COUNT(*) FROM relationships WHERE k IN (id, SUBSTR('00000000000000000000' || id, -20))) = 1
        AND MIN(CASE WHEN JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = id
        AND CASE ?5
            WHEN 'friends' THEN JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 1
            WHEN 'blocked' THEN JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 2
            WHEN 'ignored' THEN JSON_TYPE(doc, '$.user_ignored') = 'true'
        END
        AND (JSON_EXTRACT(doc, '$.user') IS NULL OR JSON_EXTRACT(doc, '$.user.id') = id)
        AND ${present("doc")} THEN 1 ELSE 0 END) = 1
), members_in_guild AS (
    SELECT selected_relationships.id, selected_relationships.doc AS relationship, ${document("members.v", 16_384)} AS doc
    FROM selected_relationships JOIN members
        ON members.k = ?3 || ':' || SUBSTR('00000000000000000000' || selected_relationships.id, -20)
), matched AS (
    SELECT id, relationship FROM members_in_guild
    WHERE CAST(JSON_EXTRACT(doc, '$.user_id') AS TEXT) = id
        AND (JSON_EXTRACT(doc, '$.user') IS NULL OR CAST(JSON_EXTRACT(doc, '$.user.id') AS TEXT) = id)
        AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?2)
        AND ${present("doc")}
    ORDER BY id LIMIT ${maxContacts + 1}
), profiles AS (
    SELECT matched.id, matched.relationship, ${document("users.v", 16_384)} AS doc
    FROM matched LEFT JOIN users ON users.k = SUBSTR('00000000000000000000' || matched.id, -20)
), names AS (
    SELECT id,
        CASE WHEN JSON_EXTRACT(doc, '$.id') = id THEN CASE WHEN ${present("doc")} THEN doc END
            ELSE JSON_EXTRACT(relationship, '$.user') END AS user
    FROM profiles
)
SELECT 0 AS kind, NULL AS id, NULL AS username, NULL AS displayName,
    (SELECT COUNT(*) FROM candidates) > ${maxRelationships} OR (SELECT COUNT(*) FROM matched) > ${maxContacts} AS bounded FROM scope
UNION ALL SELECT 1, id,
    ${nameField("user", "username")}, ${nameField("user", "global_name")}, NULL
FROM names ORDER BY kind, id;`;

function sortMode(value: unknown): Sort {
    return value === "username" || value === "none" ? value : "displayname";
}

function sortContacts(contacts: Contact[], sorting: Sort) {
    function sortLabel(contact: Contact) {
        return sorting === "username" ? contact.username ?? contact.displayName ?? contact.id
            : contact.displayName ?? contact.username ?? contact.id;
    }
    if (sorting !== "none") contacts.sort((a, b) => sortLabel(a).localeCompare(sortLabel(b)) || a.id.localeCompare(b.id));
}

async function readContactList(store: MessageLogStores, place: Place, list: Exclude<List, "mutual">, sorting: Sort): Promise<Feed | undefined> {
    const rows = await store.sql<{
        kind?: unknown; id?: unknown; username?: unknown; displayName?: unknown; bounded?: unknown;
    }>(contactsInGuildSql, place.account, place.guild, place.guild.padStart(20, "0"), logCacheKey(place.guild, place.account), list);
    const witness = rows[0];
    if (witness?.kind !== 0 || witness.id !== null || (witness.bounded !== 0 && witness.bounded !== 1)
        || rows.length > maxContacts + 2) return;
    const contacts: Contact[] = [];
    const seen = new Set<string>();
    for (const row of rows.slice(1)) {
        const { id } = row;
        if (row.kind !== 1 || !isSnowflake(id) || id === place.account || seen.has(id)) return;
        seen.add(id);
        if (contacts.length >= maxContacts) continue;
        contacts.push({ id, username: safeProfileName(row.username) ?? undefined, displayName: safeProfileName(row.displayName) ?? undefined });
    }
    sortContacts(contacts, sorting);
    return { contacts, bounded: witness.bounded === 1 };
}

function samePlace(before: Place, after?: Place) {
    return before.account === after?.account && before.guild === after.guild && before.channel === after.channel;
}

export function registerServerInfoFriends(host: Host, defaults: Preferences = {}, now = Date.now) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof stores?.sql !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.sleep !== "function") return;
    const currentPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const sleep = host.sleep.bind(host);
    const cache = stores;
    let active = true;
    let observedAccount: string | null | undefined;
    let offered: Place | undefined;
    let viewing: Ticket | undefined;
    const settings = host.settings.define({
        serverInfoFriendsEnabled: { type: "switch", title: "Afficher les amis du serveur", default: defaults.enabled === true, onChange: invalidate },
        serverInfoFriendsSorting: { type: "select", title: "Trier les amis du serveur", default: sortMode(defaults.sorting), options, onChange: invalidate }
    });

    function selected(context?: GuildMenu): Place | undefined {
        if (!active || settings.serverInfoFriendsEnabled !== true) return;
        try {
            const { currentUserId: account, guildId: guild, channelId: channel } = currentPlace();
            if (isSnowflake(account) && (observedAccount === undefined || observedAccount === account) && isSnowflake(guild)
                && (channel == null || isSnowflake(channel))
                && (!context || (context.target === "guild" && context.id === guild && context.currentUserId === account
                    && (context.guildId == null || context.guildId === guild)))) return { account, guild, channel: channel ?? null };
        } catch { }
    }

    function invalidate() {
        offered = undefined;
        const previous = viewing;
        viewing = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function current(ticket: Ticket) {
        return viewing === ticket && now() < ticket.expiresAt && samePlace(ticket.place, selected());
    }

    async function expire(ticket: Ticket) {
        let checking = false;
        try {
            for (let elapsed = 0; elapsed < viewLifetime && current(ticket); elapsed += 1000) {
                await sleep(1000);
                const contacts = ticket.visibleMutuals;
                if (!contacts || !current(ticket) || checking) continue;
                const showing = () => current(ticket) && ticket.visibleMutuals === contacts;
                checking = true;
                void verifyMutualMembersPage(cache, ticket.place, contacts, showing).catch(() => false).then(valid => {
                    if (!valid && showing()) invalidate();
                }).finally(() => { checking = false; });
            }
        } finally {
            if (viewing === ticket) invalidate();
        }
    }

    function membersOnPage(contacts: Contact[], start: number) {
        return contacts.slice(start, start + pageSize).filter((contact): contact is MutualContact => Boolean(contact.mutualGuilds));
    }

    function show(ticket: Ticket, selection: Selection, result: Feed | string, pageIndex = 0) {
        if (ticket.selection !== selection) return;
        if (!current(ticket)) { if (viewing === ticket) invalidate(); return; }
        const previous = ticket.page;
        const label = listLabels[selection.list];
        const start = pageIndex * pageSize;
        const contacts = typeof result === "string" ? [] : result.contacts;
        const countLabel = contacts.length === 0 ? `Aucun ${label.singular} confirmé dans le cache de ce serveur.`
            : contacts.length === 1 ? `Un ${label.singular} figure dans le cache de ce serveur.`
            : `${contacts.length} ${label.plural} figurent dans le cache de ce serveur.`;
        const note = typeof result !== "string" && result.bounded ? " La recherche a atteint sa limite locale."
            : selection.list === "mutual" ? " La liste dépend des adhésions connues sur cet appareil." : "";
        const text = typeof result === "string" ? result : countLabel + note;
        let next: Page | undefined;
        const buttons = lists.filter(list => list !== selection.list).map(list => ({
            label: listLabels[list].button,
            onPress() { if (ticket.page === next) void browse(ticket, list); }
        }));
        const sections: Section[] = [
            { type: "buttons", buttons },
            { type: "text", text },
            ...contacts.slice(start, start + pageSize).map(({ id, username, displayName, mutualGuilds }) => ({
                type: "text" as const, title: displayName ?? username ?? id,
                text: mutualGuilds ? `Au moins ${mutualGuilds.length + 1} serveurs en commun confirmés dans le cache.`
                    : username && displayName && username !== displayName ? "@" + username + " · " + id : id
            }))
        ];
        const pagination = [];
        const navigate = (label: string, index: number) => ({ label, onPress() {
            if (ticket.page !== next) return;
            if (selection.list !== "mutual") { show(ticket, selection, result, index); return; }
            void showMutualPage(ticket, selection, result, index, next);
        } });
        if (pageIndex > 0) pagination.push(navigate("Précédente", pageIndex - 1));
        if (start + pageSize < contacts.length) pagination.push(navigate("Suivante", pageIndex + 1));
        if (pagination.length) sections.push({ type: "buttons", buttons: pagination });
        try {
            next = open({ title: label.title, sections, onClose() { if (next && viewing === ticket && ticket.page === next) invalidate(); } });
        } catch { invalidate(); return; }
        if (!current(ticket) || ticket.selection !== selection) { next.revoke(); return; }
        ticket.page = next;
        ticket.visibleMutuals = selection.list === "mutual" && typeof result !== "string" ? membersOnPage(contacts, start) : undefined;
        previous?.revoke();
    }

    async function showMutualPage(ticket: Ticket, selection: Selection, result: Feed | string, index: number, page?: Page) {
        if (typeof result === "string") return;
        const showing = () => current(ticket) && ticket.selection === selection && ticket.page === page;
        if (!showing() || selection.checkingPage) return;
        selection.checkingPage = true;
        try {
            if (await verifyMutualMembersPage(cache, ticket.place, membersOnPage(result.contacts, index * pageSize), showing)) {
                show(ticket, selection, result, index);
                return;
            }
        } catch { }
        finally { selection.checkingPage = false; }
        if (showing()) invalidate();
    }

    async function browse(ticket: Ticket, list: List) {
        if (!current(ticket)) { if (viewing === ticket) invalidate(); return; }
        const selection = ticket.selection = { list };
        if (ticket.page) show(ticket, selection, "Vérification du cache du compte actif…");
        const isCurrent = () => current(ticket) && ticket.selection === selection;
        if (!isCurrent()) return;
        function failure(text: string) {
            if (!isCurrent()) return;
            if (ticket.page) show(ticket, selection, text);
            else { invalidate(); ui.toast?.(text); }
        }
        try {
            const sorting = sortMode(settings.serverInfoFriendsSorting);
            const result = list === "mutual"
                ? await readMutualMembers(cache, ticket.place, isCurrent)
                : await readContactList(cache, ticket.place, list, sorting);
            if (!isCurrent()) return;
            if (!result) return failure("Impossible de vérifier le serveur dans le cache du compte actif.");
            if (list === "mutual") {
                if (sorting === "none") result.contacts.sort((a, b) => (b.mutualGuilds?.length ?? 0) - (a.mutualGuilds?.length ?? 0));
                else sortContacts(result.contacts, sorting);
                await showMutualPage(ticket, selection, result, 0, ticket.page);
            } else show(ticket, selection, result);
        } catch {
            failure("Impossible de lire cette liste dans le cache du serveur.");
        }
    }

    const remove = ui.addMenuAction({
        target: "guild", label: title,
        visible(context) {
            offered = selected(context);
            return offered !== undefined;
        },
        onPress(context) {
            const place = offered;
            offered = undefined;
            if (!place || !samePlace(place, selected(context))) return;
            invalidate();
            const expiresAt = now() + viewLifetime;
            if (!Number.isFinite(expiresAt)) return;
            const ticket = viewing = { place, expiresAt };
            void expire(ticket).catch(() => undefined);
            void browse(ticket, "friends");
        }
    });
    host.onAccountSwitch(account => { observedAccount = isSnowflake(account) ? account : null; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); try { remove(); } catch { } });
    return { title, description: "Affiche les amis et les utilisateurs bloqués ou ignorés qui figurent dans le cache du serveur actif.", refresh: invalidate };
}
