/*
 * Midnightcord port of TidalEmbeds by vmohammad.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & { messageId: string; message?: {
    id?: string; channel_id?: string; guild_id?: string | null; type?: number; flags?: number | null;
    content?: string; deleted?: boolean; deleted_at?: unknown; hidden?: boolean; redacted?: boolean;
    ephemeral?: boolean; embeds?: { url?: string; title?: string; }[];
}; };
type Scope = { owner: string; guild: string | null; channel: string; id: string; };
type Change = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Media = { kind: "albums" | "tracks"; id: string; title?: string; };
type Selection = { scope: Scope; media: Media[]; };
type Page = { selection: Selection; handle?: { revoke(): void; }; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Accessory = { (): void; update?(message?: string): void; };

interface Host {
    settings: { define(schema: {
        tidalEmbedsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly tidalEmbedsEnabled: boolean; }; };
    discord?: { foregroundUser?(): string | null; };
    ui?: {
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(context: Context): boolean; onPress(context: Context): void; }): () => void;
        addMessageAccessory?(options: { placement: "content"; render(context: Context): { text: string; } | null; }): Accessory;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): { revoke(): void; };
        openUrl?(address: string): void;
        openOfficialPlayer?(account: string, provider: "tidal-track" | "tidal-album", id: string, startSeconds: 0): Promise<boolean>;
        toast?(text: string): void;
    };
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (event: Change) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const hidden = nonVisibleLogMessageFlags | (1 << 2) | (1 << 3) | (1 << 9) | (1 << 13) | (1 << 17);
const menu = "Ouvrir le lecteur TIDAL";
const tidal = /^https:\/\/(?:(?:www|listen)\.)?tidal\.com\/(?:browse\/)?(?:track\/([1-9]\d{0,15})|album\/([1-9]\d{0,15})(?:\/track\/([1-9]\d{0,15}))?)\/?(?:[?#][a-z0-9._~%=&+,-]*)?$/i;

function mediaFor(value: unknown): Media | undefined {
    if (typeof value !== "string" || value.length > 512 || /[\s\p{C}]/u.test(value)) return;
    const match = tidal.exec(value);
    if (!match) return;
    const track = match[1] || match[3];
    return track ? { kind: "tracks", id: track } : { kind: "albums", id: match[2] };
}

function visibleMedia(message: NonNullable<Context["message"]>): Media[] {
    const { content, flags } = message;
    if (message.deleted || message.deleted_at != null || message.redacted || message.hidden || message.ephemeral
        || (message.type !== undefined && message.type !== 0 && message.type !== 19)
        || (flags != null && (!Number.isInteger(flags) || flags < 0 || flags > 0xffffffff || (flags & hidden)))
        || typeof content !== "string" || content.length > 4000
        || /[\p{Cf}\p{Surrogate}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|`|\|\|/u.test(content)) return [];
    const items: Media[] = [];
    for (const word of content.split(/\s+/u)) {
        const item = mediaFor(word.replace(/[.,!;]+$/u, ""));
        if (!item || items.some(other => other.kind === item.kind && other.id === item.id)) continue;
        // A cached title can label an already visible URL but cannot supply a
        // new destination. Never follow an embed's thumbnail or player URL.
        if (Array.isArray(message.embeds)) {
            const title = message.embeds.slice(0, 10).find(embed => {
                const match = mediaFor(embed?.url);
                return match?.kind === item.kind && match.id === item.id;
            })?.title;
            if (typeof title === "string" && title.length <= 120 && !/[\p{C}\u2028\u2029]|https?:|\|\|/iu.test(title))
                item.title = title.trim() || undefined;
        }
        items.push(item);
        if (items.length === 5) break;
    }
    return items;
}

function label(item: Media) {
    return (item.kind === "tracks" ? "Titre" : "Album") + " · " + (item.title || item.id);
}

export function registerTidalEmbeds(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, discord, gateway } = host;
    if (typeof ui?.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof ui.openRevocablePage !== "function" || ui.supportsRevocablePageOnClose !== true
        || (typeof ui.openOfficialPlayer !== "function" && typeof ui.openUrl !== "function") || typeof discord?.foregroundUser !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.on !== "function" || gateway?.messageUpdate == null
        || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;
    const foreground = discord.foregroundUser.bind(discord);
    const place = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const player = typeof ui.openOfficialPlayer === "function" ? ui.openOfficialPlayer.bind(ui) : undefined;
    const launch = !player && typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    let account: string | null | undefined;
    let active = true;
    let offered: Selection | undefined;
    let page: Page | undefined;
    let accessory: Accessory | undefined;
    const settings = host.settings.define({
        tidalEmbedsEnabled: { type: "switch", title: "Lecteur TIDAL depuis les messages", default: defaults.enabled === true, onChange: reset }
    });

    function close() {
        const previous = page;
        page = undefined;
        try { previous?.handle?.revoke(); } catch { }
    }
    function reset() { offered = undefined; close(); accessory?.update?.(); }
    function current(scope: Scope) {
        if (!active || settings.tidalEmbedsEnabled !== true || (account !== undefined && account !== scope.owner)) return false;
        try {
            const here = place();
            return here.currentUserId === scope.owner && foreground() === scope.owner
                && here.channelId === scope.channel && (here.guildId ?? null) === scope.guild;
        } catch { return false; }
    }

    function select(context: Context): Selection | undefined {
        const { currentUserId: owner, channelId: channel, guildId: guild = null, messageId: id, message } = context;
        if (!isSnowflake(owner) || !isSnowflake(channel) || !isSnowflake(id) || (guild !== null && !isSnowflake(guild))
            || message?.id !== id || message.channel_id !== channel || (message.guild_id != null && message.guild_id !== guild)) return;
        const scope = { owner, channel, guild, id };
        if (!current(scope)) return;
        const media = visibleMedia(message);
        if (media.length) return { scope, media };
    }

    function changed(event: Change) {
        const matches = (scope?: Scope) => scope && event?.channel_id === scope.channel
            && (event.guild_id == null || event.guild_id === scope.guild)
            && (event.id === scope.id || (Array.isArray(event.ids) && (event.ids.length > 100 || event.ids.includes(scope.id))));
        if (matches(offered?.scope)) offered = undefined;
        if (matches(page?.selection.scope)) close();
    }

    function show(selection: Selection) {
        close();
        const view: Page = page = { selection };
        const sections: Section[] = [
            { type: "text", text: player
                ? "Le lecteur officiel TIDAL s’ouvre dans une fenêtre privée de Sunbird après ton choix."
                : "Le lecteur s’ouvre dans le navigateur. Seul l’identifiant du titre ou de l’album choisi est transmis à TIDAL." }
        ];
        for (const item of selection.media) {
            sections.push({ type: "text", text: label(item) });
            sections.push({ type: "buttons", buttons: [{
                label: item.kind === "tracks" ? "Écouter le titre" : "Ouvrir l’album",
                async onPress() {
                    if (page !== view || !view.handle) return;
                    close();
                    if (!current(selection.scope)) return;
                    if (player) {
                        try {
                            const kind = item.kind === "tracks" ? "tidal-track" : "tidal-album";
                            if (await player(selection.scope.owner, kind, item.id, 0)) return;
                        } catch { }
                        if (current(selection.scope)) ui?.toast?.("Le lecteur TIDAL de Sunbird est occupé ou indisponible.");
                        return;
                    }
                    try { launch?.(`https://embed.tidal.com/${item.kind}/${item.id}?disableAnalytics=true`); }
                    catch { ui?.toast?.("Impossible d’ouvrir le lecteur TIDAL."); }
                }
            }] });
        }
        try {
            const handle = open({ title: menu, sections, onClose() { if (page === view) page = undefined; } });
            if (page === view && current(selection.scope)) view.handle = handle;
            else handle.revoke();
        } catch { if (page === view) close(); }
    }

    const remove = ui.addMessageAction({
        label: menu,
        visible(context) {
            offered = select(context);
            return offered !== undefined;
        },
        onPress(context) {
            const before = offered;
            offered = undefined;
            const after = select(context);
            if (!before || !after || !current(before.scope) || before.scope.id !== after.scope.id
                || before.media.length !== after.media.length || before.media.some((item, index) => {
                    const next = after.media[index];
                    return item.id !== next.id || item.kind !== next.kind || item.title !== next.title;
                })) return;
            show(after);
        }
    });
    accessory = ui.addMessageAccessory?.({
        placement: "content",
        render(context) {
            const result = select(context);
            if (!result) return null;
            const suffix = result.media.length > 1 ? " · +" + (result.media.length - 1) : "";
            return { text: "♫ TIDAL · " + label(result.media[0]) + suffix };
        }
    });
    host.on(gateway.messageUpdate, changed);
    host.on(gateway.messageDelete, changed);
    host.on(gateway.messageDeleteBulk, changed);
    host.onAccountSwitch(id => { account = id; reset(); });
    host.onUnload(() => { active = false; offered = undefined; close(); accessory?.(); remove(); });
    return {
        title: "TidalEmbeds",
        description: player
            ? "Repère les liens TIDAL et ouvre le titre ou l’album sélectionné dans le lecteur de Sunbird."
            : "Repère les liens TIDAL et ouvre le lecteur officiel dans le navigateur après sélection."
    };
}
