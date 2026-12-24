/*
 * Midnightcord port of SpotifyShareCommands by katlyn.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; };
type Scope = { accountId: string; channelId: string; };
type Button = { label: string; onPress(): void; };
type Page = { revoke(): void; };
type View = { page?: Page; message?: string; };
type Input = { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Activity = {
    type?: number; name?: string; sync_id?: string; details?: string;
    details_url?: string; state_url?: string; assets?: { large_url?: string; small_url?: string; };
    metadata?: { type?: string; album_id?: string; artist_ids?: string[]; };
    timestamps?: { start?: number; end?: number; };
};
type Session = { session_id?: string; activities?: Activity[]; status?: string; };
type Presence = Session & { user?: { id?: string; }; sessions?: Session[]; };
type Song = { accountId: string; track: string; album?: string; artist?: string; end: number; title: string; };
type LinkKind = "track" | "album" | "artist";
type CommandContext = Place & { options?: { message?: unknown; }; };

interface Host {
    commands?: {
        list(): { name: string; }[];
        register(command: {
            name: string; description: string;
            options: { name: string; type: "text"; description: string; maxLength: number; }[];
            execute(args: string, context: CommandContext): string | void;
        }): () => void;
    };
    settings: { define(schema: {
        spotifyShareCommandsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        spotifyShareCommandsOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly spotifyShareCommandsEnabled: boolean; }; };
    gateway?: { presenceUpdate?: unknown; ready?: unknown; sessionsReplace?: unknown; };
    hook?<T>(signal: unknown, handler: { after(payload: T, ok: boolean): void; }): void;
    discord?: { foregroundUser?(): string | null; };
    ui?: {
        currentPlace?(): Place;
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        openRevocablePage?(options: {
            title: string;
            sections: ({ type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; } | Input)[];
            onClose(): void;
        }): Page;
        insertComposerForForeground?(options: Scope & { text: string; }): Promise<boolean>;
        addComposerButton?(options: {
            label: string; icon: string; backpackId: string; backpackLabel: string; onPress(context?: Place): void;
        }): () => void;
        toast?(message: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const label = "Partager mon écoute Spotify";
const links = { track: "le morceau", album: "l’album", artist: "le premier artiste" } as const;
function shareText(kind: LinkKind, id: string, message = "") {
    const url = "https://open.spotify.com/" + kind + "/" + id;
    return message.trim() ? message.trim() + " " + url : url;
}

function validMessage(value: unknown): value is string {
    return typeof value === "string" && value.length <= 1000 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value);
}
const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13M9 9l12-2"/><ellipse cx="6" cy="18" rx="3" ry="2.5"/><ellipse cx="18" cy="16" rx="3" ry="2.5"/></svg>';

function spotifyId(value: unknown) {
    return typeof value === "string" && value.length === 22 && !/[^a-zA-Z0-9]/.test(value) ? value : undefined;
}

// Some presences omit metadata but provide official clickable labels.
// Only retain an unambiguous Spotify ID. The source URL is never inserted.
function labelId(value: unknown, kind: "track" | "artist" | "album") {
    if (typeof value !== "string" || value.length > 512 || /[^\x21-\x7e]/.test(value)) return;
    const match = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}\/)?(track|artist|album)\/([A-Za-z0-9]{22})(?:\?si=[\w-]{1,128})?$/.exec(value);
    if (match?.[1] === kind) return match[2];
}

function playing(accountId: string, presence: Session, now: number): Song | undefined {
    if (presence?.status === "offline" || !Array.isArray(presence?.activities)) return;
    const activity = presence.activities.find(item => item?.name === "Spotify" && item.type === 2);
    const track = activity?.sync_id === undefined ? labelId(activity?.details_url, "track") : spotifyId(activity.sync_id);
    const { start, end } = activity?.timestamps ?? {};
    const metadata = activity?.metadata;
    if (!track || (metadata?.type != null && metadata.type !== "track")
        || typeof start !== "number" || !Number.isSafeInteger(start) || start > now
        || typeof end !== "number" || !Number.isSafeInteger(end) || end <= now || end - start > 86_400_000) return;
    const album = metadata?.album_id === undefined ? labelId(activity?.assets?.large_url, "album") : spotifyId(metadata.album_id);
    const artist = metadata?.artist_ids === undefined
        ? labelId(activity?.state_url, "artist") ?? labelId(activity?.assets?.small_url, "artist")
        : spotifyId(Array.isArray(metadata.artist_ids) ? metadata.artist_ids[0] : undefined);
    return {
        accountId, track, end, album, artist,
        title: typeof activity?.details === "string" ? activity.details.slice(0, 120).trim() : ""
    };
}

export function registerSpotifyShareCommands(host: Host, preferences: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui, gateway } = host;
    if (!gateway || (gateway.presenceUpdate == null && (gateway.ready == null || gateway.sessionsReplace == null))
        || typeof host.hook !== "function" || typeof host.discord?.foregroundUser !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function"
        || ui?.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.insertComposerForForeground !== "function") return;
    const foreground = host.discord.foregroundUser.bind(host.discord);
    const place = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const insert = ui.insertComposerForForeground.bind(ui);
    let live = true;
    let owner: string | undefined;
    let sessionId: string | undefined;
    let song: Song | undefined;
    let view: View | undefined;
    let removeButton: (() => void) | undefined;
    const shortcuts = new Map<LinkKind, () => void>();
    const settings = host.settings.define({
        spotifyShareCommandsEnabled: {
            type: "switch", title: "Activer SpotifyShareCommands", default: preferences.enabled === true, onChange: refresh
        },
        spotifyShareCommandsOpen: { type: "button", title: label, onPress: show }
    });

    function enabled() { return live && settings.spotifyShareCommandsEnabled === true; }
    function notice(message: string) { try { ui?.toast?.(message); } catch { } }
    function account() {
        if (!enabled()) return;
        try {
            const id = foreground();
            if (isSnowflake(id)) return id;
        } catch { }
    }
    function close() {
        const old = view;
        view = undefined;
        if (old) old.message = undefined;
        try { old?.page?.revoke(); } catch { }
    }
    function reset(id?: string) {
        owner = id;
        sessionId = undefined;
        song = undefined;
        close();
    }
    function update(next?: Song) {
        if (song?.track === next?.track && song?.end === next?.end && song?.album === next?.album && song?.artist === next?.artist) return;
        song = next;
        close();
    }
    function readSessions(id: string, sessions: Session[]) {
        const combined = sessions.find(session => session?.session_id === "all");
        if (combined) return update(playing(id, combined, now()));
        for (const session of sessions) {
            const item = playing(id, session, now());
            if (item) return update(item);
        }
        update();
    }

    if (gateway.presenceUpdate != null) host.hook<Presence>(gateway.presenceUpdate, {
        after(event, ok) {
            const id = event?.user?.id;
            if (!ok || !enabled() || !isSnowflake(id) || (owner && owner !== id) || account() !== id) return;
            owner = id;
            update(playing(id, event, now()));
        }
    });
    if (gateway.ready != null) host.hook<Presence>(gateway.ready, {
        after(event, ok) {
            const id = event?.user?.id;
            if (!ok || !isSnowflake(id) || account() !== id) return;
            reset(id);
            if (typeof event.session_id === "string" && event.session_id && event.session_id !== "all") sessionId = event.session_id;
            if (Array.isArray(event.sessions)) readSessions(id, event.sessions);
        }
    });
    // Desktop keeps other accounts connected. SESSIONS_REPLACE has no user ID,
    // so only accept it when it includes the foreground READY's own session.
    if (gateway.sessionsReplace != null && gateway.ready != null) host.hook<Session[]>(gateway.sessionsReplace, {
        after(sessions, ok) {
            if (!ok || !owner || !sessionId || !Array.isArray(sessions)
                || !sessions.some(session => session?.session_id === sessionId) || account() !== owner) return;
            readSessions(owner, sessions);
        }
    });

    function scope(context?: Place): Scope | undefined {
        const accountId = account();
        if (!accountId || accountId !== owner) return;
        try {
            const { currentUserId, channelId } = place();
            if (currentUserId === accountId && isSnowflake(channelId)
                && (context?.currentUserId == null || context.currentUserId === accountId)
                && (context?.channelId == null || context.channelId === channelId)) return { accountId, channelId };
        } catch { }
    }
    function show(context?: Place) {
        if (!live) return;
        if (!enabled()) return notice("Active SpotifyShareCommands dans les réglages Midnightcord.");
        close();
        const current = song;
        if (!current || current.end <= now() || current.accountId !== account())
            return notice("Discord n’indique aucune écoute Spotify en cours pour ce compte.");
        const target = scope(context);
        if (!target) return notice("Ouvre un salon Discord avant de partager ton écoute.");
        const next: View = view = {};
        const buttons: Button[] = [];
        const choice = (label: string, kind: "track" | "album" | "artist", id?: string) => {
            if (!id) return;
            buttons.push({ label, onPress() {
                if (view !== next) return;
                const message = next.message;
                close();
                void write(target, current, shareText(kind, id, message));
            } });
        };
        choice("Morceau", "track", current.track);
        choice("Album", "album", current.album);
        choice("Artiste", "artist", current.artist);
        const input: Input[] = ui?.supportsRevocablePageInput === true ? [{
            type: "input", label: "Message facultatif avant le lien", initial: "", maxLength: 1000,
            onSubmit(text) {
                if (view !== next || current !== song || current.end <= now()
                    || !scope({ currentUserId: target.accountId, channelId: target.channelId })) return;
                if (!validMessage(text))
                    return notice("Utilise une seule ligne de 1 000 caractères maximum.");
                next.message = text.trim();
                notice(next.message ? "Message prêt. Choisis le lien à insérer." : "Message retiré.");
            }
        }] : [];
        try {
            const page = open({
                title: label, sections: [
                    { type: "text", text: (current.title ? current.title + "\n" : "") + "Choisis le lien à insérer dans le brouillon." },
                    ...input,
                    { type: "buttons", buttons }
                ],
                onClose() { next.message = undefined; if (view === next) view = undefined; }
            });
            if (view === next) next.page = page;
            else page.revoke();
        } catch {
            if (view === next) { close(); notice("Impossible d’ouvrir le partage Spotify."); }
        }
    }
    async function write(target: Scope, current: Song, text: string) {
        const valid = () => current === song && current.end > now()
            && scope({ currentUserId: target.accountId, channelId: target.channelId }) !== undefined;
        if (!valid()) return;
        let inserted = false;
        try { inserted = await insert({ ...target, text }); } catch { }
        if (!inserted && valid()) notice("Impossible d’insérer le lien dans le brouillon de ce salon.");
    }
    // A submitted slash command is an explicit send. Let the host handle the
    // original reply target. The Backpack and composer buttons remain draft-only.
    function installShortcuts() {
        const api = host.commands;
        if (!api?.list || !api.register) return;
        let taken: Set<string>;
        try { taken = new Set(api.list().map(command => command.name)); } catch { return; }
        for (const kind of Object.keys(links) as LinkKind[]) {
            if (taken.has(kind) || shortcuts.has(kind)) continue;
            try {
                const remove = api.register({
                    name: kind, description: "Partager " + links[kind] + " de mon écoute Spotify",
                    options: [{ name: "message", type: "text", description: "Texte avant le lien", maxLength: 1000 }],
                    execute(_args, context) {
                        if (!enabled() || shortcuts.get(kind) !== remove || !isSnowflake(context?.channelId)) return;
                        const target = scope(context);
                        if (!target) return;
                        const current = song;
                        const id = current?.[kind];
                        if (!current || current.accountId !== target.accountId || current.end <= now() || !id)
                            return notice("Lien indisponible pour cette écoute Spotify.");
                        const message = context.options?.message;
                        if (message !== undefined && !validMessage(message)) return notice("Utilise une seule ligne de 1 000 caractères maximum.");
                        return shareText(kind, id, message);
                    }
                });
                if (typeof remove === "function") shortcuts.set(kind, remove);
            } catch { /* A reserved name must not prevent use of the other shortcuts. */ }
        }
    }

    function refresh() {
        if (enabled()) {
            owner ??= account();
            installShortcuts();
            try {
                removeButton ??= ui?.addComposerButton?.({ label, icon, backpackId: "SpotifyShareCommands", backpackLabel: "Spotify", onPress: show });
            } catch { }
            return;
        }
        reset();
        for (const remove of shortcuts.values()) { try { remove(); } catch { } }
        shortcuts.clear();
        const remove = removeButton;
        removeButton = undefined;
        try { remove?.(); } catch { }
    }
    host.onAccountSwitch(id => reset(enabled() && isSnowflake(id) ? id : undefined));
    host.onUnload(() => { live = false; refresh(); });
    return {
        title: "SpotifyShareCommands",
        description: "Insère le lien du morceau, de l’album ou du premier artiste indiqué par l’activité Spotify de Discord.",
        buttons: [{ label, onPress: show }], refresh
    };
}
