/*
 * Midnightcord port of CustomUserColors by mochienya.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Scope = { account: string; channel: string; guild: string | null; };
type Menu = Place & { target: string; id: string; userId?: string; };
type MessageContext = Place & {
    messageId: string;
    message?: { id?: unknown; channel_id?: unknown; guild_id?: unknown; author?: { id?: unknown; };
        type?: unknown; flags?: unknown; deleted?: unknown; deleted_at?: unknown; redacted?: unknown; ephemeral?: unknown; };
};
type Selection = Scope & { user: string; };
type Section =
    | { type: "text"; text: string; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "buttons"; buttons: { label: string; danger?: boolean; onPress(): void; }[]; };
type Page = { revoke(): void; };
type Accessory = (() => void) & { update?(): void; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    settings: { define(schema: { customUserColorsEnabled: Switch; customUserColorsInServers: Switch; }): {
        readonly customUserColorsEnabled: boolean; readonly customUserColorsInServers: boolean;
    }; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    ui: {
        currentPlace?(): Place;
        addMenuAction?(options: { target: "user"; label: string; visible(context: Menu): boolean; onPress(context: Menu): void; }): () => void;
        addMessageAccessory?(options: { placement: "content"; shouldHydrate(context: MessageContext): boolean;
            render(context: MessageContext): { tint: number; } | undefined; }): Accessory;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        wasNativeMessageDeleted?(account: string, messageId: string): boolean;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Couleurs locales des auteurs";
const colorLabel = "Personnaliser la couleur de cet auteur";
const storagePrefix = "midnightcord.custom-user-colors.v1:";
const maxColors = 128;

function normalizeColor(value: string) {
    return /^#?[a-f0-9]{6}(?![\s\S])/i.test(value) ? value.replace(/^#/, "").toUpperCase() : undefined;
}

function readPalette(value: unknown): Map<string, string> | undefined {
    if (value === undefined) return new Map();
    if (!Array.isArray(value) || value.length > maxColors) return;
    const palette = new Map<string, string>();
    for (const row of value) {
        if (!Array.isArray(row) || row.length !== 2) return;
        const [user, color] = row as unknown[];
        if (!isSnowflake(user) || typeof color !== "string" || normalizeColor(color) !== color || palette.has(user)) return;
        palette.set(user, color);
    }
    return palette;
}

function sameScope(left: Scope, right: Scope | undefined) {
    return left.account === right?.account && left.channel === right.channel && left.guild === right.guild;
}

export function registerCustomUserColors(host: Host, defaults: { enabled?: boolean; colorInServers?: boolean; } = {}) {
    const { ui, storage } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function" || typeof ui.addMessageAccessory !== "function"
        || typeof ui.openRevocablePage !== "function" || ui.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof storage?.get !== "function" || typeof storage.set !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const here = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    let active = true;
    let trackedAccount: string | null | undefined;
    let saved: { account: string; palette?: Map<string, string>; } | undefined;
    let offered: Selection | undefined;
    let editor: { page?: Page; } | undefined;
    let accessory: Accessory | undefined;
    const settings = host.settings.define({
        customUserColorsEnabled: {
            type: "switch", title: "Activer les couleurs locales des auteurs", default: defaults.enabled === true, onChange: refresh
        },
        customUserColorsInServers: {
            type: "switch", title: "Appliquer les couleurs locales dans les serveurs", default: defaults.colorInServers !== false, onChange: refresh
        }
    });

    function foreground(): Scope | undefined {
        if (!active || settings.customUserColorsEnabled !== true) return;
        try {
            const { currentUserId: account, channelId: channel, guildId: guild } = here();
            if (isSnowflake(account) && (trackedAccount === undefined || trackedAccount === account) && isSnowflake(channel)
                && (guild == null || isSnowflake(guild))) return { account, channel, guild: guild ?? null };
        } catch { }
    }

    function load(account: string) {
        try { return readPalette(storage!.get(storagePrefix + account)); } catch { }
    }

    function palette(account: string) {
        if (saved?.account !== account) saved = { account, palette: load(account) };
        return saved.palette;
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function revoke() {
        const previous = editor;
        editor = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function refresh() {
        revoke();
        offered = undefined;
        saved = undefined;
        if (!active || settings.customUserColorsEnabled !== true) {
            accessory?.();
            accessory = undefined;
        } else if (accessory) accessory.update?.();
        else accessory = ui.addMessageAccessory?.({ placement: "content", shouldHydrate: hasColors, render });
    }

    function contextScope(context: MessageContext) {
        const scope = foreground();
        if (scope && (scope.guild === null || settings.customUserColorsInServers === true)
            && context.channelId === scope.channel && context.currentUserId === scope.account
            && (context.guildId == null || context.guildId === scope.guild)) return scope;
    }

    function hasColors(context: MessageContext) {
        const scope = contextScope(context);
        return scope !== undefined && (palette(scope.account)?.size ?? 0) > 0;
    }

    function render(context: MessageContext) {
        const scope = contextScope(context);
        const message = context.message;
        if (!scope || !isSnowflake(context.messageId) || !message || message.id !== context.messageId
            || message.channel_id !== scope.channel || (message.guild_id != null && message.guild_id !== scope.guild)
            || (message.type !== 0 && message.type !== 19) || !isSnowflake(message.author?.id)
            || message.deleted || message.deleted_at || message.redacted || message.ephemeral
            || (message.flags != null && (typeof message.flags !== "number" || !Number.isInteger(message.flags)
                || message.flags < 0 || message.flags > 0xffffffff || (message.flags & nonVisibleLogMessageFlags) !== 0))
            || ui.wasNativeMessageDeleted?.(scope.account, context.messageId)) return;
        const color = palette(scope.account)?.get(message.author.id);
        if (color) return { tint: 0xff000000 + Number.parseInt(color, 16) };
    }

    function selected(context: Menu): Selection | undefined {
        const scope = foreground();
        if (scope && context.target === "user" && isSnowflake(context.id) && context.currentUserId === scope.account
            && (context.userId == null || context.userId === context.id)
            && (context.guildId == null || context.guildId === scope.guild)
            && (context.channelId == null || context.channelId === scope.channel)) return { ...scope, user: context.id };
    }

    function edit(selection: Selection) {
        revoke();
        const original = load(selection.account);
        if (!original) return notice("Impossible de lire les couleurs locales.");
        const previous = original.get(selection.user);
        const ticket: { page?: Page; } = editor = {};
        const current = () => editor === ticket && sameScope(selection, foreground());

        function save(next: string | undefined) {
            if (!current()) return;
            const latest = load(selection.account);
            if (!latest || latest.get(selection.user) !== previous) {
                refresh();
                return notice("La couleur a changé. Rouvre le menu de cet auteur.");
            }
            if (next === previous) return revoke();
            if (next && !latest.has(selection.user) && latest.size === maxColors)
                return notice("La limite de 128 couleurs locales est atteinte.");
            if (next) latest.set(selection.user, next);
            else latest.delete(selection.user);
            try {
                if (!current()) return;
                storage!.set(storagePrefix + selection.account, [...latest]);
                if (!current()) return;
                const persisted = load(selection.account);
                if (!persisted || persisted.get(selection.user) !== next) throw new Error("Color was not saved");
                saved = { account: selection.account, palette: persisted };
                revoke();
                accessory?.update?.();
                notice(next ? "Couleur locale enregistrée." : "Couleur locale supprimée.");
            } catch { if (current()) notice("Impossible d’enregistrer la couleur locale."); }
        }

        const sections: Section[] = [
            { type: "text", text: previous ? "Couleur actuelle · #" + previous : "Saisis une couleur hexadécimale à six chiffres, par exemple #7D8CF8." },
            { type: "input", label: "Couleur hexadécimale", initial: previous ? "#" + previous : "", maxLength: 7,
                onSubmit(value) {
                    if (!current()) return;
                    const color = typeof value === "string" && normalizeColor(value);
                    if (color) save(color);
                    else notice("Saisis six chiffres hexadécimaux, par exemple #7D8CF8.");
                } }
        ];
        if (previous) sections.push({
            type: "buttons", buttons: [{ label: "Retirer la couleur locale", danger: true, onPress() { save(undefined); } }]
        });
        try {
            const page = open({ title: colorLabel, sections, onClose() { if (editor === ticket) editor = undefined; } });
            if (current()) ticket.page = page;
            else page.revoke();
        } catch {
            if (editor === ticket) { revoke(); notice("Impossible d’ouvrir les couleurs locales."); }
        }
    }

    const removeAction = ui.addMenuAction({
        target: "user", label: colorLabel,
        visible(context) { offered = selected(context); return offered !== undefined; },
        onPress(context) {
            const selection = offered;
            offered = undefined;
            const current = selected(context);
            if (selection && current?.user === selection.user && sameScope(selection, current)) edit(selection);
        }
    });
    host.onAccountSwitch(account => { trackedAccount = account; refresh(); });
    host.onUnload(() => { active = false; refresh(); removeAction(); });

    return { title: "CustomUserColors", description: "Personnalise la couleur des messages d’un auteur choisi dans son menu utilisateur.", refresh };
}
