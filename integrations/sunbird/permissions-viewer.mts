/*
 * Midnightcord port of Vencord PermissionsViewer by Vendicated and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { applyChannelOverwrites, type ChannelOverwrite } from "./discord-channel-permissions.mts";
import { decodeEventLogsTimeout } from "./event-logs-timeouts.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId: string | null; guildId: string | null; channelId: string | null; };
type MenuTarget = "guild" | "channel" | "user";
type MenuContext = { target: string; id: string; guildId?: string; channelId?: string; userId?: string; currentUserId: string | null; };
type Response = { status: number; ok: boolean; text(): string; };
type SortOrder = "0" | "1";
type Selection = { target: MenuTarget; id: string; account: string; foregroundGuild: string | null; foregroundChannel: string | null; };
type Role = { id: string; name: string; position: number; permissions: bigint; };
type Member = { name: string; roleIds: Set<string>; timeout?: number | null; pending: boolean; bot: boolean; };
type MemberRoles = Omit<Member, "roleIds"> & { owner: boolean; roles: Role[]; };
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
const textChannelTypes = new Set([0, 5]);
const textActions = [10, 16, 11, 6, 12, 14, 15, 17, 18, 31, 37] as const;
const voiceActions = [20, 21, 9, 25, 8, 22, 23, 24, 39, 42, 45, 48, 4, ...textActions] as const;
const stageActions = [20, 32, 9, 22, 23, 24, 4, ...textActions] as const;
const voiceChannelTypes = new Set([2, 13]);
const viewChannel = 1n << 10n;
const sendMessages = 1n << 11n;
const readHistory = 1n << 16n;
const connect = 1n << 20n;
const requiresSendMessages = (1n << 12n) | (1n << 14n) | (1n << 15n) | (1n << 17n);
const administrator = 1n << 3n;
const stageModerator = (1n << 4n) | (1n << 22n) | (1n << 24n);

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

function decodeChannel(text: string, channel: string, guild: string | null) {
    if (text.length > maxResponse || !guild) return;
    const data = JSON.parse(text) as {
        id?: unknown; guild_id?: unknown; type?: unknown; flags?: unknown; permission_overwrites?: unknown;
    } | null;
    if (data?.id !== channel || data.guild_id !== guild
        || typeof data.type !== "number" || !guildChannelTypes.has(data.type)
        || (data.flags !== undefined && (typeof data.flags !== "number" || !Number.isSafeInteger(data.flags)
            || data.flags < 0 || data.flags > 0xffffffff || (data.flags & obfuscatedChannelFlag) !== 0))
        || !Array.isArray(data.permission_overwrites) || data.permission_overwrites.length > maxOverwrites) return;
    const rows: ChannelOverwrite[] = [];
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
    const priority = (row: ChannelOverwrite) => row.id === guild ? -1 : row.type;
    return { type: data.type, overwrites: rows.sort((a, b) => priority(a) - priority(b)) };
}

function decodeMember(data: unknown, userId: string, guildId: string): Member | undefined {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const row = data as { user?: { id?: unknown; global_name?: unknown; username?: unknown; bot?: unknown; }; guild_id?: unknown; nick?: unknown; roles?: unknown;
        pending?: unknown; communication_disabled_until?: unknown; };
    if (row.user?.id !== userId || (row.guild_id !== undefined && row.guild_id !== guildId)
        || !Array.isArray(row.roles) || row.roles.length > maxRoles
        || (row.user.bot !== undefined && typeof row.user.bot !== "boolean")
        || (row.pending != null && typeof row.pending !== "boolean")) return;
    const roles = new Set<string>();
    for (const id of row.roles) {
        if (!isSnowflake(id) || id === guildId || id === userId || roles.has(id)) return;
        roles.add(id);
    }
    const names = [row.nick, row.user.global_name, row.user.username];
    const name = names.map(value => typeof value === "string" && value.length <= 200 ? roleName(value) : "").find(Boolean);
    return { name: name ?? `Membre ${userId}`, roleIds: roles, pending: row.pending === true, bot: row.user.bot === true,
        timeout: decodeEventLogsTimeout(row.communication_disabled_until) };
}

function decodeMemberRoles(data: unknown, guildId: string, userId: string, member: Member): MemberRoles | undefined {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const guild = data as { id?: unknown; owner_id?: unknown; roles?: unknown; unavailable?: unknown; };
    if (guild.id !== guildId || !isSnowflake(guild.owner_id) || guild.unavailable === true) return;
    const roles = decodeRoles(guild.roles, guildId)?.filter(role => role.id === guildId || member.roleIds.has(role.id));
    if (roles?.length === member.roleIds.size + 1) {
        return { name: member.name, pending: member.pending, bot: member.bot, timeout: member.timeout, owner: guild.owner_id === userId, roles };
    }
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

function textChannelPermissions(
    member: MemberRoles, guild: string, user: string, overwrites: readonly ChannelOverwrite[], now: number
) {
    const assigned = new Set(member.roles.map(role => role.id));
    if (member.pending || overwrites.some(row => (row.allow & row.deny) !== 0n
        || (row.id === user && row.type !== 1) || (assigned.has(row.id) && row.type !== 0))) return;
    const base = member.roles.reduce((granted, role) => granted | role.permissions, 0n);
    if (member.owner) return { bits: -1n, confirmed: true, note: "Le propriétaire du serveur dispose de toutes les permissions du salon." };
    if ((base & administrator) !== 0n) return { bits: -1n, confirmed: true, note: "Le rôle Administrateur donne accès à toutes les permissions du salon." };

    let bits = applyChannelOverwrites(base, guild, user, assigned, overwrites);
    const deadline = member.timeout;
    const timedOut = typeof deadline === "number" && deadline > now;
    if (timedOut) bits &= viewChannel | readHistory;
    if ((bits & viewChannel) === 0n) bits = 0n;
    if ((bits & sendMessages) === 0n) bits &= ~requiresSendMessages;
    const note = timedOut ? "Exclusion temporaire active · " + new Date(deadline).toISOString()
        : deadline === undefined ? "Discord n’a pas fourni l’état de l’exclusion temporaire."
            : "Rôles du membre et autorisations de ce salon.";
    return { bits, note, confirmed: deadline !== undefined };
}

function voiceChannelPermissions(member: MemberRoles, response: Response, stage: boolean, now: number) {
    const data = parseResponse(response, 4_096) as { permissions?: unknown; } | undefined;
    const reported = permissionBits(data?.permissions);
    if (member.pending || reported === undefined) return;
    const admin = member.owner || member.roles.some(role => (role.permissions & administrator) !== 0n);
    const deadline = member.timeout;
    const timedOut = !admin && typeof deadline === "number" && deadline > now;
    let bits = timedOut ? reported & (viewChannel | readHistory) : reported;
    if ((bits & sendMessages) === 0n) bits &= ~requiresSendMessages;

    const source = stage ? "Droits calculés par Discord pour cette scène." : "Droits calculés par Discord pour ce salon vocal.";
    const details = [source];
    if (timedOut) details.push("Exclusion temporaire active · " + new Date(deadline).toISOString());
    else if (!admin && deadline === undefined) details.push("Discord n’a pas fourni l’état de l’exclusion temporaire.");
    if (member.bot) details.push("Pour les bots, Discord renvoie aussi les droits soumis aux conditions implicites d’accès.");
    if (stage) details.push("La prise de parole dépend aussi de l’état vocal du membre.");
    else details.push("Le statut du salon dépend aussi de la connexion du membre.");
    const masked = !member.bot || (bits & (viewChannel | connect)) === (viewChannel | connect);
    return { bits, note: details.join("\n"), confirmed: masked && (admin || deadline !== undefined) };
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

    function showOverwrites(current: View, rows: ChannelOverwrite[]) {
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
                : member.roles.some(role => (role.permissions & administrator) !== 0n)
                    ? "Administrateur · un des rôles attribués donne accès à toutes les permissions du serveur."
                    : "Permissions de serveur déclarées par les rôles attribués et par @everyone." },
            { type: "buttons", buttons: [
                button("Rôles attribués", () => showRoles(current, member.roles, () => showMember(current, member))),
                button("Origine des permissions", () => showMemberGrants(current, member)),
                ...(getForForeground && current.selection.foregroundChannel ? [
                    button("Permissions dans ce salon", () => { void readChannelPermissions(current, getForForeground); })
                ] : [])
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

    async function readChannelPermissions(current: View, read: NonNullable<typeof getForForeground>) {
        const { id, account, foregroundGuild: guild, foregroundChannel: channel } = current.selection;
        if (current.loading || !guild || !channel || !isCurrent(current)) return;
        const origin = frame;
        const valid = () => frame === origin && isCurrent(current);
        const notice = (message: string) => {
            if (valid()) try { ui.toast?.(message); } catch { }
        };
        current.loading = true;
        try {
            const response = await read(account, `/channels/${channel}`);
            if (!valid()) return;
            const selected = response.ok && response.status === 200 && decodeChannel(response.text(), channel, guild);
            if (!selected || (!textChannelTypes.has(selected.type) && !voiceChannelTypes.has(selected.type))) {
                return notice("Ouvre un salon textuel, vocal ou une scène visible pour vérifier les permissions du membre.");
            }
            const base = `/guilds/${guild}`;
            const memberResponse = await read(account, `${base}/members/${id}`);
            if (!valid()) return;
            const member = decodeMember(parseResponse(memberResponse, 128 * 1024), id, guild);
            if (!member) return notice("Impossible de vérifier ce membre dans le serveur actif.");
            const guildResponse = await read(account, base);
            if (!valid()) return;
            const roles = decodeMemberRoles(parseResponse(guildResponse), guild, id, member);
            if (!roles) return notice("Impossible de vérifier les rôles actuels de ce membre.");
            // Recheck the channel after the role requests so a changed overwrite cannot be presented as current.
            const latest = await read(account, `/channels/${channel}`);
            if (!valid()) return;
            const checked = latest.ok && latest.status === 200 && decodeChannel(latest.text(), channel, guild);
            const previousRules = new Map(selected.overwrites.map(row => [row.id, row]));
            if (!checked || checked.type !== selected.type || checked.overwrites.length !== selected.overwrites.length
                || checked.overwrites.some(row => {
                    const old = previousRules.get(row.id);
                    return old?.type !== row.type || old.allow !== row.allow || old.deny !== row.deny;
                })) {
                return notice("Les règles du salon ont changé. Ouvre à nouveau les permissions du membre.");
            }
            const voice = voiceChannelTypes.has(checked.type);
            const stage = checked.type === 13;
            const actions: readonly number[] = stage ? stageActions : voice ? voiceActions : textActions;
            let summary;
            if (voice) {
                const permissionResponse = await read(account, `/channels/${channel}/permissions/member/${id}?implicit=true`);
                if (!valid()) return;
                if (permissionResponse.status === 403) return notice("Discord exige l’accès au salon vocal pour consulter ces permissions.");
                summary = voiceChannelPermissions(roles, permissionResponse, stage, Date.now());
            } else summary = textChannelPermissions(roles, guild, id, checked.overwrites, Date.now());
            if (!summary) return notice("Impossible de confirmer les permissions de ce membre dans ce salon.");
            const { bits, note, confirmed } = summary;
            const available = actions.filter(bit => (bits & (1n << BigInt(bit))) !== 0n);
            const denied = actions.filter(bit => !available.includes(bit));
            const sections = (button: (label: string, next: () => void) => PageButton): Section[] => [
                { type: "text", title: roles.name, text: note },
                ...(available.length ? [{ type: "text" as const, title: confirmed ? "Autorisées" : "Autorisées selon les rôles et le salon",
                    text: available.map(permissionLabel).join("\n") }] : []),
                ...(denied.length ? [{ type: "text" as const, title: "Refusées", text: denied.map(permissionLabel).join("\n") }] : []),
                ...(stage && confirmed && (bits & stageModerator) === stageModerator ? [{ type: "text" as const,
                    title: "Modération de scène", text: "Gérer les salons, couper le micro des membres et déplacer les membres sont autorisés." }] : []),
                { type: "buttons", buttons: [button("Retour au membre", () => showMember(current, roles))] }
            ];
            render(current, "Permissions dans ce salon", sections);
        } catch { notice("Impossible de lire les permissions du membre dans ce salon."); }
        finally { current.loading = false; }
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
                const channel = decodeChannel(text, selection.id, selection.foregroundGuild);
                if (channel) showOverwrites(current, channel.overwrites);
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
