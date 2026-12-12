/*
 * Midnightcord port of BetterRoleContext's role-color and role-icon actions.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Scope = { account: string; guild: string; channel: string | null; };
type Context = { target: string; id: string; guildId?: string; currentUserId?: string | null; };
type Role = { id: string; name: string; position: number; color?: string; icon?: string; };
type IconFormat = "png" | "webp" | "jpg";
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "image"; title: string; url: string; width: number; height: number; };
type Page = { revoke(): void; };
type ReadResponse = { ok: boolean; status: number; text(): string; };

interface Host {
    discord?: { getForForeground?(account: string, path: string): Promise<ReadResponse>; };
    settings: { define(schema: {
        betterRoleContextEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        betterRoleContextIconFormat?: {
            type: "select"; title: string; default: IconFormat;
            options: readonly { label: string; value: IconFormat; }[]; onChange(): void;
        };
    }): { readonly betterRoleContextEnabled: boolean; readonly betterRoleContextIconFormat?: IconFormat; }; };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        supportsRevocablePageOnClose?: boolean;
        supportsPageImages?: boolean;
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
        addMenuAction?(options: {
            target: "guild"; label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        copy?(text: string): void;
        toast?(text: string): void;
    };
}

const title = "Couleurs et icônes de rôles";
const unavailable = "Impossible de lire les rôles de ce serveur.";
const maxResponse = 1_048_576;
const maxRoles = 512;
const pageSize = 8;
const iconHash = /^[a-f0-9]{32}(?![\s\S])/u;
const formats: readonly IconFormat[] = ["png", "webp", "jpg"];

function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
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
        const color = readColor(role.colors === undefined ? role.color : object(role.colors)?.primary_color);
        const icon = showIcons && typeof role.icon === "string" && iconHash.test(role.icon) ? role.icon : undefined;
        if (color || icon) result.push({ id: role.id, name, position, color, icon });
    }
    return result.sort((first, second) => second.position - first.position || first.id.length - second.id.length || first.id.localeCompare(second.id));
}

function sameScope(first: Scope | undefined, second: Scope | undefined) {
    return first !== undefined && first.account === second?.account && first.guild === second.guild && first.channel === second.channel;
}

export function registerBetterRoleContext(host: Host, defaults: { enabled?: boolean; roleIconFileFormat?: IconFormat; } = {}) {
    const { discord, ui } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function" || typeof discord?.getForForeground !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const get = discord.getForForeground.bind(discord);
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const showIcons = ui.supportsPageImages === true;
    let active = true;
    let observedAccount: string | null | undefined;
    let offered: Scope | undefined;
    let selected: Scope | undefined;
    let reading: Scope | undefined;
    let view: object | undefined;
    let page: Page | undefined;
    const settings = host.settings.define({
        betterRoleContextEnabled: {
            type: "switch", title: "Couleurs et icônes de rôles dans le menu du serveur", default: defaults.enabled === true, onChange: invalidate
        },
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
                && (observedAccount === undefined || observedAccount === account)) return { account, guild, channel: channel ?? null };
        } catch { }
    }

    function scopeFromMenu(context: Context) {
        const scope = foreground();
        if (scope && context.target === "guild" && context.id === scope.guild
            && (context.guildId === undefined || context.guildId === scope.guild)
            && (context.currentUserId == null || context.currentUserId === scope.account)) return scope;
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

    function present(scope: Scope, build: (valid: () => boolean) => Section[]) {
        if (!current(scope)) return;
        closePage();
        const ticket = view = {};
        const valid = () => view === ticket && current(scope);
        try {
            const next = open({
                title, sections: build(valid),
                onClose() { if (view === ticket && selected === scope) invalidate(); }
            });
            if (valid()) page = next;
            else next.revoke();
        } catch {
            if (valid()) { invalidate(); notice(unavailable); }
        }
    }

    function list(scope: Scope, roles: Role[], index = 0) {
        present(scope, valid => {
            const roleButtons = roles.slice(index, index + pageSize).map(role => ({
                label: role.name,
                onPress() { if (valid()) detail(scope, roles, index, role); }
            }));
            const navigation: Button[] = [];
            if (index > 0) navigation.push({ label: "Rôles précédents", onPress() { if (valid()) list(scope, roles, index - pageSize); } });
            if (index + pageSize < roles.length) {
                navigation.push({ label: "Rôles suivants", onPress() { if (valid()) list(scope, roles, index + pageSize); } });
            }
            return navigation.length ? [{ type: "buttons", buttons: roleButtons }, { type: "buttons", buttons: navigation }]
                : [{ type: "buttons", buttons: roleButtons }];
        });
    }

    function detail(scope: Scope, roles: Role[], index: number, role: Role, previewIcon = false) {
        present(scope, valid => {
            const sections: Section[] = [{ type: "text", text: role.name }];
            const buttons: Button[] = [];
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
            buttons.push({ label: "Retour aux rôles", onPress() { if (valid()) list(scope, roles, index); } });
            sections.push({ type: "buttons", buttons });
            return sections;
        });
    }

    async function readRoles(scope: Scope) {
        reading = scope;
        try {
            const response = await get(scope.account, "/guilds/" + scope.guild + "/roles");
            if (!current(scope)) return;
            if (!response.ok || response.status !== 200) {
                notice(response.status === 429 ? "Discord limite la lecture des rôles. Réessaie dans un moment." : unavailable);
                invalidate();
                return;
            }
            const roles = rolesFrom(response.text(), scope.guild, showIcons);
            if (!roles?.length) {
                notice(roles ? "Aucune couleur ou icône de rôle disponible pour ce serveur." : unavailable);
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

    const removeAction = ui.addMenuAction({
        target: "guild", label: title,
        visible(context) {
            offered = scopeFromMenu(context);
            return offered !== undefined;
        },
        onPress(context) {
            const scope = offered;
            if (!scope || !sameScope(scope, scopeFromMenu(context)) || reading) return;
            invalidate();
            selected = scope;
            void readRoles(scope);
        }
    });
    host.onAccountSwitch(account => { observedAccount = account; invalidate(); });
    host.onUnload(() => {
        active = false;
        invalidate();
        try { removeAction(); } catch { }
    });
    return { title: "BetterRoleContext", description: "Copie la couleur d’un rôle ou ouvre son icône depuis le menu du serveur actif." };
}