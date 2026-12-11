/*
 * Midnightcord port of ChannelBadges for the native channel list.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Settings = {
    readonly channelBadgesEnabled: boolean;
    readonly channelBadgesOneBadgePerChannel: boolean;
    readonly channelBadgesShowNsfw: boolean;
    readonly channelBadgesShowLocked: boolean;
};
type Remover = { (): void; update?(channelId?: string): void; };
type CacheRow = { id?: unknown; kind?: unknown; nsfw?: unknown; locked?: unknown; archived?: unknown; };
type ChannelMetadata = { kind: number; nsfw: boolean; locked: boolean; };
type CacheEntry = { metadata: ChannelMetadata | null; revision: number; };
interface Host {
    platform?: string;
    settings: { define(schema: Record<keyof Settings, Switch>): Settings; };
    ui: { addChannelDecoration?(options: { side: "end"; render(context: { channelId: string; }): string | null; }): Remover; };
    stores?: { sql<Row>(query: string, ...args: string[]): Promise<Row[]>; };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const typeLabels: Readonly<Record<number, string>> = {
    0: "Texte",
    2: "Vocal",
    4: "Catégorie",
    5: "Annonces",
    10: "Fil d’annonces",
    11: "Fil",
    12: "Fil privé",
    13: "Conférence",
    14: "Annuaire",
    15: "Forum",
    16: "Médias"
};
const batchSize = 24;
const cacheSize = 512;
const refreshInterval = 60_000;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function parseMetadata(row: CacheRow): ChannelMetadata | null {
    const { kind } = row;
    if (typeof kind !== "number" || !Object.hasOwn(typeLabels, kind)) return null;
    return {
        kind,
        nsfw: row.nsfw === 1,
        locked: (kind === 10 || kind === 11 || kind === 12) && (row.locked === 1 || row.archived === 1)
    };
}

export function registerChannelBadges(host: Host, defaults: {
    enabled?: boolean; oneBadgePerChannel?: boolean; showNSFWBadge?: boolean; showLockedBadge?: boolean;
} = {}) {
    if (host.platform !== "windows" || typeof host.ui.addChannelDecoration !== "function"
        || typeof host.stores?.sql !== "function" || typeof host.sleep !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const addDecoration = host.ui.addChannelDecoration.bind(host.ui);
    const queryRows = host.stores.sql.bind(host.stores);
    const sleep = host.sleep.bind(host);
    const cache = new Map<string, CacheEntry>();
    const pending = new Set<string>();
    const inFlight = new Set<string>();
    let active = true;
    let generation = 0;
    let revision = 0;
    let account: string | null | undefined;
    let running = false;
    let timer = false;
    let decoration: Remover | undefined;

    const settings = host.settings.define({
        channelBadgesEnabled: { type: "switch", title: "Badges dans la liste des salons", default: defaults.enabled === true, onChange: refresh },
        channelBadgesOneBadgePerChannel: {
            type: "switch", title: "Afficher un seul badge par salon", default: defaults.oneBadgePerChannel === true, onChange: refresh
        },
        channelBadgesShowNsfw: { type: "switch", title: "Badge NSFW", default: defaults.showNSFWBadge !== false, onChange: refresh },
        channelBadgesShowLocked: {
            type: "switch", title: "Badge pour les fils verrouillés ou archivés", default: defaults.showLockedBadge !== false, onChange: refresh
        }
    });

    function enabled() { return active && settings.channelBadgesEnabled === true && account !== null; }

    function scheduleRedraw() {
        if (timer || !decoration || !enabled()) return;
        timer = true;
        void Promise.resolve().then(() => sleep(refreshInterval)).then(() => {
            timer = false;
            revision++;
            if (enabled()) {
                try { decoration?.update?.(); } catch { }
            }
        }, () => { timer = false; });
    }

    function render({ channelId }: { channelId: string; }) {
        if (!enabled() || !isSnowflake(channelId)) return null;
        scheduleRedraw();
        const entry = cache.get(channelId);
        if (entry?.revision !== revision && !inFlight.has(channelId) && pending.size < cacheSize) {
            pending.add(channelId);
            if (!running) {
                running = true;
                void Promise.resolve().then(readPending);
            }
        }
        if (!entry?.metadata) return null;
        const { kind, nsfw, locked } = entry.metadata;
        const badges: string[] = [];
        if (locked && settings.channelBadgesShowLocked) badges.push("Verrouillé / archivé");
        if (nsfw && settings.channelBadgesShowNsfw) badges.push("NSFW");
        badges.push(typeLabels[kind]);
        return settings.channelBadgesOneBadgePerChannel ? badges[0] : badges.join(" · ");
    }

    async function readPending() {
        while (enabled() && pending.size) {
            const ids = [...pending].slice(0, batchSize);
            for (const id of ids) {
                pending.delete(id);
                inFlight.add(id);
            }
            const current = generation;
            const expected = new Set(ids);
            const metadata = new Map<string, ChannelMetadata | null>();
            try {
                // Sunbird's published BlurNSFW example uses this read-only channel cache.
                // Query only the visible rows requested by addChannelDecoration, with bound IDs.
                const inList = ids.map(() => "?").join(",");
                const accountGuard = account ? " AND EXISTS (SELECT 1 FROM meta WHERE k = 'me' AND CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) = ?)" : "";
                const rows = await queryRows<CacheRow>(
                    "SELECT k AS id, json_extract(CAST(v AS TEXT), '$.type') AS kind, "
                    + "json_extract(CAST(v AS TEXT), '$.nsfw') AS nsfw, "
                    + "json_extract(CAST(v AS TEXT), '$.thread_metadata.locked') AS locked, "
                    + "json_extract(CAST(v AS TEXT), '$.thread_metadata.archived') AS archived "
                    + "FROM channels WHERE k IN (" + inList + ")" + accountGuard,
                    ...ids, ...(account ? [account] : [])
                );
                for (const row of rows.slice(0, batchSize)) {
                    if (typeof row?.id === "string" && expected.has(row.id)) metadata.set(row.id, parseMetadata(row));
                }
            } catch { }
            for (const id of ids) inFlight.delete(id);
            if (current !== generation || !enabled()) continue;
            for (const id of ids) {
                cache.delete(id);
                cache.set(id, { revision, metadata: metadata.get(id) ?? null });
                if (cache.size > cacheSize) cache.delete(cache.keys().next().value!);
                try { decoration?.update?.(id); } catch { }
            }
        }
        running = false;
    }

    function invalidate() {
        generation++;
        pending.clear();
        inFlight.clear();
        cache.clear();
    }

    function refresh() {
        if (enabled()) {
            if (!decoration) {
                try { decoration = addDecoration({ side: "end", render }); } catch { }
            } else {
                try { decoration.update?.(); } catch { }
            }
        } else {
            invalidate();
            const previous = decoration;
            decoration = undefined;
            try { previous?.(); } catch { }
        }
    }

    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
        refresh();
    });
    host.onUnload(() => { active = false; refresh(); });

    return {
        title: "ChannelBadges",
        description: "Affiche le type des salons et signale les fils verrouillés ou archivés et les salons NSFW dans la liste native.",
        refresh
    };
}
