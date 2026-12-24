/*
 * Midnightcord port of ClickableRoles by prism.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
type Context = Place & { target: string; id: string; userId?: string; };
type Scope = { account: string; guild: string; channel: string; user: string; };
type Role = { id: string; name: string; position: number; };
type Row = { kind?: unknown; id?: unknown; name?: unknown; position?: unknown; username?: unknown; globalName?: unknown; nick?: unknown; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };

interface Host {
    settings: { define(schema: { clickableRolesEnabled: {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }; }): { readonly clickableRolesEnabled: boolean; }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    ui: {
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): Place;
        addMenuAction?(options: {
            target: "user"; label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Membres par rôle";
const unavailable = "Impossible de vérifier ce membre et ses rôles dans le cache du compte actif.";
const maxRoleRows = 512;
const maxScannedMembers = 2_048;
const maxMembers = 20;
const rolesPerPage = 7;

// The authorized identity is the precise foreground account, guild and explicitly chosen member.
// This query returns only the role list that can be shown for that member.
const selectedRoles = (guildMenu = false) => `
WITH verified AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN JSON_EXTRACT(CAST(v AS TEXT), '$.id') END = ?1
), guild_doc AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 1048576 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM guilds WHERE k = ?2 AND EXISTS (SELECT 1 FROM verified)
), member_doc AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 16384 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM members WHERE k = ?3 AND EXISTS (SELECT 1 FROM verified)
), member AS (
    SELECT JSON_EXTRACT(doc, '$.roles') AS roles FROM member_doc
    WHERE CAST(JSON_EXTRACT(doc, '$.user_id') AS TEXT) = ?4
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR CAST(JSON_EXTRACT(doc, '$.user.id') AS TEXT) = ?4)
        AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null' OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?5)
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND JSON_TYPE(doc, '$.roles') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.roles') <= ${maxRoleRows}
), guild_roles AS (
    SELECT CASE WHEN JSON_TYPE(doc, '$.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.roles')
        WHEN JSON_TYPE(doc, '$.properties.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.properties.roles') END AS roles
    FROM guild_doc WHERE doc IS NOT NULL AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?5)
        AND (JSON_TYPE(doc, '$.properties.id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.properties.id') AS TEXT) = ?5)
), assigned AS (
    ${guildMenu ? "SELECT ?6 AS id FROM member WHERE ?4 = ?1 AND ?6 <> ?5" : `SELECT CAST(items.value AS TEXT) AS id FROM member CROSS JOIN JSON_EACH(member.roles) AS items
    WHERE items.type IN ('text', 'integer') AND CAST(items.value AS TEXT) <> ?5
    GROUP BY id HAVING COUNT(*) = 1`}
), entries AS (
    SELECT CASE WHEN role.type = 'object' THEN role.value END AS doc FROM guild_roles CROSS JOIN JSON_EACH(guild_roles.roles) AS role
    LIMIT ${maxRoleRows + 1}
), source AS (
    SELECT ?4 AS id FROM member CROSS JOIN guild_roles WHERE guild_roles.roles IS NOT NULL
        AND (SELECT COUNT(*) FROM entries) <= ${maxRoleRows}
), matches AS (
    SELECT assigned.id,
        CASE WHEN JSON_TYPE(entries.doc, '$.name') = 'text' AND LENGTH(JSON_EXTRACT(entries.doc, '$.name')) <= 100
            THEN JSON_EXTRACT(entries.doc, '$.name') END AS name,
        CASE WHEN JSON_TYPE(entries.doc, '$.position') = 'integer' THEN JSON_EXTRACT(entries.doc, '$.position') END AS position
    FROM entries JOIN assigned ON assigned.id = CAST(JSON_EXTRACT(entries.doc, '$.id') AS TEXT)
    WHERE EXISTS (SELECT 1 FROM source) AND JSON_TYPE(entries.doc, '$.id') IN ('text', 'integer')
)`;
const roleListSql = selectedRoles() + `
SELECT 'source' AS kind, id, NULL AS name, NULL AS position FROM source
UNION ALL SELECT 'role', id, name, position FROM matches;`;

// The bounded range starts at this guild's exact storage-key prefix. Nicknames and user names
// are projected only for matching membership rows, without returning users from another role.
const roleMembersSql = (guildMenu: boolean) => selectedRoles(guildMenu) + `
, role AS (
    SELECT id, name, position FROM matches WHERE id = ?6 AND (SELECT COUNT(*) FROM matches WHERE id = ?6) = 1
), loaded AS (
    SELECT k, CASE WHEN LENGTH(CAST(v AS BLOB)) <= 16384 AND JSON_VALID(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM members WHERE k >= ?2 || ':' AND k < ?2 || ';' AND EXISTS (SELECT 1 FROM role)
    ORDER BY k LIMIT ${maxScannedMembers + 1}
), ids AS (
    SELECT LTRIM(SUBSTR(k, 22), '0') AS id, doc FROM (SELECT * FROM loaded ORDER BY k LIMIT ${maxScannedMembers})
    WHERE LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*'
), holders AS (
    SELECT id, doc FROM ids WHERE LENGTH(id) BETWEEN 17 AND 20 AND CAST(JSON_EXTRACT(doc, '$.user_id') AS TEXT) = id
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR CAST(JSON_EXTRACT(doc, '$.user.id') AS TEXT) = id)
        AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null' OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?5)
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND JSON_TYPE(doc, '$.roles') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.roles') <= ${maxRoleRows}
        AND (SELECT COUNT(*) FROM JSON_EACH(JSON_EXTRACT(doc, '$.roles')) AS item
            WHERE item.type IN ('text', 'integer') AND CAST(item.value AS TEXT) = ?6) = 1
    ORDER BY id LIMIT ${maxMembers + 1}
), profiles AS (
    SELECT holders.id, holders.doc, CASE WHEN LENGTH(CAST(users.v AS BLOB)) <= 16384 AND JSON_VALID(CAST(users.v AS TEXT))
        THEN CAST(users.v AS TEXT) END AS profile FROM holders
    LEFT JOIN users ON users.k = SUBSTR('00000000000000000000' || holders.id, -20)
)
SELECT 'role' AS kind, id, name, position, NULL AS nick, NULL AS globalName, NULL AS username FROM role
UNION ALL SELECT 'bounded', '1', NULL, NULL, NULL, NULL, NULL FROM role WHERE (SELECT COUNT(*) FROM loaded) > ${maxScannedMembers}
UNION ALL SELECT 'member', id, NULL, NULL,
    CASE WHEN JSON_TYPE(doc, '$.nick') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.nick')) <= 64 THEN JSON_EXTRACT(doc, '$.nick') END,
    CASE WHEN CAST(JSON_EXTRACT(profile, '$.id') AS TEXT) = id AND JSON_TYPE(profile, '$.global_name') = 'text'
        AND LENGTH(JSON_EXTRACT(profile, '$.global_name')) <= 64 THEN JSON_EXTRACT(profile, '$.global_name') END,
    CASE WHEN CAST(JSON_EXTRACT(profile, '$.id') AS TEXT) = id AND JSON_TYPE(profile, '$.username') = 'text'
        AND LENGTH(JSON_EXTRACT(profile, '$.username')) <= 64 THEN JSON_EXTRACT(profile, '$.username') END
FROM profiles;`;

function sameScope(left: Scope | undefined, right: Scope | undefined) {
    return !!left && left.account === right?.account && left.guild === right.guild && left.channel === right.channel && left.user === right.user;
}

function args({ account, guild, user }: Omit<Scope, "channel">) {
    const guildKey = guild.padStart(20, "0");
    return [account, guildKey, `${guildKey}:${user.padStart(20, "0")}`, user, guild];
}

function readRole(row: Row, guild: string): Role | undefined {
    if (row?.kind !== "role" || !isSnowflake(row.id) || row.id === guild || typeof row.position !== "number"
        || !Number.isSafeInteger(row.position) || row.position < 0 || row.position > 1_000_000) return;
    return { id: row.id, name: safeProfileName(row.name)?.trim() || `Rôle ${row.id}`, position: row.position };
}

async function collectRoles(store: NonNullable<Host["stores"]>, scope: Scope) {
    const rows = await store.sql<Row>(roleListSql, ...args(scope));
    if (!Array.isArray(rows) || rows[0]?.kind !== "source" || rows[0].id !== scope.user || rows.length > maxRoleRows + 1) throw new Error();
    const roles: Role[] = [];
    const ids = new Set<string>();
    for (const row of rows.slice(1)) {
        const role = readRole(row, scope.guild);
        if (!role || ids.has(role.id)) throw new Error();
        ids.add(role.id);
        roles.push(role);
    }
    return roles.sort((first, second) => second.position - first.position || first.id.length - second.id.length || (first.id < second.id ? -1 : 1));
}

export function collectGuildRoleMembers(store: NonNullable<Host["stores"]>, account: string, guild: string, role: Role) {
    // The guild menu chooses a role directly. Verify the current user's own
    // membership rather than requiring them to hold the role they inspect.
    return collectMembers(store, { account, guild, user: account }, role, true);
}

async function collectMembers(store: NonNullable<Host["stores"]>, scope: Omit<Scope, "channel">, role: Role, guildMenu = false) {
    const rows = await store.sql<Row>(roleMembersSql(guildMenu), ...args(scope), role.id);
    const actual = readRole(rows[0], scope.guild);
    if (actual?.id !== role.id || rows.length > maxMembers + 3) throw new Error();
    const bounded = rows[1]?.kind === "bounded" && rows[1].id === "1";
    const members = rows.slice(bounded ? 2 : 1);
    const ids = new Set<string>();
    const names = members.slice(0, maxMembers).map(row => {
        if (row?.kind !== "member" || !isSnowflake(row.id) || ids.has(row.id)) throw new Error();
        ids.add(row.id);
        const nick = safeProfileName(row.nick)?.trim();
        const globalName = safeProfileName(row.globalName)?.trim();
        const username = safeProfileName(row.username)?.trim();
        const label = nick || globalName;
        return label && username && label !== username ? `${label} · @${username}` : label || username || row.id;
    });
    return { role: actual, names, bounded, more: members.length > maxMembers };
}

export function registerClickableRoles(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof stores?.sql !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const cache = stores;
    const place = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    let loaded = true;
    let trackedAccount: string | null | undefined;
    let offered: Scope | undefined;
    let selected: Scope | undefined;
    let reading: object | undefined;
    let panel: { page?: Page; } | undefined;
    const settings = host.settings.define({
        clickableRolesEnabled: { type: "switch", default: defaults.enabled === true, title: "Membres par rôle dans le menu utilisateur", onChange: reset }
    });

    function foreground(user: string): Scope | undefined {
        if (!loaded || settings.clickableRolesEnabled !== true || !isSnowflake(user)) return;
        try {
            const { currentUserId, channelId, guildId } = place();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (trackedAccount === undefined || trackedAccount === currentUserId)) return { account: currentUserId, guild: guildId, channel: channelId, user };
        } catch { }
    }

    function picked(context: Context) {
        const scope = foreground(context.id);
        if (scope && context.target === "user" && (context.userId == null || context.userId === scope.user)
            && (context.channelId == null || context.channelId === scope.channel) && (context.guildId == null || context.guildId === scope.guild)
            && (context.currentUserId == null || context.currentUserId === scope.account)) return scope;
    }

    function close() {
        const previous = panel;
        panel = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function reset() { offered = undefined; selected = undefined; reading = undefined; close(); }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function active(scope: Scope) {
        if (selected !== scope) return false;
        if (sameScope(scope, foreground(scope.user))) return true;
        reset();
        return false;
    }

    function present(scope: Scope, sections: (valid: () => boolean) => Section[]) {
        if (!active(scope)) return;
        close();
        const opening: NonNullable<typeof panel> = panel = {};
        const valid = () => panel === opening && active(scope);
        try {
            const page = open({ title, sections: sections(valid), onClose() { if (panel === opening) reset(); } });
            if (valid()) opening.page = page;
            else page.revoke();
        } catch {
            if (valid()) { reset(); notice(unavailable); }
        }
    }

    async function read<T>(valid: () => boolean, load: () => Promise<T>, accept: (result: T) => void) {
        if (reading || !valid()) return;
        const ticket = reading = {};
        try {
            const result = await load();
            if (reading === ticket && valid()) accept(result);
        } catch {
            if (reading === ticket && valid()) notice(unavailable);
        } finally {
            if (reading === ticket) reading = undefined;
        }
    }

    function roles(scope: Scope, assigned: Role[], start = 0) {
        present(scope, valid => {
            if (!assigned.length) return [{ type: "text", text: "Aucun rôle dans le cache pour ce membre." }];
            const buttons = assigned.slice(start, start + rolesPerPage).map(role => ({ label: role.name, onPress() {
                void read(valid, () => collectMembers(cache, scope, role), result => {
                    present(scope, viewing => {
                        const sections: Section[] = [{ type: "text", title: result.role.name,
                            text: result.names.length ? result.names.join("\n") : "Aucun membre trouvé dans le cache." }];
                        const info = result.more ? "Les 20 premiers membres trouvés dans le cache sont affichés."
                            : result.bounded ? `Recherche limitée aux ${maxScannedMembers} premières fiches du serveur en cache.`
                                : "Membres disponibles dans le cache de Discord.";
                        sections.push({ type: "text", text: info });
                        sections.push({ type: "buttons", buttons: [{ label: "Retour aux rôles", onPress() { if (viewing()) roles(scope, assigned, start); } }] });
                        return sections;
                    });
                });
            } }));
            const controls: Button[] = [];
            if (start > 0) controls.push({ label: "Page précédente", onPress() { if (valid()) roles(scope, assigned, start - rolesPerPage); } });
            if (start + rolesPerPage < assigned.length) controls.push({ label: "Page suivante", onPress() { if (valid()) roles(scope, assigned, start + rolesPerPage); } });
            const sections: Section[] = [{ type: "buttons", buttons }];
            if (controls.length) sections.push({ type: "buttons", buttons: controls });
            return sections;
        });
    }

    const removeAction = ui.addMenuAction({
        target: "user", label: title,
        visible(context) { offered = picked(context); return offered !== undefined; },
        onPress(context) {
            const scope = offered;
            offered = undefined;
            if (!scope || !sameScope(scope, picked(context)) || reading) return;
            reset();
            selected = scope;
            void read(() => active(scope), () => collectRoles(cache, scope), assigned => roles(scope, assigned));
        }
    });
    host.onAccountSwitch(id => { trackedAccount = id; reset(); });
    host.onUnload(() => { loaded = false; reset(); try { removeAction(); } catch { } });
    return { title: "ClickableRoles", description: "Consulte les membres en cache qui partagent un rôle du membre sélectionné." };
}
