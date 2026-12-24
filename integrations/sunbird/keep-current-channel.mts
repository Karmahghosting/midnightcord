/*
 * Midnightcord port of KeepCurrentChannel by Nuckyz.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logScopeArgs, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { verifiedReplyChannel } from "./quick-reply-cache.mts";

type Channel = { channelId: string; guildId: string | null; };
type Place = { accountId: string; channelId: string | null; guildId: string | null; };
type Session = {
    origin: Place;
    saved?: Channel;
    observed?: Place;
    restoreAttempts: number;
    recordAttempts: number;
    waitingForNavigation: boolean;
    checking?: boolean;
};

interface Host {
    settings: { define(schema: { keepCurrentChannelEnabled: {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }; }): { readonly keepCurrentChannelEnabled: boolean; }; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    stores?: MessageLogStores;
    ui: {
        currentPlace?(): { channelId?: string | null; guildId?: string | null; currentUserId?: string | null; };
        openUrl?(url: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Retrouver le dernier salon";
const keyPrefix = "midnightcord.keep-current-channel.v1:";
const sampleInterval = 3_000;
const hydrationAttempts = 4;

const verifyChannel = verifiedReplyChannel + `
SELECT 1 AS verified FROM scope CROSS JOIN channel
WHERE JSON_EXTRACT(channel.doc, '$.type') IN (0, 1, 3, 5, 10, 11, 12)
    AND COALESCE(JSON_TYPE(channel.doc, '$.unavailable'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.thread_metadata.archived'), 'false') = 'false'
    AND (?4 = '' OR EXISTS (
        SELECT 1 FROM guilds WHERE k IN (?4, SUBSTR('00000000000000000000' || ?4, -20))
            AND ${logCacheDocument} IS NOT NULL
            AND CAST(COALESCE(JSON_EXTRACT(${logCacheDocument}, '$.properties.id'), JSON_EXTRACT(${logCacheDocument}, '$.id')) AS TEXT) = ?4
            AND COALESCE(JSON_TYPE(${logCacheDocument}, '$.deleted'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(${logCacheDocument}, '$.deleted_at'), 'null') = 'null'
            AND COALESCE(JSON_TYPE(${logCacheDocument}, '$.unavailable'), 'null') IN ('null', 'false')
    )) LIMIT 1;`;

function readChannel(value: unknown): Channel | undefined {
    if (!value || typeof value !== "object" || !("channelId" in value) || !("guildId" in value)
        || !isSnowflake(value.channelId) || (value.guildId !== null && !isSnowflake(value.guildId))) return;
    return { channelId: value.channelId, guildId: value.guildId };
}

function sameChannel(left: Place | Channel, right: Place | Channel | undefined) {
    return left.channelId === right?.channelId && left.guildId === right.guildId;
}

export function registerKeepCurrentChannel(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, storage, stores } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.openUrl !== "function" || typeof stores?.sql !== "function"
        || typeof storage?.get !== "function" || typeof storage.set !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const currentPlace = ui.currentPlace.bind(ui);
    const open = ui.openUrl.bind(ui);
    const read = storage.get.bind(storage);
    const write = storage.set.bind(storage);
    const sql = stores.sql.bind(stores);
    const sleep = host.sleep.bind(host);
    let active = true;
    let running = false;
    let switchedAccount: string | null | undefined;
    let session: Session | undefined;

    const settings = host.settings.define({
        keepCurrentChannelEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: refresh }
    });

    function enabled() { return active && settings.keepCurrentChannelEnabled === true; }

    function foreground(): Place | undefined {
        try {
            const { currentUserId, channelId, guildId } = currentPlace();
            if (!isSnowflake(currentUserId) || (switchedAccount !== undefined && switchedAccount !== currentUserId)
                || (channelId != null && !isSnowflake(channelId)) || (guildId != null && !isSnowflake(guildId))) return;
            return { accountId: currentUserId, channelId: channelId ?? null, guildId: guildId ?? null };
        } catch { }
    }

    function samePlace(place: Place, other: Place | undefined) {
        return place.accountId === other?.accountId && sameChannel(place, other);
    }

    function current(expected: Session, place: Place) {
        return enabled() && session === expected && samePlace(place, foreground());
    }

    async function verified(accountId: string, channel: Channel) {
        const args = logScopeArgs({ accountId, ...channel }, true);
        if (!args) return false;
        try {
            const rows = await sql<{ verified: unknown; }>(verifyChannel, ...args);
            return rows.length === 1 && rows[0].verified === 1;
        } catch {
            return false;
        }
    }

    function start(place: Place): Session {
        let saved: Channel | undefined;
        try { saved = readChannel(read(keyPrefix + place.accountId)); } catch { }
        return (session = { origin: place, saved, restoreAttempts: 0, recordAttempts: 0, waitingForNavigation: false });
    }

    async function sample() {
        const place = foreground();
        if (!place) return;
        const watched = session?.origin.accountId === place.accountId ? session : start(place);
        if (watched.checking) return;
        watched.checking = true;
        try {
            await checkChannel(watched, place);
        } finally {
            watched.checking = false;
        }
    }

    async function checkChannel(watched: Session, place: Place) {
        const { origin, saved } = watched;
        const atOrigin = samePlace(origin, place);
        // A newly selected route takes priority over an initial restore and over delayed cache answers.
        if (!atOrigin) {
            watched.restoreAttempts = hydrationAttempts;
            watched.waitingForNavigation = false;
        }
        if (watched.waitingForNavigation) return;
        if (saved && sameChannel(place, saved)) {
            // Discord already restored the route. A later selection belongs to the user.
            watched.restoreAttempts = hydrationAttempts;
            watched.observed = place;
            watched.recordAttempts = 0;
            return;
        }
        if (saved && watched.restoreAttempts < hydrationAttempts) {
            watched.restoreAttempts++;
            const available = await verified(place.accountId, saved);
            if (!current(watched, place) || !available) return;
            watched.restoreAttempts = hydrationAttempts;
            try {
                open("discord://-/channels/" + (saved.guildId ?? "@me") + "/" + saved.channelId);
                watched.waitingForNavigation = true;
            } catch { }
            return;
        }

        if (!samePlace(place, watched.observed)) {
            watched.observed = place;
            watched.recordAttempts = 0;
        }
        if (!place.channelId || watched.recordAttempts >= hydrationAttempts) return;
        watched.recordAttempts++;
        const channel = { channelId: place.channelId, guildId: place.guildId };
        const available = await verified(place.accountId, channel);
        if (!current(watched, place) || !available) return;
        try {
            write(keyPrefix + place.accountId, channel);
            watched.saved = channel;
        } catch { }
    }

    async function observe() {
        running = true;
        try {
            while (enabled()) {
                await sample();
                if (enabled()) await sleep(sampleInterval);
            }
        } catch { }
        finally { running = false; }
    }

    function refresh() {
        if (!enabled()) session = undefined;
        else if (!running) void observe();
    }

    host.onAccountSwitch(accountId => {
        if (!active) return;
        switchedAccount = isSnowflake(accountId) ? accountId : null;
        if (session?.origin.accountId !== switchedAccount) {
            session = undefined;
            // Restore immediately when the foreground already changed. The
            // existing sampler retries if Discord is still swapping stores.
            if (running && enabled() && switchedAccount) void sample().catch(() => {});
        }
        refresh();
    });
    host.onUnload(() => { active = false; session = undefined; });

    return { title, description: "Rouvre le dernier salon disponible enregistré pour ce compte Discord.", refresh };
}
