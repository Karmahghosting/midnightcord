/*
 * Midnightcord port of ShowSongName by prism.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Song = { title: string; until: number; };
type Handle = { (): void; update?(user?: string): void; };
type User = { userId: string; currentUserId?: string | null; };
type Presence = {
    user?: { id?: string; };
    guild_id?: string | null;
    status?: string;
    activities?: {
        type?: number; name?: string; details?: string; timestamps?: { start?: number; end?: number; };
    }[];
};

interface Host {
    ui: {
        addMemberDecoration?(options: { render(context: User): string | null; }): Handle;
        addProfileSection?(options: { title: string; render(context: User): string | null; }): Handle;
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; };
    };
    settings: { define(schema: {
        showSongNameEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly showSongNameEnabled: boolean; }; };
    discord?: { foregroundUser?(): string | null; };
    onAccountSwitch?(listener: (owner: string | null) => void): void;
    onUnload?(listener: () => void): void;
    gateway?: { presenceUpdate?: unknown; ready?: unknown; };
    hook?(signal: unknown, handler: { after(payload: Presence, ok: boolean): void; }): void;
    sleep?(ms: number): Promise<void>;
}

function playing(presence: Presence, now: number): Song | undefined {
    if (!["online", "idle", "dnd"].includes(presence.status ?? "") || !Array.isArray(presence.activities)) return;
    for (const activity of presence.activities) {
        if (activity?.type !== 2 || activity.name !== "Spotify" || typeof activity.details !== "string") continue;
        const title = activity.details.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, " ").trim();
        if (!title) continue;
        const { start, end } = activity.timestamps ?? {};
        if (start != null && (!Number.isSafeInteger(start) || start > now + 30_000)) continue;
        if (end != null && (!Number.isSafeInteger(end) || end <= now || (start != null && end <= start))) continue;
        return { title: Array.from(title).slice(0, 100).join(""), until: Math.min(end ?? now + 300_000, now + 3_600_000) };
    }
}

export function registerShowSongName(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui, gateway } = host;
    if (!ui.addMemberDecoration || !ui.currentPlace || !host.hook || !host.onAccountSwitch || !host.onUnload
        || !host.sleep || !host.discord?.foregroundUser || gateway?.presenceUpdate == null) return;
    const sleep = host.sleep.bind(host);
    const cache = new Map<string, Song>();
    let selected: string | null | undefined;
    let owner: string | undefined;
    let list: Handle | undefined;
    let profile: Handle | undefined;
    let live = true;
    let waiting = false;
    const settings = host.settings.define({
        showSongNameEnabled: { type: "switch", title: "Activer ShowSongName", default: defaults.enabled === true, onChange: refresh }
    });

    function place() {
        if (!live || !settings.showSongNameEnabled) return;
        try {
            const here = ui.currentPlace?.();
            const id = here?.currentUserId;
            if (isSnowflake(id) && (selected === undefined || selected === id) && host.discord?.foregroundUser?.() === id)
                return { id, guild: here?.guildId };
        } catch { }
    }
    function render({ userId, currentUserId }: User) {
        const here = place();
        if (!here || owner !== here.id || (currentUserId != null && currentUserId !== owner)) return null;
        const song = cache.get(userId);
        return song && song.until > now() ? "♫ " + song.title : null;
    }
    function update(id?: string) {
        list?.update?.(id);
        profile?.update?.(id);
    }
    function clear() {
        cache.clear();
        owner = undefined;
        update();
    }
    // One wake-up for all displayed titles, only while the cache contains music.
    async function expire() {
        if (waiting) return;
        waiting = true;
        try {
            while (live && cache.size) {
                await sleep(15_000);
                const time = now();
                for (const [id, song] of cache) if (song.until <= time) {
                    cache.delete(id);
                    update(id);
                }
            }
        } catch { clear(); }
        finally { waiting = false; }
    }
    function refresh() {
        if (live && settings.showSongNameEnabled) {
            list ??= ui.addMemberDecoration?.({ render });
            profile ??= ui.addProfileSection?.({ title: "Spotify", render });
        } else {
            clear();
            list?.();
            profile?.();
            list = profile = undefined;
        }
    }
    host.hook(gateway.presenceUpdate, {
        after(event, ok) {
            const id = event?.user?.id;
            if (!list || !ok || !isSnowflake(id)) return;
            const here = place();
            if (!here || (event.guild_id != null && (!isSnowflake(event.guild_id) || event.guild_id !== here.guild))) return;
            if (owner !== here.id) {
                if (owner) clear();
                owner = here.id;
            }
            const song = playing(event, now());
            if (!song) {
                if (cache.delete(id)) update(id);
                return;
            }
            if (!cache.has(id) && cache.size >= 1024) {
                const oldest = cache.keys().next().value;
                if (oldest) { cache.delete(oldest); update(oldest); }
            }
            const previous = cache.get(id);
            cache.set(id, song);
            if (previous?.title !== song.title) update(id);
            void expire();
        }
    });
    if (gateway.ready != null) host.hook(gateway.ready, { after(_, ok) { if (live && ok) clear(); } });
    host.onAccountSwitch(id => { selected = id; clear(); });
    host.onUnload(() => { live = false; refresh(); });
    return { title: "ShowSongName", description: "Affiche le titre Spotify à côté du nom des membres et dans leur profil.", refresh };
}
