/* Midnightcord. SPDX-License-Identifier: GPL-3.0-or-later */
import { isSnowflake } from "./portable-settings.mjs";

type Place = { id: string; guild?: string | null; };
type Signals = {
    ready?: unknown; readySupplemental?: unknown; guildCreate?: unknown;
    guildMembersChunk?: unknown; guildMemberListUpdate?: unknown;
};
type Hook = (signal: unknown, handler: { after(payload: unknown, ok: boolean): void; }) => void;
type Data = Record<string, unknown>;

function object(value: unknown): Data | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : undefined;
}

function list(value: unknown, limit = 4096): unknown[] {
    return Array.isArray(value) && value.length <= limit ? value : [];
}

// Phoenix delivers READY before the account switch and may send another
// account's events in the background. Keep only the IDs needed to associate
// a single following supplemental event, never the READY payload itself.
export function registerPresenceSnapshots<T>(signals: Signals, hook: Hook,
    place: () => Place | undefined, clear: () => void, apply: (here: Place, rows: T[]) => void) {
    let pending: { account: string; guilds: unknown[]; friends: Set<string>; } | undefined;

    function collect(here: Place, sources: { rows: unknown; guild?: string; }[], friends?: Set<string>) {
        const batch: T[] = [];
        for (const { rows, guild } of sources) {
            if (guild != null && (!isSnowflake(guild) || guild !== here.guild)) continue;
            for (const raw of list(rows)) {
                if (batch.length >= 4096) break;
                const row = object(raw);
                const user = object(row?.user);
                const id = user?.id ?? row?.user_id;
                if (!row || !isSnowflake(id) || (row.user_id != null && row.user_id !== id)
                    || typeof row.status !== "string" || (row.guild_id != null && row.guild_id !== guild)) continue;
                if (!guild && id !== here.id && !friends?.has(id)) continue;
                batch.push({ ...row, user: { ...user, id }, guild_id: guild ?? null } as T);
            }
        }
        if (batch.length) apply(here, batch);
    }

    function observe(signal: unknown, fn: (here: Place, event: Data) => void) {
        if (signal == null) return;
        hook(signal, { after(payload, ok) {
            if (ok !== true) return;
            const here = place();
            const event = object(payload);
            if (here && event) fn(here, event);
        } });
    }

    observe(signals.ready, (here, event) => {
        const account = object(event.user)?.id;
        pending = undefined;
        if (account != null && account !== here.id) return;
        clear();
        if (account !== here.id) return;
        const friends = new Set<string>();
        for (const row of list(event.relationships)) {
            const relationship = object(row);
            const id = relationship?.id ?? object(relationship?.user)?.id;
            if (relationship?.type === 1 && isSnowflake(id)) friends.add(id);
        }
        const guilds = list(event.guilds, 512).map(row => object(row)?.id);
        pending = { account, guilds, friends };
        const index = guilds.indexOf(here.guild);
        const guild = index >= 0 ? object(list(event.guilds, 512)[index]) : undefined;
        collect(here, [
            { rows: event.presences },
            { rows: guild?.unavailable !== true ? guild?.presences : undefined, guild: here.guild ?? undefined }
        ], friends);
    });
    observe(signals.readySupplemental, (here, event) => {
        const ready = pending;
        pending = undefined;
        if (!ready || ready.account !== here.id || (event.user_id != null && event.user_id !== here.id)
            || (event.user != null && object(event.user)?.id !== here.id)) return;
        const merged = object(event.merged_presences);
        const guilds = list(merged?.guilds, 512);
        const index = ready.guilds.indexOf(here.guild);
        const explicit = object(list(event.guilds, 512)[index])?.id;
        const match = index >= 0 && guilds.length === ready.guilds.length && isSnowflake(here.guild)
            && (explicit == null || explicit === here.guild);
        collect(here, [
            { rows: merged?.friends },
            { rows: match ? guilds[index] : undefined, guild: here.guild ?? undefined }
        ], ready.friends);
    });
    observe(signals.guildCreate, (here, event) => {
        if (event.unavailable !== true && isSnowflake(event.id)) collect(here, [{ guild: event.id, rows: event.presences }]);
    });
    observe(signals.guildMembersChunk, (here, event) => {
        if (isSnowflake(event.guild_id)) collect(here, [{ guild: event.guild_id, rows: event.presences }]);
    });
    observe(signals.guildMemberListUpdate, (here, event) => {
        if (!isSnowflake(event.guild_id) || event.guild_id !== here.guild) return;
        const rows: unknown[] = [];
        for (const raw of list(event.ops, 512)) {
            const op = object(raw);
            if (!op) continue;
            const items = op.op === "SYNC" ? list(op.items) : op.op === "INSERT" || op.op === "UPDATE" ? [op.item] : [];
            for (const item of items) {
                const member = object(object(item)?.member);
                const presence = object(member?.presence);
                const user = object(member?.user);
                if (!presence || !user || !isSnowflake(user.id) || (presence.user != null && object(presence.user)?.id !== user.id)) continue;
                rows.push({ ...presence, user });
                if (rows.length >= 4096) break;
            }
            if (rows.length >= 4096) break;
        }
        collect(here, [{ guild: event.guild_id, rows }]);
    });
    return () => { pending = undefined; };
}
