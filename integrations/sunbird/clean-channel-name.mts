/* Midnightcord port of CleanChannelName by AutumnVN. SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, logCacheKey, messageLogCacheRetryMs, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

export type ChannelNameFormatter = (name: string, kind: number) => string;

const smallCaps = Array.from("ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡxʏᴢ");
const letters = new Map(smallCaps.map((letter, index) => [letter, String.fromCharCode(97 + index)]));
const emoji = /[#*0-9]\uFE0F?\u20E3|[\u{1F1E6}-\u{1F1FF}]{2}|\p{Extended_Pictographic}[\uFE0E\uFE0F\u{1F3FB}-\u{1F3FF}]*(?:\u200D\p{Extended_Pictographic}[\uFE0E\uFE0F\u{1F3FB}-\u{1F3FF}]*)*/gu;

export const cleanChannelName: ChannelNameFormatter = (name, kind) => {
    const separator = kind === 2 || kind === 4 || kind === 13 ? " " : "-";
    const cleaned = name.normalize("NFKC")
        .replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ]/gu, c => letters.get(c) ?? c)
        .replace(emoji, "")
        .replace(/-?\|-?|-?[^\p{Letter}\p{Mark}\p{Number} -~]-?/gu, separator)
        .replace(/-+/g, "-").replace(/\s+/gu, " ").replace(/^[\s-]+|[\s-]+$/gu, "");
    return cleaned || name;
};

type LabelHandle = (() => void) & { update(id?: string): void; };
type Host = {
    settings: { define(schema: { cleanChannelNameEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }): { cleanChannelNameEnabled: boolean; }; };
    ui?: {
        supportsChannelLabel?: boolean;
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; };
        addChannelDecoration?(options: { side: "label"; render(ctx: { channelId: string; }): string | null; }): LabelHandle;
    };
    stores?: MessageLogStores;
    gateway?: Record<string, unknown>;
    sleep?(milliseconds: number): Promise<void>;
    on?(signal: unknown, handler: (event: { id?: string; name?: string; }) => void): void;
    onAccountSwitch?(handler: () => void): void;
    onUnload?(handler: () => void): void;
};

// Only fetch rendered rows, using the active guild's primary keys. Never
// write a synthetic channel name into the store or the guild editor.
const labelSql = `WITH owner AS (SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'),
    requested AS (SELECT key AS id, value AS cache_key FROM json_each(?2)),
    channel AS (SELECT requested.id, ${logCacheDocument} AS doc FROM requested JOIN channels ON channels.k = requested.cache_key)
    SELECT channel.id AS id, json_extract(channel.doc, '$.name') AS name, json_extract(channel.doc, '$.type') AS kind
    FROM owner CROSS JOIN channel WHERE json_extract(owner.doc, '$.id') = ?1
      AND json_extract(channel.doc, '$.id') = channel.id
      AND coalesce(json_extract(channel.doc, '$.guild_id'), ?3) = ?3
      AND coalesce(json_extract(channel.doc, '$.deleted'), 0) = 0
      AND coalesce(json_extract(channel.doc, '$.hidden'), 0) = 0
      AND (coalesce(json_extract(channel.doc, '$.flags'), 0) & 131072) = 0`;

