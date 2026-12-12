/*
 * Midnightcord port of Vencord PermissionsViewer by Vendicated and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId: string | null; guildId: string | null; channelId: string | null; };
type MenuTarget = "guild" | "channel" | "user";
type MenuContext = { target: string; id: string; guildId?: string; channelId?: string; userId?: string; currentUserId: string | null; };
type Response = { status: number; ok: boolean; text(): string; };
type SortOrder = "0" | "1";
type Selection = { target: MenuTarget; id: string; account: string; foregroundGuild: string | null; foregroundChannel: string | null; };
type Role = { id: string; name: string; position: number; permissions: bigint; };
type Overwrite = { id: string; type: 0 | 1; allow: bigint; deny: bigint; };
type Member = { name: string; roleIds: Set<string>; };
type MemberRoles = { name: string; owner: boolean; roles: Role[]; };
type PageButton = { label: string; onPress(): void; };
type TextSection = { type: "text"; title?: string; text: string; };
type Section = TextSection | { type: "buttons"; buttons: PageButton[]; };
type Page = { revoke(): void; };
type View = { selection: Selection; loading: boolean; };
type ListPage<Row> = {
    title: string;
    backLabel: string;
    rows: Row[];
    intro(start: number, end: number): string;
    label(row: Row, visible: Row[]): string;
    details(row: Row): TextSection[];
    onBack?(): void;
};

interface Host {
    settings: {
        define(schema: {
            permissionsViewerEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            permissionsViewerSortOrder: { type: "select"; title: string; default: SortOrder; options: { label: string; value: SortOrder; }[]; onChange(): void; };
        }): { readonly permissionsViewerEnabled: boolean; readonly permissionsViewerSortOrder?: SortOrder; };
    };
    ui: {
        addMenuAction?(options: {
            target: MenuTarget; label: string; visible(context: MenuContext): boolean; onPress(context: MenuContext): void;
        }): (() => void) | undefined;
        currentPlace?(): Place;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): Page;
        toast?(text: string): void;
    };
    discord?: { get?(path: string): Promise<Response>; getForForeground?(account: string, path: string): Promise<Response>; };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

// https://docs.discord.com/developers/topics/permissions#bitwise-permission-flags
const permissionLabels: Readonly<Record<number, string>> = {
    0: "Créer des invitations",
    1: "Expulser des membres",
    2: "Bannir des membres",
    3: "Administrateur",
    4: "Gérer les salons",
    5: "Gérer le serveur",
    6: "Ajouter des réactions",
    7: "Consulter le journal d’audit",
    8: "Parler en priorité",
    9: "Diffuser une vidéo ou un écran",
    10: "Voir les salons",
    11: "Envoyer des messages",
    12: "Envoyer des messages de synthèse vocale",
    13: "Gérer les messages",
    14: "Intégrer des liens",
    15: "Joindre des fichiers",
    16: "Lire l’historique des messages",
    17: "Mentionner @everyone, @here et tous les rôles",
    18: "Utiliser des émojis externes",
    19: "Voir les statistiques du serveur",
    20: "Se connecter aux salons vocaux",
    21: "Parler dans les salons vocaux",
    22: "Couper le micro des membres",
    23: "Couper le son des membres",
    24: "Déplacer les membres en vocal",
    25: "Utiliser l’activité vocale",
    26: "Changer son pseudo",
    27: "Gérer les pseudos",
    28: "Gérer les rôles",
    29: "Gérer les webhooks",
    30: "Gérer les expressions du serveur",
    31: "Utiliser les commandes d’applications",
    32: "Demander à parler",
    33: "Gérer les événements",
    34: "Gérer les fils",
    35: "Créer des fils publics",
    36: "Créer des fils privés",
    37: "Utiliser des stickers externes",
    38: "Envoyer des messages dans les fils",
    39: "Utiliser les activités",
    40: "Exclure temporairement des membres",
    41: "Voir les statistiques de monétisation",
    42: "Utiliser la boîte à sons",
    43: "Créer des expressions du serveur",
    44: "Créer des événements",
    45: "Utiliser des sons externes",
    46: "Envoyer des messages vocaux",
    48: "Définir le statut d’un salon vocal",
    49: "Envoyer des sondages",
    50: "Utiliser des applications externes",
    51: "Épingler des messages",
    52: "Ignorer le mode lent"
};

const pageSize = 10;
const maxRoles = 512;
const maxOverwrites = 1_024;
const maxResponse = 1_048_576;
const maxRolePosition = 1_000_000;
const guildChannelTypes = new Set([0, 2, 4, 5, 13, 15, 16]);
const obfuscatedChannelFlag = 1 << 17;

function roleName(value: string) {
    return [...value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").trim()].slice(0, 100).join("");
}

function permissionBits(value: unknown) {
    if (typeof value === "string" && /^(?:0|[1-9]\d{0,38})(?![\s\S])/.test(value)) return BigInt(value);
}

function parseResponse(response: Response, maxLength = maxResponse): unknown {
    if (response.status !== 200 || !response.ok) return;
    const text = response.text();
    if (typeof text === "string" && text.length <= maxLength) return JSON.parse(text);
}

function decodeRoles(rows: unknown, guild: string) {
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > maxRoles) return;
    const roles: Role[] = [];
    const ids = new Set<string>();
    for (const role of rows) {
        if (!role || typeof role !== "object" || !isSnowflake(role.id) || ids.has(role.id)
            || typeof role.name !== "string" || role.name.length > 200
            || !Number.isSafeInteger(role.position) || role.position < 0 || role.position > maxRolePosition) return;
        const name = roleName(role.name);
        const permissions = permissionBits(role.permissions);
        if (!name || permissions === undefined) return;
        roles.push({ id: role.id, name, position: role.position, permissions });
        ids.add(role.id);
    }
    if (!ids.has(guild)) return;
    return roles.sort((left, right) => right.position - left.position
        || left.id.length - right.id.length || (left.id < right.id ? -1 : 1));
}

function decodeOverwrites(text: string, channel: string, guild: string | null) {
    if (text.length > maxResponse || !guild) return;
    const data = JSON.parse(text) as {
        id?: unknown; guild_id?: unknown; type?: unknown; flags?: unknown; permission_overwrites?: unknown;
    } | null;
    if (data?.id !== channel || data.guild_id !== guild
        || typeof data.type !== "number" || !guildChannelTypes.has(data.type)
        || (data.flags !== undefined && (typeof data.flags !== "number" || !Number.isSafeInteger(data.flags)
            || data.flags < 0 || (data.flags & obfuscatedChannelFlag) !== 0))
        || !Array.isArray(data.permission_overwrites) || data.permission_overwrites.length > maxOverwrites) return;
    const rows: Overwrite[] = [];
    const ids = new Set<string>();
    for (const overwrite of data.permission_overwrites) {
        if (!overwrite || typeof overwrite !== "object" || !isSnowflake(overwrite.id) || ids.has(overwrite.id)
            || (overwrite.type !== 0 && overwrite.type !== 1) || (overwrite.id === guild && overwrite.type !== 0)) return;
        const allow = permissionBits(overwrite.allow);
        const deny = permissionBits(overwrite.deny);
        if (allow === undefined || deny === undefined) return;
        rows.push({ id: overwrite.id, type: overwrite.type, allow, deny });
        ids.add(overwrite.id);
    }
    const priority = (row: Overwrite) => row.id === guild ? -1 : row.type;
    return rows.sort((a, b) => priority(a) - priority(b));
}

function decodeMember(data: unknown, userId: string, guildId: string): Member | undefined {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const row = data as { user?: { id?: unknown; global_name?: unknown; username?: unknown; }; guild_id?: unknown; nick?: unknown; roles?: unknown; };
    if (row.user?.id !== userId || (row.guild_id !== undefined && row.guild_id !== guildId)
        || !Array.isArray(row.roles) || row.roles.length > maxRoles) return;
    const roles = new Set<string>();
    for (const id of row.roles) {
        if (!isSnowflake(id) || id === guildId || roles.has(id)) return;
        roles.add(id);
    }
    const names = [row.nick, row.user.global_name, row.user.username];
    const name = names.map(value => typeof value === "string" && value.length <= 200 ? roleName(value) : "").find(Boolean);
    return { name: name ?? `Membre ${userId}`, roleIds: roles };
}

function decodeMemberRoles(data: unknown, guildId: string, userId: string, member: Member): MemberRoles | undefined {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const guild = data as { id?: unknown; owner_id?: unknown; roles?: unknown; unavailable?: unknown; };
    if (guild.id !== guildId || !isSnowflake(guild.owner_id) || guild.unavailable === true) return;
    const roles = decodeRoles(guild.roles, guildId)?.filter(role => role.id === guildId || member.roleIds.has(role.id));
    if (roles?.length === member.roleIds.size + 1) return { name: member.name, owner: guild.owner_id === userId, roles };
}

function* grantedBits(permissions: bigint) {
    for (let bit = 0; permissions > 0n; bit++, permissions >>= 1n) {
        if ((permissions & 1n) !== 0n) yield bit;
    }
}

function permissionLabel(bit: number) {
    return permissionLabels[bit] ?? `Permission non répertoriée (bit ${bit})`;
}

function describePermissions(permissions: bigint) {
    const labels = Array.from(grantedBits(permissions), permissionLabel);
    return labels.length ? labels.join("\n") : "Aucune permission déclarée.";
}

function attributedPermissions(roles: Role[], order: SortOrder | undefined) {
    const priority = order === "1" ? [...roles].reverse() : roles;
    const granted = new Set<number>();
    const lines: string[] = [];
    for (const role of priority) {
        for (const bit of grantedBits(role.permissions)) {
            if (granted.has(bit)) continue;
            granted.add(bit);
            lines.push(`${permissionLabel(bit)} · ${role.name}`);
        }
    }
    return lines;
}

export function registerPermissionsViewer(host: Host, defaults: { enabled?: boolean; permissionsSortOrder?: number; } = {}) {
    const { ui, discord } = host;
    if (typeof ui.addMenuAction !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof discord?.get !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const currentPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const get = discord.get.bind(discord);
    const getForForeground = ui.supportsRevocablePageOnClose === true && typeof discord.getForForeground === "function"
        ? discord.getForForeground.bind(discord) : undefined;
    let active = true;
    let account: string | null | undefined;
    let view: View | undefined;
    let page: Page | undefined;
    let frame: object | undefined;
    const settings = host.settings.define({
        permissionsViewerEnabled: { type: "switch", title: "Examiner les permissions Discord", default: defaults.enabled !== false, onChange: invalidate },
        permissionsViewerSortOrder: {
            type: "select", title: "Rôle affiché comme source d’une permission", default: defaults.permissionsSortOrder === 1 ? "1" : "0",
            options: [{ label: "Rôle le plus haut", value: "0" }, { label: "Rôle le plus bas", value: "1" }], onChange: invalidate
        }
    });

    function clearPage() {
        frame = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function invalidate() {
        view = undefined;
        clearPage();
    }

    function getPlace() {
        try { return currentPlace(); } catch { return; }
    }

    function select(target: MenuTarget, context: MenuContext): Selection | undefined {
        if (!active || settings.permissionsViewerEnabled !== true || context.target !== target || !isSnowflake(context.id)
            || !isSnowflake(context.currentUserId) || (account !== undefined && account !== context.currentUserId)) return;
        const place = getPlace();
        if (!place || place.currentUserId !== context.currentUserId) return;
        if (target === "guild") {
            if (context.guildId !== undefined && context.guildId !== context.id) return;
        } else {
            if (!isSnowflake(place.guildId) || !isSnowflake(place.channelId)
                || (context.guildId != null && context.guildId !== place.guildId)) return;
            if (target === "channel" && (context.channelId !== context.id || place.channelId !== context.id)) return;
            if (target === "user" && (!getForForeground || (context.userId != null && context.userId !== context.id)
                || (context.channelId != null && context.channelId !== place.channelId))) return;
        }
        return { target, id: context.id, account: context.currentUserId, foregroundGuild: place.guildId, foregroundChannel: place.channelId };
    }

    function isCurrent(current: View) {
        const { selection } = current;
        const place = getPlace();
        return active && settings.permissionsViewerEnabled === true && view === current
            && (account === undefined || account === selection.account) && place?.currentUserId === selection.account
            && place.guildId === selection.foregroundGuild && place.channelId === selection.foregroundChannel;
    }

    function unavailable(current: View) {
        if (!isCurrent(current)) return;
        invalidate();
        const messages = {
            guild: "Impossible de lire les rôles de ce serveur.",
            channel: "Impossible de lire les permissions de ce salon.",
            user: "Impossible de vérifier les rôles de ce membre dans le serveur actif."
        };
        try { ui.toast?.(messages[current.selection.target]); } catch { }
    }

    function render(current: View, title: string, sections: (button: (label: string, next: () => void) => PageButton) => Section[]) {
        if (!isCurrent(current)) return;
        clearPage();
        const token = frame = {};
        const opened = open({
            title,
            ...(current.selection.target === "user" && { onClose() { if (frame === token) invalidate(); } }),
            sections: sections((label, next) => ({
                label,
                onPress() {
                    if (frame !== token) return;
                    if (!isCurrent(current)) {
                        invalidate();
                        return;
                    }
                    try { next(); } catch { unavailable(current); }
                }
            }))
        });
        if (frame !== token || !isCurrent(current)) {
            opened.revoke();
            return;
        }
        page = opened;
    }

    function showList<Row>(current: View, list: ListPage<Row>, start = 0) {
        const { rows } = list;
        const end = Math.min(start + pageSize, rows.length);
        render(current, list.title, button => {
            const sections: Section[] = [{ type: "text", text: list.intro(start, end) }];
            const visible = rows.slice(start, end);
            for (const row of visible) {
                const label = list.label(row, visible);
                sections.push({ type: "buttons", buttons: [button(label, () => {
                    render(current, label, back => [
                        ...list.details(row),
                        { type: "buttons", buttons: [back(list.backLabel, () => showList(current, list, start))] }
                    ]);
                })] });
            }
            const navigation: PageButton[] = [];
            if (start > 0) navigation.push(button("Page précédente", () => showList(current, list, start - pageSize)));
            if (end < rows.length) navigation.push(button("Page suivante", () => showList(current, list, end)));
            if (list.onBack) navigation.push(button("Retour au membre", list.onBack));
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
            return sections;
        });
    }

    function showRoles(current: View, rows: Role[], onBack?: () => void) {
        showList(current, {
            title: onBack ? "Rôles attribués au membre" : "Permissions des rôles", backLabel: "Retour aux rôles", rows, onBack,
            intro: (start, end) => `Rôles ${start + 1} à ${end} sur ${rows.length}. Sélectionne un rôle pour lire ses permissions de serveur.`,
            label: (role, visible) => visible.filter(other => other.name === role.name).length > 1
                ? `${role.name} · ${role.id}` : role.name,
            details: role => [
                { type: "text", title: "Rôle", text: `Identifiant · ${role.id}\nValeur brute · ${role.permissions}` },
                { type: "text", title: "Permissions déclarées", text: describePermissions(role.permissions) }
            ]
        });
    }

    function showOverwrites(current: View, rows: Overwrite[]) {
        showList(current, {
            title: "Permissions du salon", backLabel: "Retour aux règles", rows,
            intro: (start, end) => rows.length
                ? `Règles ${start + 1} à ${end} sur ${rows.length}. Sélectionne une règle pour voir les autorisations et les refus propres à ce salon.`
                : "Ce salon ne déclare aucune règle spécifique.",
            label: row => row.id === current.selection.foregroundGuild ? "@everyone"
                : `${row.type === 0 ? "Rôle" : "Membre"} · ${row.id}`,
            details: row => [
                { type: "text", title: "Autorisations déclarées", text: describePermissions(row.allow) },
                { type: "text", title: "Refus déclarés", text: describePermissions(row.deny) }
            ]
        });
    }

    function showMember(current: View, member: MemberRoles) {
        render(current, "Permissions du membre", button => [
            { type: "text", title: member.name, text: member.owner
                ? "Propriétaire du serveur · accès à toutes les permissions."
                : member.roles.some(role => (role.permissions & 8n) !== 0n)
                    ? "Administrateur · un des rôles attribués donne accès à toutes les permissions du serveur."
                    : "Permissions de serveur déclarées par les rôles attribués et par @everyone." },
            { type: "buttons", buttons: [
                button("Rôles attribués", () => showRoles(current, member.roles, () => showMember(current, member))),
                button("Origine des permissions", () => showMemberGrants(current, member))
            ] }
        ]);
    }

    function showMemberGrants(current: View, member: MemberRoles, start = 0,
        lines = attributedPermissions(member.roles, settings.permissionsViewerSortOrder)) {
        const end = Math.min(start + pageSize, lines.length);
        render(current, "Origine des permissions", button => {
            const navigation: PageButton[] = [];
            if (start > 0) navigation.push(button("Page précédente", () => showMemberGrants(current, member, start - pageSize, lines)));
            if (end < lines.length) navigation.push(button("Page suivante", () => showMemberGrants(current, member, end, lines)));
            navigation.push(button("Retour au membre", () => showMember(current, member)));
            return [
                { type: "text", title: member.name, text: lines.slice(start, end).join("\n") || "Aucune permission déclarée." },
                { type: "buttons", buttons: navigation }
            ];
        });
    }

    async function readMemberRoles(current: View, read: NonNullable<typeof getForForeground>) {
        const { id, account, foregroundGuild } = current.selection;
        if (!foregroundGuild) return unavailable(current);
        const base = `/guilds/${foregroundGuild}`;
        const response = await read(account, `${base}/members/${id}`);
        if (!isCurrent(current)) return;
        const member = decodeMember(parseResponse(response, 128 * 1024), id, foregroundGuild);
        if (!member) return unavailable(current);
        const guild = await read(account, base);
        if (!isCurrent(current)) return;
        const result = decodeMemberRoles(parseResponse(guild), foregroundGuild, id, member);
        current.loading = false;
        if (result) showMember(current, result);
        else unavailable(current);
    }

    async function readPermissions(target: MenuTarget, context: MenuContext) {
        const selection = select(target, context);
        if (!selection || (view?.loading && isCurrent(view) && view.selection.target === target && view.selection.id === selection.id)) return;
        invalidate();
        const current: View = view = { selection, loading: true };
        try {
            if (!isCurrent(current)) return;
            if (target === "user") {
                if (getForForeground) await readMemberRoles(current, getForForeground);
                return;
            }
            const response = await get(target === "guild" ? `/guilds/${selection.id}/roles` : `/channels/${selection.id}`);
            if (!isCurrent(current)) return;
            if (!response.ok || response.status !== 200) {
                unavailable(current);
                return;
            }
            current.loading = false;
            const text = response.text();
            if (target === "guild") {
                const roles = decodeRoles(text.length <= maxResponse ? JSON.parse(text) : undefined, selection.id);
                if (roles) showRoles(current, roles);
                else unavailable(current);
            } else {
                const overwrites = decodeOverwrites(text, selection.id, selection.foregroundGuild);
                if (overwrites) showOverwrites(current, overwrites);
                else unavailable(current);
            }
        } catch { unavailable(current); }
    }

    const addMenu = ui.addMenuAction.bind(ui);
    function registerMenu(target: MenuTarget, label: string) {
        try {
            return addMenu({
                target, label,
                visible: context => Boolean(select(target, context)),
                onPress(context) { void readPermissions(target, context); }
            });
        } catch { return; }
    }
    const removeGuild = registerMenu("guild", "Permissions des rôles");
    const removeChannel = registerMenu("channel", "Permissions du salon");
    const removeUser = getForForeground && registerMenu("user", "Permissions du membre");
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => {
        active = false;
        invalidate();
        try { removeGuild?.(); } catch { }
        try { removeChannel?.(); } catch { }
        try { removeUser?.(); } catch { }
    });

    return { title: "Permissions", description: "Consulte les permissions déclarées des rôles, du salon ouvert et des membres du serveur actif." };
}
