/*
 * Midnightcord port of youtubePlayer.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & { messageId: string; message?: {
    id?: string; channel_id?: string; guild_id?: string | null; type?: number; flags?: number | null;
    content?: string; deleted?: boolean; deleted_at?: unknown; hidden?: boolean; redacted?: boolean; ephemeral?: boolean;
}; };
type Video = { id: string; seconds: number; };
type Source = { channel: string; guild: string | null; message: string; };
type View = { owner: string; source?: Source; videos: Video[]; };
type Page = { view: View; handle?: { revoke(): void; }; };
type Change = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; maxLength: number; onSubmit(text: string): void; };

interface Host {
    settings: { define(schema: {
        youtubePlayerEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly youtubePlayerEnabled: boolean; }; };
    discord?: { foregroundUser?(): string | null; };
    ui?: {
        currentPlace?(): Place;
        addServerListButton?(spec: Button): () => void;
        addMessageAction?(options: { label: string; visible(ctx: Context): boolean; onPress(ctx: Context): void; }): () => void;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): { revoke(): void; };
        openUrl?(address: string): void;
        openOfficialPlayer?(account: string, provider: "youtube", id: string, startSeconds: number): Promise<boolean>;
        toast?(text: string): void;
    };
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (event: Change) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const videoId = /^[a-zA-Z0-9_-]{11}$/;
const address = /^https:\/\/((?:(?:www|m)\.)?youtube\.com|youtu\.be)\/([a-z0-9_/-]+)(?:\?([a-z0-9_.%~=&+-]+))?(?:#t=([0-9hms]+))?$/i;
const hidden = nonVisibleLogMessageFlags | (1 << 2) | (1 << 3) | (1 << 9) | (1 << 13) | (1 << 17);
const home = "https://www.youtube.com/";
const maxLength = 512;

function timestamp(text: string) {
    if (/^\d{1,6}s?$/.test(text)) return parseInt(text, 10);
    const match = /^(?:(\d{1,2})h)?(?:(\d{1,3})m)?(?:(\d{1,2})s)?$/.exec(text);
    if (!text || !match || Number(match[3]) > 59 || (match[1] && Number(match[2]) > 59)) return;
    return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

// A URL is input data only. Rebuild the destination from the chosen ID
// and offset, dropping playlist, referral and tracking fields.
function video(text: string, allowId = false): Video | undefined {
    if (typeof text !== "string" || text.length > maxLength || /[\s\p{C}]/u.test(text)) return;
    if (allowId && videoId.test(text)) return { id: text, seconds: 0 };
    const match = address.exec(text);
    if (!match) return;
    const [, domain, path, query, fragment] = match;
    const short = domain.toLowerCase() === "youtu.be";
    let id = short ? path : /^(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})$/.exec(path)?.[1];
    if (!short && !id && path !== "watch") return;
    let offset = fragment;
    for (const pair of query?.split("&") ?? []) {
        const [key, value, extra] = pair.split("=");
        if (!/^[a-zA-Z0-9_.-]{1,48}$/.test(key) || !value || extra !== undefined) return;
        if (key === "v") {
            if (id) return;
            id = value;
        } else if (key === "t" || key === "start") {
            if (offset !== undefined) return;
            offset = value;
        }
    }
    const seconds = offset === undefined ? 0 : timestamp(offset);
    if (id && videoId.test(id) && seconds !== undefined && seconds <= 604800) return { id, seconds };
}

function selection(ctx: Context): View | undefined {
    const { message: row, currentUserId: owner, channelId: channel, guildId: guild = null, messageId: message } = ctx;
    if (!isSnowflake(owner) || !isSnowflake(channel) || !isSnowflake(message) || (guild !== null && !isSnowflake(guild))
        || row?.id !== message || row.channel_id !== channel || (row.guild_id != null && row.guild_id !== guild)
        || row.deleted || row.deleted_at != null || row.redacted || row.hidden || row.ephemeral
        || (row.type !== undefined && row.type !== 0 && row.type !== 19)
        || (row.flags != null && (!Number.isInteger(row.flags) || row.flags < 0 || row.flags > 0xffffffff || (row.flags & hidden)))
        || typeof row.content !== "string" || row.content.length > 4000 || !/youtu/i.test(row.content)
        || /[\p{Cf}\p{Surrogate}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|`|\|\|/u.test(row.content)) return;
    const videos: Video[] = [];
    for (const word of row.content.split(/\s+/u)) {
        const item = video(word.replace(/[.,!;]+$/u, ""));
        if (!item || videos.some(value => value.id === item.id && value.seconds === item.seconds)) continue;
        videos.push(item);
        if (videos.length === 5) break;
    }
    if (videos.length) return { owner, source: { channel, guild, message }, videos };
}

function time(seconds: number) {
    const padded = (n: number) => String(n).padStart(2, "0");
    const hours = Math.floor(seconds / 3600);
    return (hours ? hours + ":" : "") + padded(Math.floor(seconds / 60) % 60) + ":" + padded(seconds % 60);
}

export function registerYoutubePlayer(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, discord, gateway } = host;
    if (typeof ui?.currentPlace !== "function" || typeof ui.addServerListButton !== "function"
        || typeof ui.openRevocablePage !== "function" || ui.supportsRevocablePageOnClose !== true
        || ui.supportsRevocablePageInput !== true || (typeof ui.openOfficialPlayer !== "function" && typeof ui.openUrl !== "function")
        || typeof discord?.foregroundUser !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const foreground = discord.foregroundUser.bind(discord);
    const place = ui.currentPlace.bind(ui);
    const addButton = ui.addServerListButton.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const player = typeof ui.openOfficialPlayer === "function" ? ui.openOfficialPlayer.bind(ui) : undefined;
    const launch = !player && typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    let account: string | null | undefined;
    let active = true;
    let offered: View | undefined;
    let page: Page | undefined;
    let removeButton: (() => void) | undefined;
    let removeMenu: (() => void) | undefined;
    const settings = host.settings.define({
        youtubePlayerEnabled: {
            type: "switch", title: "YouTube dans la barre des serveurs et le menu des messages",
            default: defaults.enabled === true, onChange: refresh
        }
    });

    function ownerOf(source?: Source) {
        if (!active || settings.youtubePlayerEnabled !== true) return;
        try {
            const here = place();
            const id = here.currentUserId;
            if (!isSnowflake(id) || foreground() !== id || (account !== undefined && account !== id)) return;
            if (source && (here.channelId !== source.channel || (here.guildId ?? null) !== source.guild)) return;
            return id;
        } catch { }
    }

    function close() {
        const previous = page;
        page = undefined;
        try { previous?.handle?.revoke(); } catch { }
    }

    function show(view: View) {
        close();
        const panel: Page = page = { view };
        function current() {
            if (page !== panel || !panel.handle) return false;
            if (ownerOf(view.source) === view.owner) return true;
            close();
            return false;
        }
        async function visit(item?: Video) {
            if (!current()) return;
            close();
            if (ownerOf(view.source) !== view.owner) return;
            if (player) {
                if (!item) return;
                try {
                    if (await player(view.owner, "youtube", item.id, item.seconds)) return;
                } catch { }
                if (ownerOf(view.source) === view.owner) ui?.toast?.("Le lecteur YouTube de Sunbird est occupé ou indisponible.");
                return;
            }
            const path = item ? "watch?v=" + item.id + (item.seconds ? "&t=" + item.seconds + "s" : "") : "";
            try { launch?.(home + path); } catch { ui?.toast?.("Impossible d’ouvrir YouTube dans le navigateur."); }
        }
        const sections: Section[] = [
            { type: "text", text: player
                ? "Le lecteur YouTube s’ouvre dans une fenêtre privée de Sunbird. Choisis la vidéo et sa position de départ."
                : "Lecture dans le navigateur. Les liens ne conservent que l’identifiant de la vidéo et la position de départ." }
        ];
        for (const item of view.videos) {
            const buttons: Button[] = [{ label: "Lire depuis le début", onPress: () => visit({ id: item.id, seconds: 0 }) }];
            if (item.seconds) buttons.unshift({ label: "Lire à " + time(item.seconds), onPress: () => visit(item) });
            sections.push({ type: "text", text: "Vidéo · " + item.id }, { type: "buttons", buttons });
        }
        if (!view.source) {
            sections.push({ type: "input", label: "Saisir un lien YouTube ou un identifiant vidéo", maxLength, onSubmit(text) {
                if (!current()) return;
                const item = video(text, true);
                if (!item) return ui?.toast?.("Lien YouTube ou identifiant de vidéo invalide.");
                show({ owner: view.owner, videos: [item] });
            } });
            if (launch) sections.push({ type: "buttons", buttons: [{ label: "Ouvrir l’accueil YouTube", onPress: () => visit() }] });
        }
        try {
            const handle = open({ title: "YouTube", sections, onClose() { if (page === panel) page = undefined; } });
            if (page === panel && ownerOf(view.source) === view.owner) panel.handle = handle;
            else handle.revoke();
        } catch { if (page === panel) close(); }
    }

    function refresh() {
        if (active && settings.youtubePlayerEnabled === true) {
            removeButton ??= addButton({ label: "YouTube", onPress() {
                const owner = ownerOf();
                if (owner) show({ owner, videos: [] });
            } });
        } else {
            offered = undefined;
            close();
            const remove = removeButton;
            removeButton = undefined;
            try { remove?.(); } catch { }
        }
    }

    function changed(event: Change) {
        const matches = (src?: Source) => src && event?.channel_id === src.channel
            && (event.guild_id == null || event.guild_id === src.guild)
            && (event.id === src.message || (Array.isArray(event.ids) && (event.ids.length > 100 || event.ids.includes(src.message))));
        if (matches(offered?.source)) offered = undefined;
        if (matches(page?.view.source)) close();
    }

    if (typeof ui.addMessageAction === "function" && typeof host.on === "function"
        && gateway?.messageUpdate != null && gateway.messageDelete != null && gateway.messageDeleteBulk != null) {
        removeMenu = ui.addMessageAction({
            label: "Lire sur YouTube",
            visible(ctx) {
                const candidate = active && settings.youtubePlayerEnabled === true ? selection(ctx) : undefined;
                offered = candidate && ownerOf(candidate.source) === candidate.owner ? candidate : undefined;
                return !!offered;
            },
            onPress(ctx) {
                const before = offered;
                offered = undefined;
                if (!before || ownerOf(before.source) !== before.owner) return;
                const after = selection(ctx);
                if (!after || after.owner !== before.owner || after.source?.message !== before.source?.message
                    || ownerOf(after.source) !== after.owner || before.videos.length !== after.videos.length
                    || before.videos.some((item, i) => item.id !== after.videos[i].id || item.seconds !== after.videos[i].seconds)) return;
                show(after);
            }
        });
        host.on(gateway.messageUpdate, changed);
        host.on(gateway.messageDelete, changed);
        host.on(gateway.messageDeleteBulk, changed);
    }
    host.onAccountSwitch(id => { account = id; offered = undefined; close(); });
    host.onUnload(() => { active = false; refresh(); removeMenu?.(); });
    return {
        title: "youtubePlayer",
        description: player
            ? "Ouvre le lecteur YouTube de Sunbird depuis la barre des serveurs ou le menu d’un message."
            : "Ouvre YouTube depuis la barre des serveurs ou lis une vidéo à la position du lien dans le navigateur.",
        refresh
    };
}
