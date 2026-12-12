/*
 * Midnightcord port of BetterRoleDot's role color actions by Ven and AutumnVN.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
type Context = Place & { target: string; id: string; userId?: string; };
type Selection = { account: string; guild: string; channel: string; user: string; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type Row = { kind?: unknown; id?: unknown; name?: unknown; position?: unknown; primaryColor?: unknown; secondaryColor?: unknown; tertiaryColor?: unknown; };
type Color = { key: "primary" | "secondary" | "tertiary"; hex: string; label: string; };
type Role = { id: string; name: string; position: number; colors: Color[]; };

interface Host {
    settings: { define(schema: { betterRoleDotEnabled: {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }; }): { readonly betterRoleDotEnabled: boolean; }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    ui: {
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): Place;
        addMenuAction?(options: {
            target: "user"; label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Couleurs des rôles du membre";
const unavailable = "Impossible de vérifier les couleurs de ce membre dans le cache du compte actif.";
const empty = "Aucun rôle coloré vérifié pour ce membre dans ce serveur.";
const maxRoles = 512;
const perPage = 7;

// Read only the chosen member and guild in the signed-in account's own cache. Return the three
// documented color values and ordinary role labels, without permissions or other members' roles.
const colorsSql = `
WITH verified AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN JSON_EXTRACT(CAST(v AS TEXT), '$.id') END = ?1
), member_doc AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM members WHERE k = ?2 AND EXISTS (SELECT 1 FROM verified)
), guild_doc AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 1048576 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM guilds WHERE k = ?3 AND EXISTS (SELECT 1 FROM verified)
), membership AS (
    SELECT JSON_EXTRACT(doc, '$.roles') AS roles FROM member_doc
    WHERE CAST(JSON_EXTRACT(doc, '$.user_id') AS TEXT) = ?4
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR CAST(JSON_EXTRACT(doc, '$.user.id') AS TEXT) = ?4)
        AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null' OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?5)
        AND JSON_TYPE(doc, '$.roles') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.roles') <= ${maxRoles}
), guild_roles AS (
    SELECT CASE WHEN JSON_TYPE(doc, '$.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.roles')
        WHEN JSON_TYPE(doc, '$.properties.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.properties.roles') END AS roles
    FROM guild_doc
    WHERE doc IS NOT NULL AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?5)
        AND (JSON_TYPE(doc, '$.properties.id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.properties.id') AS TEXT) = ?5)
), assigned AS (
    SELECT CAST(items.value AS TEXT) AS id FROM membership CROSS JOIN JSON_EACH(membership.roles) AS items
    WHERE items.type IN ('text', 'integer') AND CAST(items.value AS TEXT) <> ?5
    GROUP BY id HAVING COUNT(*) = 1
), entries AS (
    SELECT CASE WHEN role.type = 'object' THEN role.value END AS doc FROM guild_roles CROSS JOIN JSON_EACH(guild_roles.roles) AS role
    LIMIT ${maxRoles + 1}
), source AS (
    SELECT ?4 AS id FROM membership CROSS JOIN guild_roles WHERE guild_roles.roles IS NOT NULL
        AND (SELECT COUNT(*) FROM entries) <= ${maxRoles}
)
SELECT 'member' AS kind, id, NULL AS name, NULL AS position, NULL AS primaryColor, NULL AS secondaryColor, NULL AS tertiaryColor FROM source
UNION ALL SELECT 'role', assigned.id,
    CASE WHEN JSON_TYPE(entries.doc, '$.name') = 'text' AND LENGTH(JSON_EXTRACT(entries.doc, '$.name')) <= 100
        THEN JSON_EXTRACT(entries.doc, '$.name') END,
    CASE WHEN JSON_TYPE(entries.doc, '$.position') = 'integer' THEN JSON_EXTRACT(entries.doc, '$.position') END,
    CASE WHEN JSON_TYPE(entries.doc, '$.colors') = 'object' THEN CASE WHEN JSON_TYPE(entries.doc, '$.colors.primary_color') = 'integer'
        THEN JSON_EXTRACT(entries.doc, '$.colors.primary_color') END
        WHEN COALESCE(JSON_TYPE(entries.doc, '$.colors'), 'null') = 'null' AND JSON_TYPE(entries.doc, '$.color') = 'integer'
        THEN JSON_EXTRACT(entries.doc, '$.color') END,
    CASE WHEN JSON_TYPE(entries.doc, '$.colors.secondary_color') = 'integer' THEN JSON_EXTRACT(entries.doc, '$.colors.secondary_color') END,
    CASE WHEN JSON_TYPE(entries.doc, '$.colors.tertiary_color') = 'integer' THEN JSON_EXTRACT(entries.doc, '$.colors.tertiary_color') END
FROM entries JOIN assigned ON assigned.id = CAST(JSON_EXTRACT(entries.doc, '$.id') AS TEXT)
WHERE EXISTS (SELECT 1 FROM source) AND JSON_TYPE(entries.doc, '$.id') IN ('text', 'integer');`;

function sameScope(left: Selection | undefined, right: Selection | undefined) {
    return !!left && left.account === right?.account && left.guild === right.guild && left.channel === right.channel && left.user === right.user;
}

function rolePriority(first: Role, second: Role) {
    return second.position - first.position || first.id.length - second.id.length || (first.id < second.id ? -1 : 1);
}

function color(value: unknown, key: Color["key"], label: string): Color | undefined {
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 0xffffff) return;
    return { key, label, hex: "#" + value.toString(16).toUpperCase().padStart(6, "0") };
}

async function readRoles(store: NonNullable<Host["stores"]>, selection: Selection) {
    const { account, guild, user } = selection;
    const key = guild.padStart(20, "0");
    const rows = await store.sql<Row>(colorsSql, account, key + ":" + user.padStart(20, "0"), key, user, guild);
    if (!Array.isArray(rows) || rows[0]?.kind !== "member" || rows[0].id !== user || rows.length > maxRoles + 1) throw new Error();
    const roles: Role[] = [];
    const seen = new Set<string>();
    for (const row of rows.slice(1)) {
        if (row?.kind !== "role" || !isSnowflake(row.id) || row.id === guild || seen.has(row.id)) throw new Error();
        seen.add(row.id);
        const primary = color(row.primaryColor, "primary", "Couleur principale");
        if (!primary || typeof row.position !== "number" || !Number.isSafeInteger(row.position) || row.position < 0 || row.position > 1_000_000) continue;
        const colors = [primary];
        const secondary = color(row.secondaryColor, "secondary", "Couleur secondaire");
        const tertiary = color(row.tertiaryColor, "tertiary", "Couleur tertiaire");
        if (secondary) colors.push(secondary);
        if (tertiary) colors.push(tertiary);
        roles.push({ id: row.id, name: safeProfileName(row.name)?.trim() || `Rôle ${row.id}`, position: row.position, colors });
    }
    return roles.sort(rolePriority);
}

export function registerBetterRoleDot(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function" || typeof stores?.sql !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const cache = stores;
    const where = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    let loaded = true;
    let account: string | null | undefined;
    let offered: Selection | undefined;
    let selected: Selection | undefined;
    let reading: object | undefined;
    let panel: { page?: Page; } | undefined;
    const settings = host.settings.define({
        betterRoleDotEnabled: { type: "switch", default: defaults.enabled === true, title: "Copier les couleurs de rôles dans le menu utilisateur", onChange: reset }
    });

    function foreground(user: string): Selection | undefined {
        if (!loaded || settings.betterRoleDotEnabled !== true || !isSnowflake(user)) return;
        try {
            const { currentUserId, channelId, guildId } = where();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (account === undefined || account === currentUserId)) return { account: currentUserId, guild: guildId, channel: channelId, user };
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

    function current(selection: Selection) {
        if (selected !== selection) return false;
        if (sameScope(selection, foreground(selection.user))) return true;
        reset();
        return false;
    }

    function present(selection: Selection, sections: (valid: () => boolean) => Section[]) {
        if (!current(selection)) return;
        close();
        const next: NonNullable<typeof panel> = panel = {};
        const valid = () => panel === next && current(selection);
        try {
            const page = open({ title, sections: sections(valid), onClose() { if (panel === next) reset(); } });
            if (valid()) next.page = page;
            else page.revoke();
        } catch {
            if (valid()) { reset(); notice(unavailable); }
        }
    }

    async function read(selection: Selection, valid: () => boolean, accept: (roles: Role[]) => void) {
        if (reading || !valid()) return;
        const ticket = reading = {};
        try {
            const roles = await readRoles(cache, selection);
            if (reading === ticket && valid()) accept(roles);
        } catch {
            if (reading === ticket && valid()) notice(unavailable);
        } finally {
            if (reading === ticket) reading = undefined;
        }
    }

    function list(selection: Selection, roles: Role[], start = 0) {
        present(selection, valid => {
            if (!roles.length) return [{ type: "text", text: empty }];
            const sections: Section[] = [{ type: "buttons", buttons: roles.slice(start, start + perPage).map(role => ({
                label: `${role.name} · ${role.colors[0].hex}`,
                onPress() { if (valid()) detail(selection, roles, start, role); }
            })) }];
            const navigation: Button[] = [];
            if (start > 0) navigation.push({ label: "Page précédente", onPress() { if (valid()) list(selection, roles, start - perPage); } });
            if (start + perPage < roles.length) navigation.push({ label: "Page suivante", onPress() { if (valid()) list(selection, roles, start + perPage); } });
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
            return sections;
        });
    }

    function detail(selection: Selection, roles: Role[], start: number, role: Role) {
        present(selection, valid => {
            const buttons: Button[] = role.colors.map(shade => ({
                label: `Copier ${shade.hex}`,
                onPress() {
                    void read(selection, valid, fresh => {
                        const actual = fresh.find(entry => entry.id === role.id);
                        if (shade.hex === actual?.colors.find(entry => entry.key === shade.key)?.hex) {
                            copy(shade.hex);
                            notice("Couleur du rôle copiée.");
                        } else {
                            if (actual) detail(selection, fresh, 0, actual);
                            else list(selection, fresh);
                            notice("Les couleurs du membre ont changé.");
                        }
                    });
                }
            }));
            buttons.push({ label: "Retour aux rôles", onPress() { if (valid()) list(selection, roles, start); } });
            return [{ type: "text", title: role.name, text: role.colors.map(shade => `${shade.label} · ${shade.hex}`).join("\n") },
                { type: "buttons", buttons }];
        });
    }

    const removeAction = ui.addMenuAction({
        target: "user", label: title,
        visible(context) { offered = picked(context); return offered !== undefined; },
        onPress(context) {
            const selection = offered;
            offered = undefined;
            if (!selection || !sameScope(selection, picked(context)) || reading) return;
            reset();
            selected = selection;
            void read(selection, () => current(selection), roles => list(selection, roles));
        }
    });
    host.onAccountSwitch(id => { account = id; reset(); });
    host.onUnload(() => { loaded = false; reset(); try { removeAction(); } catch { } });
    return { title: "BetterRoleDot", description: "Copie les couleurs des rôles du membre sélectionné dans le serveur actif." };
}
