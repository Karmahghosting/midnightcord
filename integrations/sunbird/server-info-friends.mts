/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheKey, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { account: string; guild: string; channel: string | null; };
type NativePlace = { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
type GuildMenu = { target: string; id: string; currentUserId?: string | null; guildId?: string | null; };
type Friend = { id: string; username?: string; displayName?: string; };
type Feed = { friends: Friend[]; bounded: boolean; };
type Section = { type: "text"; title?: string; text: string; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Page = { revoke(): void; };
type Ticket = { place: Place; expiresAt: number; page?: Page; };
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
const maxFriends = 100;
const pageSize = 8;
const viewLifetime = 30_000;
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
const friendsInGuildSql = `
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
), friends AS (
    SELECT id, doc FROM relationships_at_keys
    WHERE LENGTH(id) BETWEEN 17 AND 20 AND id <> ?1
        AND (LENGTH(id) < 20 OR id <= '18446744073709551615')
    GROUP BY id
    HAVING COUNT(*) = 1 AND MIN(CASE WHEN JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = id
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 1
        AND (JSON_EXTRACT(doc, '$.user') IS NULL OR JSON_EXTRACT(doc, '$.user.id') = id)
        AND ${present("doc")} THEN 1 ELSE 0 END) = 1
), members_in_guild AS (
    SELECT friends.id, friends.doc AS relationship, ${document("members.v", 16_384)} AS doc
    FROM friends JOIN members ON members.k = ?3 || ':' || SUBSTR('00000000000000000000' || friends.id, -20)
), matched AS (
    SELECT id, relationship FROM members_in_guild
    WHERE CAST(JSON_EXTRACT(doc, '$.user_id') AS TEXT) = id
        AND (JSON_EXTRACT(doc, '$.user') IS NULL OR CAST(JSON_EXTRACT(doc, '$.user.id') AS TEXT) = id)
        AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?2)
        AND ${present("doc")}
    ORDER BY id LIMIT ${maxFriends + 1}
), profiles AS (
    SELECT matched.id, matched.relationship, ${document("users.v", 16_384)} AS doc
    FROM matched LEFT JOIN users ON users.k = SUBSTR('00000000000000000000' || matched.id, -20)
), names AS (
    SELECT id,
        CASE WHEN JSON_EXTRACT(doc, '$.id') = id AND ${present("doc")} THEN doc END AS user,
        JSON_EXTRACT(relationship, '$.user') AS old_user
    FROM profiles
)
SELECT 0 AS kind, NULL AS id, NULL AS username, NULL AS displayName,
    (SELECT COUNT(*) FROM candidates) > ${maxRelationships} OR (SELECT COUNT(*) FROM matched) > ${maxFriends} AS bounded FROM scope
UNION ALL SELECT 1, id,
    COALESCE(${nameField("user", "username")}, ${nameField("old_user", "username")}),
    COALESCE(${nameField("user", "global_name")}, ${nameField("old_user", "global_name")}), NULL
FROM names ORDER BY kind, id;`;

function sortMode(value: unknown): Sort {
    return value === "username" || value === "none" ? value : "displayname";
}

async function readFriendList(store: MessageLogStores, place: Place, sorting: Sort): Promise<Feed | undefined> {
    const rows = await store.sql<{
        kind?: unknown; id?: unknown; username?: unknown; displayName?: unknown; bounded?: unknown;
    }>(friendsInGuildSql, place.account, place.guild, place.guild.padStart(20, "0"), logCacheKey(place.guild, place.account));
    const witness = rows[0];
    if (witness?.kind !== 0 || witness.id !== null || (witness.bounded !== 0 && witness.bounded !== 1)
        || rows.length > maxFriends + 2) return;
    const friends: Friend[] = [];
    const seen = new Set<string>();
    for (const row of rows.slice(1)) {
        const { id } = row;
        if (row.kind !== 1 || !isSnowflake(id) || id === place.account || seen.has(id)) return;
        seen.add(id);
        if (friends.length >= maxFriends) continue;
        friends.push({ id, username: safeProfileName(row.username) ?? undefined, displayName: safeProfileName(row.displayName) ?? undefined });
    }
    function sortLabel(friend: Friend) {
        return sorting === "username" ? friend.username ?? friend.displayName ?? friend.id
            : friend.displayName ?? friend.username ?? friend.id;
    }
    if (sorting !== "none") friends.sort((a, b) => sortLabel(a).localeCompare(sortLabel(b)) || a.id.localeCompare(b.id));
    return { friends, bounded: witness.bounded === 1 };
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
        try {
            for (let elapsed = 0; elapsed < viewLifetime && current(ticket); elapsed += 1000) await sleep(1000);
        } finally {
            if (viewing === ticket) invalidate();
        }
    }

    function show(ticket: Ticket, { friends, bounded }: Feed, pageIndex: number) {
        if (!current(ticket)) { if (viewing === ticket) invalidate(); return; }
        const previous = ticket.page;
        const start = pageIndex * pageSize;
        const text = friends.length === 0 ? "Aucun ami confirmé dans le cache de ce serveur."
            : friends.length === 1 ? "Un ami figure dans le cache de ce serveur."
            : `${friends.length} amis figurent dans le cache de ce serveur.`;
        const sections: Section[] = [
            { type: "text", text: bounded ? text + " La recherche a atteint sa limite locale." : text },
            ...friends.slice(start, start + pageSize).map(({ id, username, displayName }) => ({
                type: "text" as const, title: displayName ?? username ?? id, text: username && displayName && username !== displayName ? "@" + username + " · " + id : id
            }))
        ];
        let next: Page | undefined;
        const buttons = [];
        const navigate = (label: string, index: number) => ({
            label, onPress() { if (ticket.page === next) show(ticket, { friends, bounded }, index); }
        });
        if (pageIndex > 0) buttons.push(navigate("Précédente", pageIndex - 1));
        if (start + pageSize < friends.length) buttons.push(navigate("Suivante", pageIndex + 1));
        if (buttons.length) sections.push({ type: "buttons", buttons });
        next = open({ title, sections, onClose() { if (next && viewing === ticket && ticket.page === next) invalidate(); } });
        if (!current(ticket)) { next.revoke(); return; }
        ticket.page = next;
        previous?.revoke();
    }

    async function browse(ticket: Ticket) {
        try {
            const friends = await readFriendList(cache, ticket.place, sortMode(settings.serverInfoFriendsSorting));
            if (!current(ticket)) return;
            if (friends) show(ticket, friends, 0);
            else { invalidate(); ui.toast?.("Impossible de vérifier le serveur dans le cache du compte actif."); }
        } catch {
            if (current(ticket)) { invalidate(); ui.toast?.("Impossible de lire la liste des amis de ce serveur."); }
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
            void browse(ticket);
        }
    });
    host.onAccountSwitch(account => { observedAccount = isSnowflake(account) ? account : null; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); try { remove(); } catch { } });
    return { title, description: "Affiche depuis le menu du serveur ses amis confirmés dans le cache du compte actif.", refresh: invalidate };
}
