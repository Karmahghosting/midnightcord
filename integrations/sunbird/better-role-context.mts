/*
 * Midnightcord port of BetterRoleContext's role-color and role-icon actions.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { allowsForegroundPatch } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";
import { collectGuildRoleMembers } from "./clickable-roles.mts";

type Scope = { account: string; guild: string; channel: string | null; member?: string; };
type Context = { target: string; id: string; guildId?: string; userId?: string; currentUserId?: string | null; };
type Role = { id: string; name: string; position: number; color?: string; icon?: string; };
type IconFormat = "png" | "webp" | "jpg";
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "image"; title: string; url: string; width: number; height: number; }
    | { type: "input"; label: string; maxLength: number; initial: string; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type ReadResponse = { ok: boolean; status: number; text(): string; };
type RoleColors = { primary_color: number; secondary_color: number | null; tertiary_color: number | null; };
type RoleChange = { name: string; } | { colors: RoleColors; };
type ManagementRole = { id: string; name?: string; position: number; permissions: string; managed: boolean; colors?: RoleColors; };
type EditableRole = ManagementRole & { name: string; colors: RoleColors; };
type Management = { guildName: string; authority: string; roles: EditableRole[]; };

interface Host {
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    discord?: {
        foregroundUser?(): string | null;
        canReadForForeground?(path: string): boolean;
        getForForeground?(account: string, path: string): Promise<ReadResponse>;
        canPatchForForeground?(path: string): boolean;
        patchForForeground?(account: string, path: string, body: RoleChange): Promise<ReadResponse>;
    };
    settings: { define(schema: {
        betterRoleContextEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        betterRoleContextOpen: { type: "button"; title: string; onPress(): void; };
        betterRoleContextIconFormat?: {
            type: "select"; title: string; default: IconFormat;
            options: readonly { label: string; value: IconFormat; }[]; onChange(): void;
        };
    }): { readonly betterRoleContextEnabled: boolean; readonly betterRoleContextIconFormat?: IconFormat; }; };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        supportsRevocablePageOnClose?: boolean;
        supportsRevocablePageInput?: boolean;
        supportsPageImages?: boolean;
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
        addMenuAction?(options: {
            target: "guild" | "user"; label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        copy?(text: string): void;
        toast?(text: string): void;
    };
}

const title = "Couleurs et icônes de rôles";
const openLabel = "Voir les rôles du serveur actif";
const memberTitle = "Voir les rôles de ce membre";
const unavailable = "Impossible de lire les rôles de ce serveur.";
const maxResponse = 1_048_576;
const maxRoles = 512;
const pageSize = 8;
const iconHash = /^[a-f0-9]{32}(?![\s\S])/u;
const formats: readonly IconFormat[] = ["png", "webp", "jpg"];
const permissionMissing = "Impossible de vérifier les droits et la hiérarchie des rôles de ce serveur.";
const updateMissing = "Discord n’a pas confirmé la modification. Rouvre la liste pour vérifier le rôle.";
const adminPermission = 1n << 3n;
const manageRolesPermission = 1n << 28n;

function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function parseResponse(response: ReadResponse) {
    if (!response.ok || response.status !== 200) return;
    const text = response.text();
    if (typeof text === "string" && text.length <= maxResponse) return object(JSON.parse(text));
}

function roleName(value: unknown) {
    const name = safeProfileName(value);
    if (name && name.length <= 100) return name;
}

function rgb(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffff;
}

function catalogColors(role: Record<string, unknown>): RoleColors | undefined {
    if (role.colors === undefined && rgb(role.color)) return { primary_color: role.color, secondary_color: null, tertiary_color: null };
    const colors = object(role.colors);
    if (!colors) return;
    const { primary_color, secondary_color, tertiary_color } = colors;
    if (rgb(primary_color) && (secondary_color === null || rgb(secondary_color)) && (tertiary_color === null || rgb(tertiary_color))) {
        return { primary_color, secondary_color, tertiary_color };
    }
}

function managementFrom(guild: Record<string, unknown> | undefined, member: Record<string, unknown> | undefined, scope: Scope): Management | undefined {
    if (guild?.id !== scope.guild || !isSnowflake(guild.owner_id) || !Array.isArray(guild.roles) || guild.roles.length > maxRoles
        || !member || object(member.user)?.id !== scope.account || member.pending === true || !Array.isArray(member.roles)
        || member.roles.length > maxRoles || !member.roles.every(isSnowflake)) return;
    const guildName = safeProfileName(guild.name);
    if (!guildName) return;
    if (member.communication_disabled_until != null) {
        const timeout = typeof member.communication_disabled_until === "string" ? Date.parse(member.communication_disabled_until) : NaN;
        if (!Number.isFinite(timeout) || timeout > Date.now()) return;
    }
    const ids = new Set(member.roles);
    if (ids.size !== member.roles.length || ids.has(scope.guild)) return;
    const catalog = new Map<string, ManagementRole>();
    for (const raw of guild.roles) {
        const role = object(raw);
        if (!role || !isSnowflake(role.id) || catalog.has(role.id) || typeof role.managed !== "boolean"
            || typeof role.position !== "number" || !Number.isInteger(role.position) || role.position < 0 || role.position > 1_000_000
            || typeof role.permissions !== "string" || !/^(?:0|[1-9]\d{0,31})(?![\s\S])/u.test(role.permissions)) return;
        catalog.set(role.id, {
            id: role.id, name: roleName(role.name), position: role.position, permissions: role.permissions,
            managed: role.managed, colors: catalogColors(role)
        });
    }
    const base = catalog.get(scope.guild);
    if (!base || base.position !== 0) return;
    const isOwner = guild.owner_id === scope.account;
    let permissions = BigInt(base.permissions);
    let highest = 0;
    const actorRoles = [];
    for (const id of [...ids].sort()) {
        const role = catalog.get(id);
        if (!role) return;
        permissions |= BigInt(role.permissions);
        highest = Math.max(highest, role.position);
        actorRoles.push([id, role.position, role.permissions]);
    }
    if (!isOwner && (permissions & (adminPermission | manageRolesPermission)) === 0n) return;
    // Equal positions are left to Discord's role settings. The write never relies on a tie-break.
    const roles = [...catalog.values()].filter((role): role is EditableRole => role.id !== scope.guild && !role.managed
        && !!role.name && !!role.colors && (isOwner || role.position < highest))
        .sort((first, second) => second.position - first.position || first.id.length - second.id.length || first.id.localeCompare(second.id));
    return { guildName, authority: JSON.stringify([guild.owner_id, guildName, base.permissions, actorRoles]), roles };
}

function readColor(value: unknown) {
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 0xffffff) return;
    return "#" + value.toString(16).padStart(6, "0").toUpperCase();
}

function rolesFrom(text: string, guild: string, showIcons: boolean): Role[] | undefined {
    if (typeof text !== "string" || text.length > maxResponse) return;
    const rows: unknown = JSON.parse(text);
    if (!Array.isArray(rows) || rows.length > maxRoles) return;
    const result: Role[] = [];
    const ids = new Set<string>();
    for (const row of rows) {
        const role = object(row);
        if (!role || !isSnowflake(role.id) || role.id === guild) continue;
        if (ids.has(role.id)) return;
        ids.add(role.id);
        const name = safeProfileName(role.name);
        const { position } = role;
        if (!name || name.length > 100 || typeof position !== "number" || !Number.isInteger(position)
            || position < 0 || position > 1_000_000) continue;
        const primary = role.colors === undefined ? role.color : object(role.colors)?.primary_color;
        if (primary !== undefined && !rgb(primary)) continue;
        const color = readColor(primary);
        const icon = showIcons && typeof role.icon === "string" && iconHash.test(role.icon) ? role.icon : undefined;
        result.push({ id: role.id, name, position, color, icon });
    }
    return result.sort((first, second) => second.position - first.position || first.id.length - second.id.length || first.id.localeCompare(second.id));
}

function sameScope(first: Scope | undefined, second: Scope | undefined) {
    return first !== undefined && first.account === second?.account && first.guild === second.guild && first.channel === second.channel;
}

export function registerBetterRoleContext(host: Host, defaults: { enabled?: boolean; roleIconFileFormat?: IconFormat; } = {}) {
    const { discord, ui } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function" || typeof discord?.getForForeground !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const read = discord.getForForeground.bind(discord);
    const get = (account: string, path: string) => {
        if (discord.canReadForForeground && !discord.canReadForForeground(path)) throw new Error(unavailable);
        return read(account, path);
    };
    const patch = ui.supportsRevocablePageInput === true && typeof discord.patchForForeground === "function"
        ? discord.patchForForeground.bind(discord) : undefined;
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const showIcons = ui.supportsPageImages === true;
    let active = true;
    let observedAccount: string | null | undefined;
    let offered: Scope | undefined;
    let selected: Scope | undefined;
    let reading: Scope | undefined;
    let editing = false;
    let view: object | undefined;
    let page: Page | undefined;
    const settings = host.settings.define({
        betterRoleContextEnabled: {
            type: "switch", title: "Consulter les rôles du serveur et des membres", default: defaults.enabled === true, onChange: invalidate
        },
        betterRoleContextOpen: { type: "button", title: openLabel, onPress: browse },
        ...(showIcons && {
            betterRoleContextIconFormat: {
                type: "select" as const, title: "Format d’aperçu des icônes de rôles",
                default: defaults.roleIconFileFormat && formats.includes(defaults.roleIconFileFormat) ? defaults.roleIconFileFormat : "png" as const,
                options: formats.map(value => ({ label: value.toUpperCase(), value })), onChange: invalidate
            }
        })
    });

    function foreground(): Scope | undefined {
        if (!active || settings.betterRoleContextEnabled !== true) return;
        try {
            const { currentUserId: account, guildId: guild, channelId: channel } = getPlace();
            if (isSnowflake(account) && isSnowflake(guild) && (channel == null || isSnowflake(channel))
                && (!discord?.foregroundUser || discord.foregroundUser() === account)
                && (observedAccount === undefined || observedAccount === account)) return { account, guild, channel: channel ?? null };
        } catch { }
    }

    function scopeFromMenu(context: Context, target: "guild" | "user") {
        const scope = foreground();
        if (!scope || context.target !== target || (context.guildId !== undefined && context.guildId !== scope.guild)
            || (context.currentUserId != null && context.currentUserId !== scope.account)) return;
        if (target === "guild") return context.id === scope.guild ? scope : undefined;
        if (scope.channel && context.currentUserId === scope.account && isSnowflake(context.id)
            && (context.userId === undefined || context.userId === context.id)) return { ...scope, member: context.id };
    }

    function closePage() {
        const previous = page;
        page = undefined;
        view = undefined;
        try { previous?.revoke(); } catch { }
    }

    function invalidate() {
        offered = undefined;
        selected = undefined;
        closePage();
    }

    function current(scope: Scope) {
        if (selected !== scope) return false;
        if (sameScope(scope, foreground())) return true;
        invalidate();
        return false;
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function present(scope: Scope, build: (valid: () => boolean) => Section[], heading = title) {
        if (!current(scope)) return;
        closePage();
        const ticket = view = {};
        const valid = () => view === ticket && current(scope);
        try {
            const next = open({
                title: heading, sections: build(valid),
                onClose() { if (view === ticket && selected === scope) invalidate(); }
            });
            if (valid()) page = next;
            else next.revoke();
        } catch {
            if (valid()) { invalidate(); notice(unavailable); }
        }
    }

    function rolePath(scope: Scope, roleId: string) { return `/guilds/${scope.guild}/roles/${roleId}`; }

    function canEdit(scope: Scope, roleId: string) {
        return patch !== undefined && allowsForegroundPatch(discord, rolePath(scope, roleId));
    }

    function canEditRoles(scope: Scope, roles: Role[]) {
        return patch !== undefined
            && (typeof discord?.canPatchForForeground !== "function" || roles.some(role => canEdit(scope, role.id)));
    }

    function list(scope: Scope, roles: Role[], index = 0) {
        present(scope, valid => {
            const roleButtons = roles.slice(index, index + pageSize).map(role => ({
                label: role.name,
                onPress() { if (valid()) detail(scope, roles, index, role); }
            }));
            const navigation: Button[] = [];
            if (!scope.member && canEditRoles(scope, roles)) navigation.push({ label: "Modifier un rôle", onPress() { if (valid()) void beginEdit(scope, roles, index, valid); } });
            if (index > 0) navigation.push({ label: "Rôles précédents", onPress() { if (valid()) list(scope, roles, index - pageSize); } });
            if (index + pageSize < roles.length) {
                navigation.push({ label: "Rôles suivants", onPress() { if (valid()) list(scope, roles, index + pageSize); } });
            }
            const sections: Section[] = roleButtons.length ? [{ type: "buttons", buttons: roleButtons }] : [];
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
            return sections;
        }, scope.member ? memberTitle : title);
    }

    async function readManagement(scope: Scope, valid: () => boolean) {
        const path = `/guilds/${scope.guild}`;
        const member = await get(scope.account, `${path}/members/${scope.account}`);
        if (!valid()) return;
        const record = parseResponse(member);
        if (object(record?.user)?.id !== scope.account) return;
        const guild = await get(scope.account, path);
        if (valid()) return managementFrom(parseResponse(guild), record, scope);
    }

    async function beginEdit(scope: Scope, gallery: Role[], galleryPage: number, valid: () => boolean, roleId?: string) {
        if (editing || !valid() || (roleId === undefined ? !canEditRoles(scope, gallery) : !canEdit(scope, roleId))) return;
        editing = true;
        try {
            const verified = await readManagement(scope, valid);
            if (!valid()) return;
            if (!verified) return notice(permissionMissing);
            const proof = { ...verified, roles: verified.roles.filter(role => canEdit(scope, role.id)
                && (!scope.member || gallery.some(item => item.id === role.id))) };
            if (!proof.roles.length) return notice("Aucun rôle modifiable sous ton rôle le plus élevé.");
            const back = () => list(scope, gallery, galleryPage);
            function show(index = 0) {
                present(scope, currentView => {
                    const buttons = proof.roles.slice(index, index + pageSize).map(role => ({
                        label: role.name,
                        onPress() { if (currentView()) pickField(scope, proof, role, () => show(index), back); }
                    }));
                    const navigation: Button[] = [];
                    if (index > 0) navigation.push({ label: "Rôles précédents", onPress() { if (currentView()) show(index - pageSize); } });
                    if (index + pageSize < proof.roles.length) {
                        navigation.push({ label: "Rôles suivants", onPress() { if (currentView()) show(index + pageSize); } });
                    }
                    navigation.push({ label: "Retour aux rôles", onPress() { if (currentView()) back(); } });
                    return [{ type: "buttons", buttons }, { type: "buttons", buttons: navigation }];
                }, "Rôles modifiables");
            }
            if (!roleId) return show();
            const role = proof.roles.find(candidate => candidate.id === roleId);
            if (role) pickField(scope, proof, role, show, back);
            else notice("Ce rôle est géré par Discord ou se trouve trop haut dans la hiérarchie.");
        } catch { if (valid()) notice(permissionMissing); }
        finally { editing = false; }
    }

    function pickField(scope: Scope, original: Management, role: EditableRole, back: () => void, gallery: () => void) {
        present(scope, valid => {
            const simpleColor = role.colors.secondary_color === null && role.colors.tertiary_color === null;
            const buttons: Button[] = [{ label: "Modifier le nom", onPress() { if (valid()) editField("name"); } }];
            if (simpleColor) buttons.push({ label: "Modifier la couleur", onPress() { if (valid()) editField("colors"); } });
            buttons.push({ label: "Retour aux rôles modifiables", onPress() { if (valid()) back(); } });
            return [{ type: "text", text: role.name }, { type: "buttons", buttons }];
        }, "Modifier un rôle");

        function editField(field: "name" | "colors") {
            const name = field === "name";
            const hex = (color: number) => `#${color.toString(16).padStart(6, "0").toUpperCase()}`;
            present(scope, valid => [{
                type: "input", label: name ? "Nouveau nom" : "Nouvelle couleur (#RRGGBB)", maxLength: name ? 100 : 7,
                initial: name ? role.name : hex(role.colors.primary_color),
                onSubmit(value) {
                    if (!valid() || typeof value !== "string") return;
                    const text = value.trim();
                    const change = name
                        ? (roleName(text) === text && { name: text })
                        : (/^#[0-9A-Fa-f]{6}(?![\s\S])/u.test(text)
                            && { colors: { primary_color: Number.parseInt(text.slice(1), 16), secondary_color: null, tertiary_color: null } });
                    if (!change) return notice(name ? "Saisis un nom de rôle valide, de 1 à 100 caractères." : "Saisis une couleur au format #RRGGBB.");
                    const before = name ? role.name : hex(role.colors.primary_color);
                    const after = "name" in change ? change.name : hex(change.colors.primary_color);
                    if (before === after) return notice("La valeur est déjà appliquée à ce rôle.");
                    confirm(scope, original, role, change, `${before} → ${after}`, () => editField(field), gallery);
                }
            }, { type: "buttons", buttons: [{
                label: "Retour", onPress() { if (valid()) pickField(scope, original, role, back, gallery); }
            }] }], name ? "Modifier le nom du rôle" : "Modifier la couleur du rôle");
        }
    }

    function confirm(scope: Scope, before: Management, role: EditableRole, change: RoleChange, summary: string, back: () => void, gallery: () => void) {
        present(scope, valid => [
            { type: "text", text: `${before.guildName} · ${role.name}` },
            { type: "text", text: summary },
            { type: "buttons", buttons: [
                { label: "Appliquer la modification", onPress() { if (valid()) void apply(scope, before, role, change, valid, gallery); } },
                { label: "Retour", onPress() { if (valid()) back(); } }
            ] }
        ], "Confirmer la modification du rôle");
    }

    async function apply(scope: Scope, before: Management, role: EditableRole, change: RoleChange, valid: () => boolean, gallery: () => void) {
        if (!patch || editing || !valid() || !canEdit(scope, role.id)) return;
        editing = true;
        let dispatched = false;
        try {
            const latest = await readManagement(scope, valid);
            if (!valid()) return;
            const target = latest?.roles.find(candidate => candidate.id === role.id);
            if (latest?.authority !== before.authority || JSON.stringify(target) !== JSON.stringify(role)) {
                gallery();
                return notice("Le rôle ou tes droits ont changé. Ouvre à nouveau la modification pour vérifier les valeurs.");
            }
            if (!canEdit(scope, role.id) || !valid()) return;
            dispatched = true;
            const response = await patch(scope.account, rolePath(scope, role.id), change);
            if (!valid()) return;
            if (response.status === 403) return notice("Discord refuse la modification de ce rôle avec tes droits actuels.");
            if (response.status === 429) return notice("Discord limite les modifications de rôles. Réessaie plus tard.");
            const result = parseResponse(response);
            const matches = result?.id === role.id && ("name" in change ? result.name === change.name
                : JSON.stringify(catalogColors(result)) === JSON.stringify(change.colors));
            if (!matches) return notice(updateMissing);
            notice("Rôle modifié.");
            void readRoles(scope);
        } catch { if (valid()) notice(dispatched ? updateMissing : permissionMissing); }
        finally { editing = false; }
    }

    async function showMembers(scope: Scope, roles: Role[], index: number, role: Role, valid: () => boolean) {
        if (!valid() || !host.stores) return;
        try {
            const result = await collectGuildRoleMembers(host.stores, scope.account, scope.guild, role);
            if (!valid()) return;
            if (result.role.name !== role.name || result.role.position !== role.position)
                return notice("Le rôle a changé. Rouvre la liste des rôles.");
            present(scope, live => [
                { type: "text", text: result.names.join("\n") || "Aucun membre trouvé dans le cache." },
                { type: "text", text: result.more ? "20 premiers membres trouvés dans le cache."
                    : result.bounded ? "Recherche limitée aux premières fiches en cache." : "Membres disponibles sur cet appareil." },
                { type: "buttons", buttons: [{ label: "Retour au rôle", onPress() { if (live()) detail(scope, roles, index, role); } }] }
            ], role.name);
        } catch { if (valid()) notice("Impossible de vérifier les membres du rôle en cache."); }
    }

    function detail(scope: Scope, roles: Role[], index: number, role: Role, previewIcon = false) {
        present(scope, valid => {
            const sections: Section[] = [{ type: "text", text: role.name }];
            const buttons: Button[] = [];
            if (host.stores?.sql && role.id !== scope.guild) {
                let loading = false;
                buttons.push({ label: "Voir les membres en cache", onPress() {
                    if (loading || !valid()) return;
                    loading = true;
                    void showMembers(scope, roles, index, role, valid).finally(() => { loading = false; });
                } });
            }
            const { color, icon } = role;
            if (color) buttons.push({
                label: "Copier " + color,
                onPress() {
                    if (!valid()) return;
                    try { copy(color); notice("Couleur du rôle copiée."); }
                    catch { notice("Impossible de copier la couleur du rôle."); }
                }
            });
            if (icon) {
                if (previewIcon) {
                    const chosen = settings.betterRoleContextIconFormat;
                    const format = chosen && formats.includes(chosen) ? chosen : "png";
                    const url = "https://cdn.discordapp.com/role-icons/" + role.id + "/" + icon + "." + format + "?size=128";
                    sections.push({ type: "image", title: "Icône du rôle", url, width: 128, height: 128 });
                } else buttons.push({ label: "Voir l’icône", onPress() { if (valid()) detail(scope, roles, index, role, true); } });
            }
            buttons.push({ label: "Copier l’identifiant du rôle", onPress() {
                if (!valid()) return;
                try { copy(role.id); notice("Identifiant du rôle copié."); }
                catch { notice("Impossible de copier l’identifiant du rôle."); }
            } });
            if (canEdit(scope, role.id)) buttons.push({ label: "Modifier ce rôle", onPress() { if (valid()) void beginEdit(scope, roles, index, valid, role.id); } });
            buttons.push({ label: "Retour aux rôles", onPress() { if (valid()) list(scope, roles, index); } });
            sections.push({ type: "buttons", buttons });
            return sections;
        });
    }

    async function readRoles(scope: Scope) {
        reading = scope;
        try {
            let assigned: Set<string> | undefined;
            if (scope.member) {
                const memberResponse = await get(scope.account, `/guilds/${scope.guild}/members/${scope.member}`);
                if (!current(scope)) return;
                const member = parseResponse(memberResponse);
                if (!member || object(member.user)?.id !== scope.member || (member.guild_id !== undefined && member.guild_id !== scope.guild)
                    || !Array.isArray(member.roles) || member.roles.length > maxRoles || !member.roles.every(isSnowflake)
                    || new Set(member.roles).size !== member.roles.length || member.roles.includes(scope.guild)) {
                    invalidate();
                    return notice("Impossible de vérifier les rôles de ce membre sur le serveur actif.");
                }
                assigned = new Set(member.roles);
                if (!assigned.size) {
                    invalidate();
                    return notice("Ce membre n’a aucun rôle sur le serveur actif.");
                }
                if (!current(scope)) return;
            }
            const response = await get(scope.account, "/guilds/" + scope.guild + "/roles");
            if (!current(scope)) return;
            if (!response.ok || response.status !== 200) {
                notice(response.status === 429 ? "Discord limite la lecture des rôles. Réessaie dans un moment." : unavailable);
                invalidate();
                return;
            }
            const catalog = rolesFrom(response.text(), scope.guild, showIcons);
            const roles = assigned ? catalog?.filter(role => assigned.has(role.id)) : catalog;
            if (!roles || (assigned && roles.length !== assigned.size) || (!roles.length && !canEditRoles(scope, roles))) {
                notice(!assigned && roles ? "Aucun rôle disponible pour ce serveur." : unavailable);
                invalidate();
                return;
            }
            list(scope, roles);
        } catch {
            if (current(scope)) { invalidate(); notice(unavailable); }
        } finally {
            if (reading === scope) reading = undefined;
        }
    }

    function start(scope: Scope) {
        if (reading || editing) return;
        invalidate();
        selected = scope;
        void readRoles(scope);
    }

    function browse() {
        const scope = foreground();
        if (scope) start(scope);
        else if (active && settings.betterRoleContextEnabled) notice("Ouvre un serveur pour consulter ses rôles.");
    }

    function addAction(target: "guild" | "user", label: string) {
        try {
            return ui.addMenuAction?.({
                target, label,
                visible(context) {
                    offered = scopeFromMenu(context, target);
                    return offered !== undefined;
                },
                onPress(context) {
                    const scope = offered;
                    offered = undefined;
                    const fresh = scopeFromMenu(context, target);
                    if (scope && sameScope(scope, fresh) && scope.member === fresh?.member) start(scope);
                }
            });
        } catch { }
    }

    const removeMember = addAction("user", memberTitle);
    const removeAction = addAction("guild", title);
    host.onAccountSwitch(account => { observedAccount = account; invalidate(); });
    host.onUnload(() => {
        active = false;
        invalidate();
        try { removeMember?.(); } catch { }
        try { removeAction?.(); } catch { }
    });
    return {
        title: "BetterRoleContext", description: "Consulte les rôles du serveur ou d’un membre et copie leur identifiant ou leur couleur.",
        enabledSetting: "betterRoleContextEnabled" as const, buttons: [{ label: openLabel, onPress: browse }]
    };
}