export function registerCleanChannelName(host: Host, defaults: { enabled?: boolean; } = {}) {
    let active = true;
    let handle: LabelHandle | undefined;
    const labels = new Map<string, string | null>();
    const renamed = new Map<string, string>();
    const pending = new Map<string, object>();
    let batch: object | undefined;
    const settings = host.settings.define({
        cleanChannelNameEnabled: { type: "switch", title: "Simplifier les noms de salons", default: defaults.enabled === true, onChange: refresh }
    });
    const format: ChannelNameFormatter = (name, kind) => settings.cleanChannelNameEnabled ? cleanChannelName(name, kind) : name;

    async function readLabels(ticket: object, ids: string[]) {
        const { currentUserId: account, guildId: guild } = host.ui!.currentPlace!();
        if (!isSnowflake(account) || !isSnowflake(guild)) return;
        const keys: Record<string, string> = {};
        for (const id of ids) keys[id] = logCacheKey(guild, id);
        const rows = await host.stores!.sql<{ id: string; name: string; kind: number; }>(labelSql, account, JSON.stringify(keys), guild);
        if (!active || !ids.some(id => pending.get(id) === ticket)) return;
        const current = host.ui!.currentPlace!();
        if (current.currentUserId !== account || current.guildId !== guild) return;
        for (const { id, name, kind } of rows) {
            if (pending.get(id) !== ticket) continue;
            // CHANNEL_UPDATE can precede the SQLite commit. Never cache the old
            // label during that window or display a name from the event alone.
            if (renamed.has(id) && renamed.get(id) !== name) continue;
            renamed.delete(id);
            if (Number.isInteger(kind) && ![1, 3].includes(kind)
                && typeof name === "string" && name.length <= 200 && !/[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u.test(name)) {
                const label = format(name, kind);
                if (labels.size >= 512) labels.delete(labels.keys().next().value!);
                labels.set(id, label === name ? null : label);
                if (label !== name) handle?.update(id);
            }
            pending.delete(id);
        }
    }

    async function lookup(ticket: object) {
        try {
            await host.sleep?.(16);
            if (batch !== ticket) return;
            batch = undefined;
            // Sunbird caches even a null render. Retry unresolved rows here
            // instead of waiting for another render or clearing the whole list.
            const unresolved = (id: string) => pending.get(id) === ticket;
            let ids = [...pending.keys()].filter(unresolved);
            for (const delay of [0, messageLogCacheRetryMs, 4 * messageLogCacheRetryMs]) {
                if (!ids.some(unresolved)) return;
                if (delay) await host.sleep?.(delay);
                ids = ids.filter(unresolved);
                if (!ids.length) return;
                try { await readLabels(ticket, ids); } catch { /* Retry a transient cache or view failure. */ }
            }
        } catch { /* The original row remains usable during cache changes. */ }
        finally {
            if (batch === ticket) batch = undefined;
            for (const [id, request] of pending) if (request === ticket) pending.delete(id);
        }
    }

    function render({ channelId }: { channelId: string; }) {
        if (!active || !settings.cleanChannelNameEnabled || !isSnowflake(channelId)) return null;
        if (labels.has(channelId)) return labels.get(channelId) ?? null;
        if (!pending.has(channelId) && pending.size < 256) {
            if (!batch) {
                batch = {};
                void lookup(batch);
            }
            pending.set(channelId, batch);
        }
        return null;
    }

    function refresh() {
        batch = undefined;
        pending.clear();
        labels.clear();
        renamed.clear();
        handle?.();
        handle = undefined;
        if (active && settings.cleanChannelNameEnabled && host.ui?.supportsChannelLabel === true
            && host.ui.currentPlace && host.stores?.sql && host.onAccountSwitch && host.onUnload) {
            try { handle = host.ui.addChannelDecoration?.({ side: "label", render }); } catch { }
        }
    }
    host.onAccountSwitch?.(refresh);
    host.onUnload?.(() => { active = false; refresh(); });
    for (const event of ["channelUpdate", "channelDelete"]) {
        const signal = host.gateway?.[event];
        if (signal != null) host.on?.(signal, ({ id, name }) => {
            if (!handle || !isSnowflake(id)) return;
            renamed.delete(id);
            if (event === "channelUpdate" && typeof name === "string" && name.length <= 200) {
                if (renamed.size >= 512) renamed.delete(renamed.keys().next().value!);
                renamed.set(id, name);
            }
            labels.delete(id);
            pending.delete(id);
            handle.update(event === "channelUpdate" ? id : undefined);
        });
    }
    refresh();
    return { format, module: { title: "CleanChannelName", description: "Simplifie les noms dans les onglets, les favoris, la recherche vocale et la liste des salons sur les versions compatibles.", refresh } };
}
