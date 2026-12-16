/*
 * Midnightcord port of FrequentQuickSwitcher by Samwich.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { MessageLogStores } from "./message-log-cache-scope.mts";
import { logCacheKey, logScopeArgs } from "./message-log-cache-scope.mts";
import {
    cachePermissionChannel,
    cachePermissionSources,
    cachedChannelPermissionFields,
    type CachedChannelPermissions,
    effectiveCachedPermissions
} from "./message-logger-library-cache.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { readPrivateConversations } from "./private-dm-cache.mts";
import { verifiedReplyChannel } from "./quick-reply-cache.mts";
import { safeProfileName } from "./save-profile-fields.mts";

type Channel = { channelId: string; guildId: string | null; };
type Place = { accountId: string; channelId: string | null; guildId: string | null; };
type ChannelUse = [channelId: string, guildId: string | null, count: number];
type Result = Channel & { label: string; };
type ChannelRow = CachedChannelPermissions & { channelName: unknown; guildName: unknown; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(value: string): void; };
type Page = { revoke(): void; };
type View = { place: Place; page?: Page; };
type Sample = { place: Place; attempts: number; };
type Shortcut = { account: string; remove?: () => void; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    discord?: { foregroundUser?(): string | null; };
    stores?: MessageLogStores;
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    settings: { define(schema: {
        frequentQuickSwitcherEnabled: Switch;
        frequentQuickSwitcherShortcut?: Switch;
        frequentQuickSwitcherOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly frequentQuickSwitcherEnabled: boolean; readonly frequentQuickSwitcherShortcut?: boolean; }; };
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        addShortcut?(options: { key: string; ctrl: true; run(): void; }): () => void;
        copy?(text: string): void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Salons fréquents";
const openLabel = "Ouvrir les salons fréquents";
const storagePrefix = "midnightcord.frequent-quick-switcher.v1:";
const sampleDelay = 2_000;
const maxAttempts = 2;
const maxHistory = 80;
const maxCount = 65_535;
const maxResults = 20;
const maxQuery = 80;
const lookupBatch = 6;
const viewChannel = 1n << 10n;
const unsafeQuery = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;

// Indexed lookups of one previously observed text or announcement channel and its visibility data.
const guildChannelSql = verifiedReplyChannel + cachePermissionSources + [
    "SELECT guild_data.name AS guildName,",
    "  CASE WHEN JSON_TYPE(channel.doc, '$.name') = 'text' AND LENGTH(CAST(JSON_EXTRACT(channel.doc, '$.name') AS BLOB)) <= 400",
    "    THEN JSON_EXTRACT(channel.doc, '$.name') END AS channelName,",
    cachedChannelPermissionFields,
    cachePermissionChannel,
    "  AND JSON_EXTRACT(channel.doc, '$.type') IN (0, 5)",
    "  AND COALESCE(JSON_TYPE(channel.doc, '$.nsfw'), 'false') = 'false' LIMIT 1"
].join("\n");

function samePlace(before: Place, after?: Place) {
    return before.accountId === after?.accountId && before.channelId === after.channelId && before.guildId === after.guildId;
}

function readHistory(value: unknown): ChannelUse[] {
    if (value == null) return [];
    if (!Array.isArray(value) || value.length > maxHistory) throw new Error("Invalid channel history");
    const seen = new Set<string>();
    for (const entry of value) {
        if (!Array.isArray(entry) || entry.length !== 3 || !isSnowflake(entry[0]) || seen.has(entry[0])
            || (entry[1] !== null && !isSnowflake(entry[1])) || !Number.isInteger(entry[2])
            || entry[2] < 1 || entry[2] > maxCount) throw new Error("Invalid channel history record");
        seen.add(entry[0]);
    }
    return value as ChannelUse[];
}

function searchKey(value: string) { return value.normalize("NFKC").toLowerCase().trim(); }

async function readChannel(stores: MessageLogStores, accountId: string, channel: Channel): Promise<Result | undefined> {
    const { channelId, guildId } = channel;
    try {
        if (guildId === null) {
            const conversation = (await readPrivateConversations(stores, accountId, [channelId])).get(channelId);
            if (conversation) return { ...channel, label: conversation.name };
            return;
        }

        const scope = { accountId, channelId, guildId };
        const args = logScopeArgs(scope);
        if (!args) return;
        const rows = await stores.sql<ChannelRow>(guildChannelSql, ...args,
            guildId.padStart(20, "0"), logCacheKey(guildId, accountId));
        if (rows.length !== 1) return;
        const [row] = rows;
        const permissions = effectiveCachedPermissions(scope, row);
        if (permissions === undefined || (permissions & viewChannel) === 0n) return;
        const name = safeProfileName(row.channelName);
        const guild = safeProfileName(row.guildName);
        return { ...channel, label: [name ? "#" + name : "Salon · " + channelId.slice(-6), guild].filter(Boolean).join(" · ") };
    } catch { }
}

export function registerFrequentQuickSwitcher(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { discord, ui, stores, storage } = host;
    if (typeof discord?.foregroundUser !== "function" || typeof ui.currentPlace !== "function"
        || ui.supportsRevocablePageOnClose !== true || ui.supportsRevocablePageInput !== true
        || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function"
        || typeof stores?.sql !== "function" || typeof storage?.get !== "function" || typeof storage.set !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const selectedAccount = discord.foregroundUser.bind(discord);
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const openUrl = typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    const addShortcut = typeof ui.addShortcut === "function" ? ui.addShortcut.bind(ui) : undefined;
    const cache = stores;
    const read = storage.get.bind(storage);
    const write = storage.set.bind(storage);
    const sleep = host.sleep.bind(host);

    let active = true;
    let switched: string | null | undefined;
    let view: View | undefined;
    let pending: { place: Place; } | undefined;
    let observed: Sample | undefined;
    let sampling = false;
    let shortcut: Shortcut | undefined;
    let rejectedShortcut = false;

    const settings = host.settings.define({
        frequentQuickSwitcherEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: refresh },
        ...(addShortcut && {
            frequentQuickSwitcherShortcut: {
                type: "switch" as const, title: "Utiliser Ctrl+K pour les salons fréquents", default: false,
                onChange() { rejectedShortcut = false; refreshShortcut(); }
            }
        }),
        frequentQuickSwitcherOpen: { type: "button", title: openLabel, onPress: browse }
    });

    function enabled() { return active && settings.frequentQuickSwitcherEnabled === true; }

    function foreground(): Place | undefined {
        if (!enabled()) return;
        try {
            const accountId = selectedAccount();
            if (!isSnowflake(accountId) || (switched !== undefined && switched !== accountId)) return;
            const { currentUserId, channelId, guildId } = getPlace();
            if (currentUserId !== accountId || selectedAccount() !== accountId
                || (channelId != null && !isSnowflake(channelId)) || (guildId != null && !isSnowflake(guildId))) return;
            return { accountId, channelId: channelId ?? null, guildId: guildId ?? null };
        } catch { }
    }

    function note(value: string) { try { ui.toast?.(value); } catch { } }

    function removeView() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function invalidateView() {
        pending = undefined;
        removeView();
    }

    function releaseShortcut() {
        const previous = shortcut;
        shortcut = undefined;
        try { previous?.remove?.(); } catch { }
    }

    function refreshShortcut(place = foreground()) {
        if (!addShortcut || !place || settings.frequentQuickSwitcherShortcut !== true) return releaseShortcut();
        if (shortcut?.account === place.accountId || rejectedShortcut) return;
        releaseShortcut();
        const registration: Shortcut = shortcut = { account: place.accountId };
        try {
            const remove = addShortcut({
                key: "k", ctrl: true,
                run() {
                    if (shortcut !== registration) return;
                    const current = foreground();
                    if (current?.accountId === registration.account) browse();
                    else releaseShortcut();
                }
            });
            if (shortcut === registration && foreground()?.accountId === registration.account) registration.remove = remove;
            else {
                if (shortcut === registration) releaseShortcut();
                remove();
            }
        } catch {
            if (shortcut === registration) releaseShortcut();
            rejectedShortcut = true;
            note("Le raccourci Ctrl+K est indisponible sur cette version de Sunbird.");
        }
    }

    async function observe() {
        const place = foreground();
        refreshShortcut(place);
        if ((view && !samePlace(view.place, place)) || (pending && !samePlace(pending.place, place))) invalidateView();
        if (!place?.channelId) { observed = undefined; return; }
        if (!observed || !samePlace(observed.place, place)) observed = { place, attempts: 0 };
        const sample = observed;
        if (sample.attempts >= maxAttempts) return;
        sample.attempts++;
        const channel = await readChannel(cache, place.accountId, { channelId: place.channelId, guildId: place.guildId });
        if (!channel || observed !== sample || !samePlace(place, foreground())) return;
        sample.attempts = maxAttempts;
        const key = storagePrefix + place.accountId;
        const history = readHistory(read(key));
        const count = history.find(([id, guild]) => id === channel.channelId && guild === channel.guildId)?.[2] ?? 0;
        const visit: ChannelUse = [channel.channelId, channel.guildId, Math.min(count + 1, maxCount)];
        if (observed === sample && samePlace(place, foreground())) {
            write(key, [visit, ...history.filter(([id]) => id !== channel.channelId)].slice(0, maxHistory));
        }
    }

    function startObservation() {
        if (!enabled() || sampling) return;
        sampling = true;
        void (async () => {
            try {
                while (enabled()) {
                    try { await observe(); } catch { }
                    if (enabled()) await sleep(sampleDelay);
                }
            } catch { }
            finally { sampling = false; }
        })();
    }

    function refresh() {
        if (!enabled()) { observed = undefined; invalidateView(); }
        refreshShortcut();
        startObservation();
    }

    function show(place: Place, query: string, rows: Result[]) {
        const ticket = pending;
        removeView();
        if (pending !== ticket || !samePlace(place, foreground())) return;
        const panel: View = view = { place };
        const current = () => view === panel && samePlace(place, foreground());
        const sections: Section[] = [{
            type: "input", label: "Rechercher un salon fréquent", initial: query, maxLength: maxQuery,
            onSubmit(value) {
                if (!current() || typeof value !== "string" || value.length > maxQuery || unsafeQuery.test(value)) return;
                search(place, value.trim(), panel);
            }
        }];
        for (const channel of rows) {
            const actions: Button[] = [];
            if (openUrl) actions.push({
                label: `Ouvrir · ${channel.label}`,
                onPress() { if (current()) selectChannel(panel, channel, openChannel); }
            });
            actions.push({
                label: openUrl ? "Copier le lien" : `Copier le lien · ${channel.label}`,
                onPress() { if (current()) selectChannel(panel, channel, copyChannelLink); }
            });
            sections.push({ type: "buttons", buttons: actions });
        }
        if (!rows.length) sections.push({ type: "text", text: query ? "Aucun salon ne correspond à la recherche." : "Aucun salon fréquent vérifié." });
        try {
            const page = open({ title, sections, onClose() { if (view === panel) { view = undefined; pending = undefined; } } });
            if (current()) panel.page = page;
            else {
                if (view === panel) view = undefined;
                page.revoke();
            }
        } catch {
            if (view === panel) {
                invalidateView();
                note("Impossible d’afficher les salons fréquents.");
            }
        }
    }

    function run(place: Place, task: (current: () => boolean) => Promise<void>, panel?: View) {
        if (!samePlace(place, foreground()) || (panel && view !== panel)) return;
        const ticket = pending = { place };
        const current = () => pending === ticket && samePlace(place, foreground()) && (!panel || view === panel);
        void task(current).catch(() => {
            if (current()) note("Impossible de vérifier les salons fréquents du compte actif.");
        }).finally(() => { if (pending === ticket) pending = undefined; });
    }

    function search(place: Place, query: string, panel?: View) {
        run(place, async current => {
            const key = searchKey(query);
            const ranked = [...readHistory(read(storagePrefix + place.accountId))].sort((a, b) => b[2] - a[2]);
            const rows: Result[] = [];
            for (let index = 0; index < ranked.length && rows.length < maxResults; index += lookupBatch) {
                if (!current()) return;
                const verified = await Promise.all(ranked.slice(index, index + lookupBatch).map(([channelId, guildId]) =>
                    readChannel(cache, place.accountId, { channelId, guildId })));
                if (!current()) return;
                rows.push(...verified.filter((row): row is Result => row !== undefined && searchKey(row.label).includes(key)));
            }
            if (current()) show(place, query, rows.slice(0, maxResults));
        }, panel);
    }

    function selectChannel(panel: View, channel: Channel, action: (path: string) => void) {
        if (pending) return;
        run(panel.place, async current => {
            const target = await readChannel(cache, panel.place.accountId, channel);
            if (!current()) return;
            if (!target) return note("Ce salon n’est plus accessible depuis le compte actif.");
            const ticket = pending;
            removeView();
            if (pending !== ticket || !samePlace(panel.place, foreground())) return;
            action(`/channels/${target.guildId ?? "@me"}/${target.channelId}`);
        }, panel);
    }

    function openChannel(path: string) {
        try { openUrl?.(`discord://-${path}`); }
        catch { note("Impossible d’ouvrir ce salon dans Discord."); }
    }

    function copyChannelLink(path: string) {
        try { copy(`https://discord.com${path}`); }
        catch { return note("Impossible de copier le lien de ce salon."); }
        note("Lien du salon copié.");
    }

    function browse() {
        const place = foreground();
        if (!place) return note("Active les salons fréquents dans les réglages Midnightcord depuis un compte connecté.");
        if (pending && samePlace(pending.place, place)) return;
        invalidateView();
        search(place, "");
    }

    host.onAccountSwitch(accountId => {
        switched = isSnowflake(accountId) ? accountId : null;
        observed = undefined;
        rejectedShortcut = false;
        invalidateView();
        releaseShortcut();
        refresh();
    });
    host.onUnload(() => { active = false; observed = undefined; invalidateView(); releaseShortcut(); });
    refresh();
    return {
        title, description: openUrl ? "Retrouve les salons les plus consultés et ouvre-les dans Discord."
            : "Retrouve les salons les plus consultés avec le compte actif et copie leur lien.",
        get buttons() { return foreground() ? [{ label: openLabel, onPress: browse }] : []; },
        refresh
    };
}
