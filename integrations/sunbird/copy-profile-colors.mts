/*
 * Midnightcord port of CopyProfileColors.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

interface MenuContext {
    target: "user" | "channel" | "guild";
    id: string;
    userId?: string;
    currentUserId: string | null;
}

interface ProfileResponse {
    readonly ok: boolean;
    readonly status: number;
    json(): unknown;
}

interface Host {
    settings: { define(schema: {
        copyProfileColorsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly copyProfileColorsEnabled: boolean; }; };
    discord?: {
        foregroundUser?(): string | null;
        getForForeground?(accountId: string, path: string): Promise<ProfileResponse>;
        canReadForForeground?(path: string): boolean;
        get?(path: string): Promise<ProfileResponse>;
    };
    ui: {
        addMenuAction?(options: {
            target: "user";
            label: string;
            visible(context: MenuContext): boolean;
            onPress(context: MenuContext): void;
        }): (() => void) | void;
        currentPlace?(): { currentUserId: string | null; };
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

function menuUser(context: MenuContext) {
    if (context.target === "user" && isSnowflake(context.id)
        && (context.userId === undefined || context.userId === context.id)) return context.id;
}

function ownField(value: unknown, key: string): unknown {
    if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)) {
        return Reflect.get(value, key);
    }
}

function color(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffff;
}

function profileColors(value: unknown, userId: string) {
    if (ownField(ownField(value, "user"), "id") !== userId) return;
    const pair = ownField(ownField(value, "user_profile"), "theme_colors");
    if (!Array.isArray(pair) || pair.length !== 2 || !Object.hasOwn(pair, 0) || !Object.hasOwn(pair, 1)
        || !color(pair[0]) || !color(pair[1])) return;
    const primary = pair[0].toString(16).padStart(6, "0");
    const secondary = pair[1].toString(16).padStart(6, "0");
    return `Primary-color #${primary}, Secondary-Color #${secondary}`;
}

export function registerCopyProfileColors(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { discord, ui } = host;
    const nativeForeground = typeof discord?.foregroundUser === "function" ? discord.foregroundUser.bind(discord) : undefined;
    const getForForeground = typeof discord?.getForForeground === "function" ? discord.getForForeground.bind(discord) : undefined;
    const legacyGet = !getForForeground && !nativeForeground && typeof discord?.get === "function" ? discord.get.bind(discord) : undefined;
    const readProfile = getForForeground ?? (legacyGet && ((_accountId: string, path: string) => legacyGet(path)));
    if (!readProfile || typeof ui.addMenuAction !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.copy !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const read = readProfile;
    const copy = ui.copy.bind(ui);
    const title = "Couleurs des profils";
    let active = true;
    let pending: object | undefined;
    const revoke = () => { pending = undefined; };
    const settings = host.settings.define({
        copyProfileColorsEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: revoke }
    });

    function foreground() {
        try {
            const id = ui.currentPlace?.().currentUserId;
            if (isSnowflake(id) && (!nativeForeground || nativeForeground() === id)) return id;
        } catch { }
    }

    function notice(text: string) {
        try { ui.toast?.(text); } catch { }
    }

    async function copyColors(context: MenuContext) {
        if (!active || settings.copyProfileColorsEnabled !== true || pending) return;
        const accountId = foreground();
        const userId = menuUser(context);
        if (!userId || !accountId || context.currentUserId !== accountId) return;
        const path = `/users/${userId}/profile`;
        const ticket = pending = {};
        const current = () => active && pending === ticket && settings.copyProfileColorsEnabled === true && foreground() === accountId;
        try {
            if (getForForeground && discord?.canReadForForeground?.(path) === false) {
                if (current()) notice("Impossible de lire les couleurs du profil.");
                return;
            }
            if (!current()) return;
            const response = await read(accountId, path);
            if (!current()) return;
            if (response.ok !== true || response.status !== 200) return notice("Impossible de lire les couleurs du profil.");
            const text = profileColors(response.json(), userId);
            if (!current()) return;
            if (!text) return notice("Ce profil ne fournit pas deux couleurs de thème.");
            copy(text);
            notice("Couleurs du profil copiées.");
        } catch {
            if (current()) notice("Impossible de copier les couleurs du profil.");
        } finally {
            if (pending === ticket) revoke();
        }
    }

    const remove = ui.addMenuAction({
        target: "user",
        label: "Copier les couleurs du profil",
        visible: context => active && settings.copyProfileColorsEnabled === true
            && menuUser(context) !== undefined && isSnowflake(context.currentUserId) && foreground() === context.currentUserId,
        onPress(context) { void copyColors(context); }
    });
    host.onAccountSwitch(revoke);
    host.onUnload(() => { active = false; revoke(); remove?.(); });
    return { title, description: "Copie les deux couleurs du profil Discord global depuis le menu utilisateur." };
}
