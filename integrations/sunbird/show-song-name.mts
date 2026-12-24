/*
 * Midnightcord port of ShowSongName by prism.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { registerPresenceSnapshots } from "./presence-snapshots.mts";

type Song = { title: string; until: number; guild?: string | null; nativeTitle: boolean; };
type Handle = { (): void; update?(user?: string): void; };
type User = { userId: string; currentUserId?: string | null; };
type Presence = {
    user?: { id?: string; };
    guild_id?: string | null;
    status?: string;
    activities?: {
        type?: number; name?: string; details?: string; status_display_type?: number;
        timestamps?: { start?: number | string; end?: number | string; };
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
    gateway?: { presenceUpdate?: unknown; ready?: unknown; guildMembersChunk?: unknown; guildMemberListUpdate?: unknown; };
    hook?(signal: unknown, handler: { before?(payload: unknown): unknown; after(payload: Presence, ok: boolean): void; }): void;
    sleep?(ms: number): Promise<void>;
}

// ActivityStatusDisplayType.DETAILS chooses the song title without overwriting
// the artist in state or changing any outgoing activity.
const displayDetails = 2;

function timestamp(value?: number | string) {
    if (value == null || typeof value === "number") return value;
    return typeof value === "string" && /^[1-9]\d{0,15}(?![\s\S])/.test(value) ? Number(value) : NaN;
}

function playing(presence: Presence, now: number) {
    if (!["online", "idle", "dnd"].includes(presence.status ?? "") || !Array.isArray(presence.activities)) return;
    for (const activity of presence.activities.slice(0, 16)) {
        if (activity?.type !== 2 || activity.name !== "Spotify" || typeof activity.details !== "string" || activity.details.length > 1024) continue;
        const title = activity.details.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, " ").trim();
        if (!title) continue;
        const start = timestamp(activity.timestamps?.start);
        const end = timestamp(activity.timestamps?.end);
        if (start != null && (!Number.isSafeInteger(start) || start > now + 30_000)) continue;
        if (end != null && (!Number.isSafeInteger(end) || end <= now || (start != null && end <= start))) continue;
        const song: Song = {
            title: Array.from(title).slice(0, 100).join(""), until: Math.min(end ?? now + 300_000, now + 3_600_000),
            guild: presence.guild_id, nativeTitle: activity.status_display_type === displayDetails
        };
        return { song, activity };
    }
}

function object(value: unknown) {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

// Sunbird serializes a JS replacement as JSON. Leave bulky events and unsafe
// numeric IDs entirely to the existing decoration fallback.
function safeReplacement(value: unknown) {
    let remaining = 4096;
    function check(item: unknown, depth: number): boolean {
        if (--remaining < 0 || depth > 12) return false;
        if (typeof item === "number") return Number.isSafeInteger(item);
        if (Array.isArray(item)) return item.length <= remaining && item.every(child => check(child, depth + 1));
        if (item && typeof item === "object") return Object.values(item).every(child => check(child, depth + 1));
        return true;
    }
    return check(value, 0);
}

function nativePresence(value: unknown, guild: string | null | undefined, time: number, member?: string) {
    const presence = object(value) as Presence | undefined;
    const id = presence?.user?.id ?? member;
    if (!presence || !isSnowflake(id) || (member != null && member !== id)
        || (presence.guild_id != null && (!isSnowflake(presence.guild_id) || presence.guild_id !== guild))) return;
    const track = playing(presence, time);
    if (!track || track.song.nativeTitle || !presence.activities || presence.activities.length > 16
        || (track.activity.status_display_type != null && ![0, 1].includes(track.activity.status_display_type))
        || track.activity.details !== track.song.title) return;
    return {
        ...presence, activities: presence.activities.map(item => item === track.activity
            ? { ...item, status_display_type: displayDetails } : item)
    };
}

function nativeMembers(value: unknown, guild: string | null | undefined, time: number, chunk: boolean) {
    const event = object(value);
    if (!event || !isSnowflake(guild) || event.guild_id !== guild || !safeReplacement(event)) return;
    let changed = false;
    if (chunk) {
        if (!Array.isArray(event.presences)) return;
        const presences = event.presences.map(row => {
            const replacement = nativePresence(row, guild, time);
            if (replacement) changed = true;
            return replacement ?? row;
        });
        if (changed) return { ...event, presences };
        return;
    }
    if (!Array.isArray(event.ops)) return;
    function replaceItem(value: unknown) {
        const item = object(value);
        const member = object(item?.member);
        const id = object(member?.user)?.id;
        if (!item || !member || !isSnowflake(id)) return value;
        const presence = nativePresence(member.presence, guild, time, id);
        if (!presence) return value;
        changed = true;
        return { ...item, member: { ...member, presence } };
    }
    const ops = event.ops.map(value => {
        const op = object(value);
        if (op?.op === "SYNC" && Array.isArray(op.items)) return { ...op, items: op.items.map(replaceItem) };
        if ((op?.op === "INSERT" || op?.op === "UPDATE") && op.item != null) return { ...op, item: replaceItem(op.item) };
        return value;
    });
    if (changed) return { ...event, ops };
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
    function render({ userId, currentUserId }: User, member = false) {
        const here = place();
        if (!here || owner !== here.id || (currentUserId != null && currentUserId !== owner)) return null;
        const song = cache.get(userId);
        return song && !(member && song.nativeTitle) && (!song.guild || song.guild === here.guild) && song.until > now()
            ? "♫ " + song.title : null;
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
            list ??= ui.addMemberDecoration?.({ render: user => render(user, true) });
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
            const song = playing(event, time)?.song;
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
            if (previous?.title !== song.title || previous.guild !== song.guild || previous.until <= time
                || previous.nativeTitle !== song.nativeTitle) changed = true;
        }
        if (changed) update(rows.length === 1 ? rows[0].user?.id : undefined);
        if (cache.size && !waiting) void expire();
    }
    host.hook(gateway.presenceUpdate, {
        before(event) {
            const here = list && place();
            if (!here) return;
            const replacement = nativePresence(event, here.guild, now());
            if (replacement && safeReplacement(event)) return replacement;
        },
        after(event, ok) {
            if (!list || ok !== true || !isSnowflake(event?.user?.id)) return;
            const here = place();
            if (!here || (event.guild_id != null && (!isSnowflake(event.guild_id) || event.guild_id !== here.guild))) return;
            receive(here, [event]);
        }
    });
    // Login payloads may contain unrelated account data and large integers.
    // Keep READY and READY_SUPPLEMENTAL observation-only.
    const hook = host.hook.bind(host);
    discardSnapshot = registerPresenceSnapshots<Presence>(gateway, (signal, handler) => {
        if (signal !== gateway.guildMembersChunk && signal !== gateway.guildMemberListUpdate) return hook(signal, handler);
        hook(signal, { ...handler, before(event) {
            const here = list && place();
            if (here) return nativeMembers(event, here.guild, now(), signal === gateway.guildMembersChunk);
        } });
    },
        () => list ? place() : undefined, clear, receive);
    host.onAccountSwitch(id => { selected = id; clear(); });
    host.onUnload(() => { live = false; refresh(); });
    return { title: "ShowSongName", description: "Privilégie le titre du morceau dans le statut Spotify des membres et l’affiche dans leur profil.", refresh };
}
