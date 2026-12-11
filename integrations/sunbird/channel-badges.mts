/*
 * Midnightcord port of ChannelBadges for the native channel list.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Settings = Readonly<Record<TypeBadge["setting"], boolean>> & {
    readonly channelBadgesEnabled: boolean;
    readonly channelBadgesOneBadgePerChannel: boolean;
    readonly channelBadgesShowNsfw: boolean;
    readonly channelBadgesShowLocked: boolean;
};
type Remover = { (): void; update?(channelId?: string): void; };
type CacheRow = { id?: unknown; kind?: unknown; nsfw?: unknown; locked?: unknown; archived?: unknown; };
type ChannelMetadata = { kind: keyof typeof typeBadges; nsfw: boolean; locked: boolean; };
type CacheEntry = { metadata: ChannelMetadata | null; revision: number; accountId?: string; };
interface Host {
    platform?: string;
    settings: { define(schema: Record<keyof Settings, Switch>): Settings; };
    ui: {
        addChannelDecoration?(options: { side: "end"; render(context: { channelId: string; }): string | null; }): Remover;
        currentPlace?(): { currentUserId: string | null; };
    };
    stores?: { sql<Row>(query: string, ...args: string[]): Promise<Row[]>; };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const typeBadges = {
    0: { label: "Texte", option: "showTextBadge", setting: "channelBadgesShowText" },
    2: { label: "Vocal", option: "showVoiceBadge", setting: "channelBadgesShowVoice" },
    4: { label: "Catégorie", option: "showCategoryBadge", setting: "channelBadgesShowCategory" },
    5: { label: "Annonces", option: "showAnnouncementBadge", setting: "channelBadgesShowAnnouncement" },
    10: { label: "Fil d’annonces", option: "showAnnouncementThreadBadge", setting: "channelBadgesShowAnnouncementThread" },
    11: { label: "Fil", option: "showPublicThreadBadge", setting: "channelBadgesShowPublicThread" },
    12: { label: "Fil privé", option: "showPrivateThreadBadge", setting: "channelBadgesShowPrivateThread" },
    13: { label: "Conférence", option: "showStageBadge", setting: "channelBadgesShowStage" },
    14: { label: "Annuaire", option: "showDirectoryBadge", setting: "channelBadgesShowDirectory" },
    15: { label: "Forum", option: "showForumBadge", setting: "channelBadgesShowForum" },
    16: { label: "Médias", option: "showMediaBadge", setting: "channelBadgesShowMedia" }
} as const;
type TypeBadge = typeof typeBadges[keyof typeof typeBadges];
type Defaults = Partial<Record<TypeBadge["option"], boolean>> & {
    enabled?: boolean; oneBadgePerChannel?: boolean; showNSFWBadge?: boolean; showLockedBadge?: boolean;
};
const batchSize = 24;
const cacheSize = 512;
const refreshInterval = 60_000;

function parseMetadata(row: CacheRow): ChannelMetadata | null {
    const { kind } = row;
    if (typeof kind !== "number" || !Object.hasOwn(typeBadges, kind)) return null;
    return {
        kind: kind as keyof typeof typeBadges,
        nsfw: row.nsfw === 1,
        locked: (kind === 10 || kind === 11 || kind === 12) && (row.locked === 1 || row.archived === 1)
    };
}

export function registerChannelBadges(host: Host, defaults: Defaults = {}) {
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

    const typeSettings = Object.fromEntries(Object.values(typeBadges).map(({ label, option, setting }) => [
        setting, { type: "switch", title: "Badge " + label, default: defaults[option] !== false, onChange: refresh }
    ])) as Record<TypeBadge["setting"], Switch>;
    const settings = host.settings.define({
        ...typeSettings,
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

    function foregroundAccount() {
        if (typeof host.ui.currentPlace !== "function") return account;
        try {
            const id = host.ui.currentPlace()?.currentUserId;
            return isSnowflake(id) && (account === undefined || account === id) ? id : null;
        } catch { return null; }
    }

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
        if (entry && entry.accountId !== foregroundAccount()) {
            cache.delete(channelId);
            return null;
        }
        if (entry?.revision !== revision && !inFlight.has(channelId) && pending.size < cacheSize) {
            pending.add(channelId);
            if (!running) {
                running = true;
                void Promise.resolve().then(readPending);
            }
        }
        if (!entry?.metadata) return null;
        const { kind, nsfw, locked } = entry.metadata;
        const type = typeBadges[kind];
        if (!settings[type.setting]) return null;
        const badges: string[] = [];
        if (locked && settings.channelBadgesShowLocked) badges.push("Verrouillé / archivé");
        if (nsfw && settings.channelBadgesShowNsfw) badges.push("NSFW");
        badges.push(type.label);
        return settings.channelBadgesOneBadgePerChannel ? badges[0] : badges.join(" · ");
    }

    async function readPending() {
        while (enabled() && pending.size) {
            const selectedAccount = foregroundAccount();
            if (selectedAccount === null) {
                pending.clear();
                break;
            }
            const ids = [...pending].slice(0, batchSize);
            for (const id of ids) {
                pending.delete(id);
                inFlight.add(id);
            }
            const current = generation;
            const expected = new Set(ids);
            const metadata = new Map<string, ChannelMetadata | null>();
            try {
                // Sunbird stores channels under padded guild and channel IDs. Older
                // caches may also have a row keyed directly by the channel ID.
                const requested = ids.map(() => "(?)").join(",");
                const accountGuard = selectedAccount ? " AND EXISTS (SELECT 1 FROM meta WHERE k = 'me' AND CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) = ?)" : "";
                const rows = await queryRows<CacheRow>(
                    `WITH requested(id) AS (VALUES ${requested}), visible AS (
                        SELECT r.id, CASE WHEN json_valid(CAST(c.v AS TEXT)) THEN CAST(c.v AS TEXT) END AS doc
                        FROM requested r JOIN channels c ON c.k = COALESCE((
                            SELECT k FROM channels
                            WHERE LENGTH(k) = 41 AND SUBSTR(k, 21, 1) = ':'
                                AND SUBSTR(k, 1, 20) NOT GLOB '*[^0-9]*'
                                AND k LIKE '%:' || SUBSTR('00000000000000000000' || r.id, -20)
                            ORDER BY k LIMIT 1
                        ), r.id)
                        WHERE 1 = 1${accountGuard}
                    )
                    SELECT id, json_extract(doc, '$.type') AS kind, json_extract(doc, '$.nsfw') AS nsfw,
                        json_extract(doc, '$.thread_metadata.locked') AS locked,
                        json_extract(doc, '$.thread_metadata.archived') AS archived FROM visible`,
                    ...ids, ...(selectedAccount ? [selectedAccount] : [])
                );
                for (const row of rows.slice(0, batchSize)) {
                    if (typeof row?.id === "string" && expected.has(row.id)) metadata.set(row.id, parseMetadata(row));
                }
            } catch { }
            for (const id of ids) inFlight.delete(id);
            if (current !== generation || !enabled() || (selectedAccount && selectedAccount !== foregroundAccount())) continue;
            for (const id of ids) {
                cache.delete(id);
                cache.set(id, { revision, accountId: selectedAccount, metadata: metadata.get(id) ?? null });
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
