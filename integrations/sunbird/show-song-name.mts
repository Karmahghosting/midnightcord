/*
 * Midnightcord port of ShowSongName by prism.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { registerPresenceSnapshots } from "./presence-snapshots.mts";

type Song = { title: string; until: number; guild?: string | null; };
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
    for (const activity of presence.activities.slice(0, 16)) {
        if (activity?.type !== 2 || activity.name !== "Spotify" || typeof activity.details !== "string" || activity.details.length > 1024) continue;
        const title = activity.details.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, " ").trim();
        if (!title) continue;
        const { start, end } = activity.timestamps ?? {};
        if (start != null && (!Number.isSafeInteger(start) || start > now + 30_000)) continue;
        if (end != null && (!Number.isSafeInteger(end) || end <= now || (start != null && end <= start))) continue;
        return { title: Array.from(title).slice(0, 100).join(""), until: Math.min(end ?? now + 300_000, now + 3_600_000), guild: presence.guild_id };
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
    let discardSnapshot: (() => void) | undefined;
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
        return song && (!song.guild || song.guild === here.guild) && song.until > now() ? "♫ " + song.title : null;
    }
    function update(id?: string) {
        list?.update?.(id);
        profile?.update?.(id);
    }
    function clear() {
        discardSnapshot?.();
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
    function receive(here: { id: string; }, rows: Presence[]) {
        if (owner !== here.id) {
            if (owner) clear();
            owner = here.id;
        }
        const time = now();
        let changed = false;
        for (const event of rows) {
            const id = event?.user?.id;
            if (!isSnowflake(id)) continue;
            const song = playing(event, time);
            if (!song) {
                if (cache.delete(id)) changed = true;
                continue;
            }
            if (!cache.has(id) && cache.size >= 1024) {
                const oldest = cache.keys().next().value;
                if (oldest) { cache.delete(oldest); if (rows.length === 1) update(oldest); }
            }
            const previous = cache.get(id);
            cache.set(id, song);
            if (previous?.title !== song.title || previous.guild !== song.guild || previous.until <= time) changed = true;
        }
        if (changed) update(rows.length === 1 ? rows[0].user?.id : undefined);
        if (cache.size && !waiting) void expire();
    }
    host.hook(gateway.presenceUpdate, {
        after(event, ok) {
            if (!list || ok !== true || !isSnowflake(event?.user?.id)) return;
            const here = place();
            if (!here || (event.guild_id != null && (!isSnowflake(event.guild_id) || event.guild_id !== here.guild))) return;
            receive(here, [event]);
        }
    });
    discardSnapshot = registerPresenceSnapshots<Presence>(gateway, host.hook.bind(host),
        () => list ? place() : undefined, clear, receive);
    host.onAccountSwitch(id => { selected = id; clear(); });
    host.onUnload(() => { live = false; refresh(); });
    return { title: "ShowSongName", description: "Affiche le titre Spotify à côté du nom des membres et dans leur profil.", refresh };
}
