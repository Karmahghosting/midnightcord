/*
 * Midnightcord port of the SongLink entry point.
 * Copyright (c) 2025 nin0
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & {
    messageId: string;
    message?: { id: string; channel_id: string; guild_id?: string | null; type?: number; flags?: number; content?: string; };
};
type MessageChange = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Scope = { account: string; channel: string; guild: string | null; id: string; };
type Track = { provider: string; path: string; };
type Section = { type: "text"; text: string; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Page = { revoke(): void; };
type Session = Scope & { handle?: Page; };

interface Host {
    settings: { define(schema: { songLinkEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly songLinkEnabled: boolean; }; };
    ui?: {
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(context: Context): boolean; onPress(context: Context): void; }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        supportsRevocablePageOnClose?: true;
        openUrl?(address: string): void;
        toast?(text: string): void;
    };
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (change: MessageChange) => void): void;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxMessage = 4_000;
const maxTracks = 3;
const hiddenFlags = nonVisibleLogMessageFlags | (1 << 2) | (1 << 13);
const unsafeCharacters = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Bidi_Control}\p{Surrogate}]/u;
const publicAddress = /^https:\/\/([a-z0-9.]+)(\/[^?#]{1,256})(?:\?([^#]*))?(?:#[^\s]*)?$/i;
const spotifyPath = /^\/(?:intl-[a-z]{2}\/)?track\/([a-zA-Z0-9]{22})\/?$/;
const applePath = /^\/[a-z]{2}\/(album|song)\/(?:[a-zA-Z0-9%._-]{1,160}\/)?([1-9]\d{4,19})\/?$/;
const musicVideoId = /^[a-zA-Z0-9_-]{11}$/;
const decimalId = /^[1-9]\d{4,19}$/;
const songLinkOrigin = "https://song.link/";

function queryId(query: string | undefined, target: string, valid: RegExp) {
    if (!query) return;
    const values = query.split("&");
    if (values.length > 16) return;
    let id: string | undefined;
    for (const value of values) {
        const separator = value.indexOf("=");
        const key = separator < 0 ? value : value.slice(0, separator);
        if (!/^[a-zA-Z0-9_.-]{1,50}$/.test(key)) return;
        if (key !== target) continue;
        const candidate = separator < 0 ? "" : value.slice(separator + 1);
        if (id || !valid.test(candidate)) return;
        id = candidate;
    }
    return id;
}

function trackFor(address: string): Track | undefined {
    if (address.length > 512 || /[\u0000-\u0020\\|<>()\[\]\u007f]/u.test(address)) return;
    const link = publicAddress.exec(address);
    if (!link) return;
    const hostname = link[1].toLowerCase();
    const [, , path, query] = link;

    switch (hostname) {
        case "open.spotify.com":
        case "play.spotify.com": {
            const id = spotifyPath.exec(path)?.[1];
            if (id) return { provider: "Spotify", path: "s/" + id };
            return;
        }
        case "music.youtube.com": {
            const id = path === "/watch" ? queryId(query, "v", musicVideoId) : undefined;
            if (id) return { provider: "YouTube Music", path: "y/" + id };
            return;
        }
        case "music.apple.com":
        case "itunes.apple.com": {
            const entity = applePath.exec(path);
            if (!entity) return;
            const id = entity[1] === "song" ? entity[2] : queryId(query, "i", decimalId);
            if (id) return { provider: "Apple Music", path: "i/" + id };
            return;
        }
        case "tidal.com":
        case "www.tidal.com":
        case "listen.tidal.com": {
            const id = /^\/(?:browse\/)?track\/([1-9]\d{0,15})\/?$/.exec(path)?.[1];
            if (id) return { provider: "Tidal", path: "t/" + id };
            return;
        }
        case "deezer.com":
        case "www.deezer.com": {
            const id = /^\/(?:[a-z]{2}\/)?track\/([1-9]\d{0,15})\/?$/.exec(path)?.[1];
            if (id) return { provider: "Deezer", path: "d/" + id };
        }
    }
}

function visibleTracks(text: unknown) {
    if (typeof text !== "string" || text.length > maxMessage || unsafeCharacters.test(text)
        || /`|\|\|/u.test(text.normalize("NFKC").replace(/\p{Cf}/gu, ""))) return [];
    const tracks = new Map<string, Track>();
    for (const token of text.split(/\s+/u)) {
        let address = token.replace(/[.,!;]+$/u, "");
        if ((address.startsWith("<") && address.endsWith(">")) || (address.startsWith("(") && address.endsWith(")"))) {
            address = address.slice(1, -1);
        }
        const track = trackFor(address);
        if (track) tracks.set(track.path, track);
        if (tracks.size === maxTracks) break;
    }
    return [...tracks.values()];
}

export function registerSongLink(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, gateway } = host;
    if (typeof ui?.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof ui.openRevocablePage !== "function" || ui.supportsRevocablePageOnClose !== true
        || typeof ui.openUrl !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.on !== "function" || gateway?.messageUpdate == null || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;

    const currentPlace = ui.currentPlace.bind(ui);
    const openPage = ui.openRevocablePage.bind(ui);
    const openUrl = ui.openUrl.bind(ui);
    const toast = ui.toast?.bind(ui);
    let account: string | null | undefined;
    let active = true;
    let session: Session | undefined;
    const settings = host.settings.define({
        songLinkEnabled: { type: "switch", title: "Autres plateformes d’écoute", default: defaults.enabled === true, onChange: invalidate }
    });

    function invalidate() {
        const previous = session;
        session = undefined;
        try { previous?.handle?.revoke(); } catch { }
    }

    function changed(change: MessageChange) {
        if (!session || change?.channel_id !== session.channel
            || (change.guild_id != null && change.guild_id !== session.guild)) return;
        if (change.id === session.id || (Array.isArray(change.ids) && (change.ids.length > 100 || change.ids.includes(session.id)))) invalidate();
    }

    function live(scope: Scope) {
        if (!active || settings.songLinkEnabled !== true || (account !== undefined && scope.account !== account)) return false;
        try {
            const place = currentPlace();
            return place.currentUserId === scope.account && place.channelId === scope.channel && (place.guildId ?? null) === scope.guild;
        } catch { return false; }
    }

    function selection(context: Context) {
        const { channelId, guildId, currentUserId, messageId, message } = context;
        if (!isSnowflake(channelId) || !isSnowflake(currentUserId) || !isSnowflake(messageId)
            || message?.id !== messageId || message.channel_id !== channelId || (message.type !== 0 && message.type !== 19)
            || (message.flags !== undefined && (!Number.isInteger(message.flags) || message.flags < 0
                || message.flags > 0xffffffff || (message.flags & hiddenFlags)))) return;

        let guild: string | null;
        try { guild = currentPlace().guildId ?? null; } catch { return; }
        if ((guild !== null && !isSnowflake(guild)) || (guildId != null && guildId !== guild)
            || (message.guild_id != null && message.guild_id !== guild)) return;
        const scope = { account: currentUserId, channel: channelId, guild, id: messageId };
        if (!live(scope)) return;
        const tracks = visibleTracks(message.content);
        if (tracks.length) return { scope, tracks };
    }

    function choose(context: Context) {
        const selected = selection(context);
        if (!selected) return;

        invalidate();
        const entry: Session = session = { ...selected.scope };
        const providers = new Map<string, number>();
        const buttons = selected.tracks.map(track => {
            const number = (providers.get(track.provider) ?? 0) + 1;
            providers.set(track.provider, number);
            return {
                label: "Ouvrir Songlink · " + track.provider + (number > 1 ? " " + number : ""),
                onPress() {
                    if (session !== entry) return;
                    if (!live(entry)) return invalidate();
                    invalidate();
                    if (!live(entry)) return;
                    try { openUrl(songLinkOrigin + track.path); }
                    catch { try { toast?.("Impossible d’ouvrir Songlink."); } catch { } }
                }
            };
        });
        try {
            const handle = openPage({
                title: "Autres plateformes d’écoute",
                sections: [
                    { type: "text", text: "Le bouton ouvre Songlink dans le navigateur et transmet seulement l’identifiant du morceau choisi." },
                    { type: "buttons", buttons }
                ],
                onClose() { if (session === entry) session = undefined; }
            });
            if (session === entry) entry.handle = handle;
            else handle.revoke();
        } catch {
            if (session === entry) invalidate();
        }
    }

    const remove = ui.addMessageAction({
        label: "Trouver d’autres plateformes d’écoute",
        visible: context => selection(context) !== undefined,
        onPress: choose
    });
    host.on(gateway.messageUpdate, changed);
    host.on(gateway.messageDelete, changed);
    host.on(gateway.messageDeleteBulk, changed);
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => {
        active = false;
        invalidate();
        remove();
    });
    return { title: "SongLink", description: "Ouvre sur demande la page multiplateforme Songlink d’un lien musical reconnu." };
}
