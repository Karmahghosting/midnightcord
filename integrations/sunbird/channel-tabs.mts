/*
 * Midnightcord port of ChannelTabs' saved-channel navigation.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { channelTabBookmarksLabel, createChannelTabBookmarks } from "./channel-tab-bookmarks.mts";
import type { ChannelNameFormatter } from "./clean-channel-name.mts";
import { logCacheDocument, logCacheKey } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Channel = { id: string; guild: string | null; };
type Tab = Channel & { pinned: boolean; };
type Place = { account: string; channel: Channel | undefined; };
type Row = { owner: unknown; id: unknown; guild: unknown; kind: unknown; label: unknown; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; title?: string; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type View = { handle?: Page; };
type Menu = { target: string; id: string; channelId?: string; guildId?: string; currentUserId: string | null; };
type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
type Preferences = {
    enabled?: boolean; enableNumberKeySwitching?: boolean; openInNewTabAutoSwitch?: boolean; bookmarksIndependentFromTabs?: boolean;
};

interface Host {
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    settings: { define(schema: {
        channelTabsEnabled: Switch;
        channelTabsNumberSwitching?: Switch;
        channelTabsOpenInNewTabAutoSwitch?: Switch;
        channelTabsBookmarksIndependent?: Switch;
        channelTabsBookmarksOpen?: { type: "button"; title: string; onPress(): void; };
        channelTabsOpen: { type: "button"; title: string; onPress(): void; };
    }): {
        readonly channelTabsEnabled: boolean;
        readonly channelTabsNumberSwitching?: boolean;
        readonly channelTabsOpenInNewTabAutoSwitch?: boolean;
        readonly channelTabsBookmarksIndependent?: boolean;
    }; };
    ui: {
        supportsRevocablePageOnClose?: boolean;
        supportsRevocablePageInput?: boolean;
        currentPlace?(): { channelId?: string | null; guildId?: string | null; currentUserId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        addHeaderButton?(options: Button & { icon: string; }): () => void;
        addShortcut?(options: { key: string; ctrl: true; shift: true; run(): void; }): () => void;
        addMenuAction?(options: { target: "channel"; label: string; visible(context: Menu): boolean; onPress(context: Menu): void; }): () => void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Onglets de salons";
const openLabel = "Ouvrir les onglets de salons";
const maxTabs = 24;
const pageSize = 6;
const prefix = "midnightcord.channel-tabs.v1:";
const unavailable = "Ce salon n’est plus disponible dans le cache du compte actif.";
const unsafeText = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;

function sameChannel(left: Channel | undefined, right: Channel | undefined) {
    return left?.id === right?.id && left?.guild === right?.guild;
}

function readTabs(raw: unknown) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > maxTabs) throw new Error();
    const tabs: Tab[] = [];
    const ids = new Set<string>();
    for (const tab of raw) {
        if (!tab || typeof tab !== "object" || !isSnowflake(tab.id) || ids.has(tab.id)
            || (tab.guild !== null && !isSnowflake(tab.guild)) || typeof tab.pinned !== "boolean") throw new Error();
        tabs.push({ id: tab.id, guild: tab.guild, pinned: tab.pinned });
        ids.add(tab.id);
    }
    return tabs.sort((left, right) => Number(right.pinned) - Number(left.pinned));
}

function visibleChannelsQuery(count: number) {
    // All candidates come from a selected native channel or this account's own saved tabs.
    const binds = Array.from({ length: count }, (_value, index) => {
        const first = 2 + index * 3;
        return "(?" + first + ",?" + (first + 1) + ",?" + (first + 2) + ")";
    }).join(",");
    return "WITH inputs(key,id,guild) AS (VALUES " + binds + `), requested AS (
    SELECT key,id,NULLIF(guild, '') AS guild FROM inputs
), owner AS (
    SELECT CAST(JSON_EXTRACT(${logCacheDocument}, '$.id') AS TEXT) AS id FROM meta WHERE k = 'me' AND id = ?1
), documents AS MATERIALIZED (
    SELECT requested.id, requested.guild, ${logCacheDocument} AS doc
    FROM requested JOIN channels ON channels.k = requested.key
    WHERE EXISTS (SELECT 1 FROM owner) AND (requested.guild IS NULL OR EXISTS (
        SELECT 1 FROM guilds WHERE k IN (requested.guild, SUBSTR('00000000000000000000' || requested.guild, -20))
            AND COALESCE(JSON_TYPE(${logCacheDocument}, '$.deleted'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(${logCacheDocument}, '$.deleted_at'), 'null') = 'null'
            AND COALESCE(JSON_TYPE(${logCacheDocument}, '$.unavailable'), 'null') IN ('null', 'false')
            AND CAST(COALESCE(JSON_EXTRACT(${logCacheDocument}, '$.properties.id'), JSON_EXTRACT(${logCacheDocument}, '$.id'), requested.guild) AS TEXT) = requested.guild
            AND ${logCacheDocument} IS NOT NULL
    ))
), scoped AS (
    SELECT id, guild, JSON_EXTRACT(doc, '$.type') AS kind,
        CASE WHEN JSON_EXTRACT(doc, '$.type') = 1 THEN COALESCE(
            JSON_EXTRACT(doc, '$.recipients[0].global_name'), JSON_EXTRACT(doc, '$.recipients[0].username'))
            ELSE JSON_EXTRACT(doc, '$.name') END AS label
    FROM documents
    WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = id AND JSON_TYPE(doc, '$.type') = 'integer'
        AND ((guild IS NULL AND JSON_EXTRACT(doc, '$.type') IN (1, 3) AND JSON_EXTRACT(doc, '$.guild_id') IS NULL)
            OR (guild IS NOT NULL AND JSON_EXTRACT(doc, '$.type') IN (0, 5, 10, 11, 15, 16)
                AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = guild)))
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(doc, '$.thread_metadata.archived'), 'false') = 'false'
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
)
SELECT id AS owner, NULL AS id, NULL AS guild, NULL AS kind, NULL AS label FROM owner
UNION ALL SELECT NULL, id, guild, kind, CASE WHEN typeof(label) = 'text' AND LENGTH(label) <= 100 THEN label END FROM scoped`;
}

function channelLabel(row: Row, id: string, format?: ChannelNameFormatter) {
    const name = typeof row.label === "string" && row.label.length <= 200 && !unsafeText.test(row.label) ? row.label.trim() : "";
    if (name) return row.guild ? "#" + (typeof row.kind === "number" && format ? format(name, row.kind) : name) : name;
    return (row.kind === 1 ? "Message privé" : row.kind === 3 ? "Groupe privé" : "Salon") + " · " + id.slice(-6);
}

export function registerChannelTabs(host: Host, defaults: Preferences = {}, formatName?: ChannelNameFormatter) {
    const { ui, stores, storage } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.openUrl !== "function" || typeof stores?.sql !== "function" || typeof storage?.get !== "function"
        || typeof storage.set !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const getPlace = ui.currentPlace.bind(ui);
    const openPage = ui.openRevocablePage.bind(ui);
    const navigateTo = ui.openUrl.bind(ui);
    const write = storage.set.bind(storage);
    const read = storage.get.bind(storage);
    const sql = stores.sql.bind(stores);
    const addHeader = ui.addHeaderButton?.bind(ui);
    const addShortcut = ui.addShortcut?.bind(ui);
    let active = true;
    let trackedAccount: string | null | undefined;
    let view: View | undefined;
    let work: object | undefined;
    let header: (() => void) | undefined;
    let bookmarks: ReturnType<typeof createChannelTabBookmarks> | undefined;
    const shortcuts: (() => void)[] = [];
    const settings = host.settings.define({
        channelTabsEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: refresh },
        ...(addShortcut && { channelTabsNumberSwitching: {
            type: "switch", title: "Basculer avec Ctrl+Maj+1 à 9", default: defaults.enableNumberKeySwitching === true, onChange: refresh
        } }),
        ...(ui.addMenuAction && { channelTabsOpenInNewTabAutoSwitch: {
            type: "switch", title: "Basculer vers le nouvel onglet du menu de salon", default: defaults.openInNewTabAutoSwitch !== false
        } }),
        ...(ui.supportsRevocablePageInput === true && {
            channelTabsBookmarksIndependent: {
                type: "switch" as const, title: "Ouvrir les favoris sans modifier les onglets", default: defaults.bookmarksIndependentFromTabs !== false,
                onChange() { bookmarks?.close(); }
            },
            channelTabsBookmarksOpen: { type: "button" as const, title: channelTabBookmarksLabel, onPress: browseBookmarks }
        }),
        channelTabsOpen: { type: "button", title: openLabel, onPress: browse }
    });

    function foreground(): Place | undefined {
        if (!active || settings.channelTabsEnabled !== true) return;
        try {
            const { currentUserId, channelId, guildId } = getPlace();
            if (!isSnowflake(currentUserId) || (trackedAccount !== undefined && trackedAccount !== currentUserId)) return;
            const channel = isSnowflake(channelId) && (guildId == null || isSnowflake(guildId)) ? { id: channelId, guild: guildId ?? null } : undefined;
            return { account: currentUserId, channel };
        } catch { }
    }

    function samePlace(place: Place) {
        const here = foreground();
        return here?.account === place.account && sameChannel(here.channel, place.channel);
    }

    function note(text: string) { try { ui.toast?.(text); } catch { } }

    function revoke() {
        const old = view;
        view = undefined;
        try { old?.handle?.revoke(); } catch { }
    }

    function invalidate() { work = undefined; revoke(); bookmarks?.close(); }

    function removeShortcuts() {
        for (const remove of shortcuts.splice(0)) { try { remove(); } catch { } }
    }

    function removeControls() {
        const old = header;
        header = undefined;
        try { old?.(); } catch { }
        removeShortcuts();
    }

    function refresh() {
        if (!active || !settings.channelTabsEnabled) { invalidate(); removeControls(); return; }
        if (!header && addHeader) {
            try { header = addHeader({ label: openLabel, icon: "res://ic_mana_panel_open", onPress: browse }); } catch { }
        }
        if (!addShortcut || !settings.channelTabsNumberSwitching) removeShortcuts();
        else if (shortcuts.length === 0) {
            for (let index = 0; index < 9; index++) {
                try { shortcuts.push(addShortcut({ key: String(index + 1), ctrl: true, shift: true, run() { shortcut(index); } })); } catch { }
            }
        }
    }

    function run(place: Place, callback: (valid: () => boolean) => Promise<void>, panel?: View) {
        if (work || !samePlace(place) || (panel && view !== panel)) return;
        const ticket = work = {};
        const valid = () => work === ticket && samePlace(place) && (!panel || view === panel);
        void callback(valid).catch(() => {
            if (valid()) note("Impossible de vérifier ou d’enregistrer les onglets de salons.");
        }).finally(() => { if (work === ticket) work = undefined; });
    }

    async function labels(account: string, channels: Channel[]) {
        const keys = channels.flatMap(({ id, guild }) => [logCacheKey(guild ?? "0", id), id, guild ?? ""]);
        const rows = await sql<Row>(visibleChannelsQuery(channels.length), account, ...keys);
        if (!Array.isArray(rows) || rows[0]?.owner !== account || rows[0].id !== null || rows.length > channels.length + 1) throw new Error();
        const result = new Map<string, string>();
        for (const row of rows.slice(1)) {
            const matched = channels.find(channel => row.id === channel.id && row.guild === channel.guild);
            if (!matched || row.owner !== null || typeof row.kind !== "number" || result.has(matched.id)) throw new Error();
            result.set(matched.id, channelLabel(row, matched.id, formatName));
        }
        return result;
    }

    function loadTabs(place: Place) { return readTabs(read(prefix + place.account)); }

    function saveTabs(place: Place, tabs: Tab[]) { write(prefix + place.account, tabs); }

    function navigate(channel: Channel) {
        navigateTo("discord://-/channels/" + (channel.guild ?? "@me") + "/" + channel.id);
        invalidate();
    }

    function select(place: Place, tab: Tab, panel?: View) {
        run(place, async valid => {
            const names = await labels(place.account, [tab]);
            if (!valid()) return;
            if (!names.has(tab.id)) return note(unavailable);
            navigate(tab);
        }, panel);
    }

    function shortcut(index: number) {
        const place = foreground();
        if (!place || !settings.channelTabsNumberSwitching || work) return;
        try {
            const tab = loadTabs(place)[index];
            if (tab && !sameChannel(tab, place.channel)) select(place, tab);
        } catch { note("Impossible de lire les onglets de salons."); }
    }

    async function showList(place: Place, tabs: Tab[], offset: number, valid: () => boolean) {
        const start = Math.min(offset, Math.max(0, Math.ceil(tabs.length / pageSize) - 1) * pageSize);
        const shown = tabs.slice(start, start + pageSize);
        const names = shown.length ? await labels(place.account, shown) : new Map<string, string>();
        if (valid()) show(place, tabs, names, start);
    }

    function add(place: Place, channel: Channel, switchTo: boolean, panel?: View) {
        run(place, async valid => {
            const names = await labels(place.account, [channel]);
            if (!valid()) return;
            if (!names.has(channel.id)) return note(unavailable);
            const tabs = loadTabs(place);
            const old = tabs.find(tab => tab.id === channel.id);
            if (old && !sameChannel(old, channel)) return note(unavailable);
            if (!old) {
                if (tabs.length >= maxTabs) return note("Ferme un onglet avant d’en ajouter un autre (24 maximum).");
                tabs.push({ ...channel, pinned: false });
                saveTabs(place, tabs);
                if (!panel) revoke();
            }
            if (switchTo && !sameChannel(channel, place.channel)) return navigate(channel);
            if (panel) await showList(place, tabs, Math.floor(tabs.findIndex(tab => tab.id === channel.id) / pageSize) * pageSize, valid);
            else note(old ? "Ce salon est déjà dans tes onglets." : "Salon ajouté aux onglets.");
        }, panel);
    }

    function browse() {
        const place = foreground();
        if (!place || work) return;
        bookmarks?.close();
        run(place, async valid => showList(place, loadTabs(place), 0, valid));
    }

    function browseBookmarks() {
        if (!bookmarks || !foreground() || work) return;
        revoke();
        bookmarks.browse();
    }

    function show(place: Place, tabs: Tab[], names: Map<string, string>, offset: number, managed?: Tab) {
        if (!samePlace(place)) return;
        revoke();
        const opened: View = view = {};
        const valid = () => view === opened && samePlace(place);
        const action = (label: string, onPress: () => void): Button => ({
            label, onPress() { if (view === opened && !samePlace(place)) invalidate(); if (valid() && !work) onPress(); }
        });
        const showOther = (start: number) => run(place, async current => showList(place, tabs, start, current), opened);
        const sections: Section[] = [];
        if (managed) {
            const index = tabs.indexOf(managed);
            const label = names.get(managed.id) ?? "Salon indisponible";
            const change = (next: Tab[]) => run(place, async current => {
                if (!current()) return;
                saveTabs(place, next);
                await showList(place, next, offset, current);
            }, opened);
            function move(other: number) {
                const ordered = [...tabs];
                [ordered[index], ordered[other]] = [ordered[other], ordered[index]];
                change(ordered);
            }
            const controls = [action(managed.pinned ? "Désépingler" : "Épingler", () => change(tabs
                .map(tab => tab === managed ? { ...tab, pinned: !tab.pinned } : tab)
                .sort((left, right) => Number(right.pinned) - Number(left.pinned))))];
            if (index > 0 && tabs[index - 1].pinned === managed.pinned) controls.push(action("Déplacer avant", () => move(index - 1)));
            if (index + 1 < tabs.length && tabs[index + 1].pinned === managed.pinned) controls.push(action("Déplacer après", () => move(index + 1)));
            controls.push(action("Fermer cet onglet", () => change(tabs.filter(tab => tab !== managed))),
                action("Retour aux onglets", () => showOther(offset)));
            sections.push({ type: "buttons", title: label, buttons: controls });
        } else {
            const channel = place.channel;
            if (bookmarks) sections.push({
                type: "buttons", buttons: [action(channelTabBookmarksLabel, browseBookmarks)]
            });
            if (channel && !tabs.some(tab => sameChannel(tab, channel))) sections.push({
                type: "buttons", buttons: [action("Ajouter le salon ouvert", () => add(place, channel, false, opened))]
            });
            for (const tab of tabs.slice(offset, offset + pageSize)) {
                const name = names.get(tab.id);
                const label = (name ?? "Salon indisponible") + (sameChannel(tab, channel) ? " · salon actif" : "") + (tab.pinned ? " · épinglé" : "");
                const buttons = [action("Gérer", () => show(place, tabs, names, offset, tab))];
                if (name && !sameChannel(tab, channel)) buttons.unshift(action("Ouvrir", () => select(place, tab, opened)));
                sections.push({ type: "buttons", title: label, buttons });
            }
            if (tabs.length === 0) sections.push({ type: "text", text: "Aucun onglet enregistré." });
            const controls: Button[] = [];
            if (offset > 0) controls.push(action("Précédente", () => showOther(offset - pageSize)));
            if (offset + pageSize < tabs.length) controls.push(action("Suivante", () => showOther(offset + pageSize)));
            if (controls.length) sections.push({ type: "buttons", buttons: controls });
        }
        try {
            const handle = openPage({ title, sections, onClose() { if (view === opened) invalidate(); } });
            if (valid()) opened.handle = handle;
            else handle.revoke();
        } catch { if (valid()) { invalidate(); note("Impossible d’afficher les onglets de salons."); } }
    }

    function menuSelection(context: Menu) {
        const place = foreground();
        if (!place?.channel || context.target !== "channel" || !isSnowflake(context.id) || context.channelId !== context.id
            || context.currentUserId !== place.account || (context.guildId != null && place.channel.guild !== context.guildId)
            || (!place.channel.guild && place.channel.id !== context.id)) return;
        return { place, channel: { id: context.id, guild: place.channel.guild } };
    }

    const removeMenu = ui.addMenuAction?.({
        target: "channel", label: "Ouvrir dans un nouvel onglet", visible: context => menuSelection(context) !== undefined,
        onPress(context) {
            const selected = menuSelection(context);
            if (selected) add(selected.place, selected.channel, settings.channelTabsOpenInNewTabAutoSwitch === true);
        }
    });
    if (ui.supportsRevocablePageInput === true) bookmarks = createChannelTabBookmarks({
        foreground, samePlace, labels, read, write, open: openPage, note,
        navigate(place, channel) {
            if (settings.channelTabsBookmarksIndependent === false) add(place, channel, true);
            else if (!sameChannel(place.channel, channel)) navigate(channel);
        }
    });
    host.onAccountSwitch(account => { trackedAccount = account; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); removeControls(); try { removeMenu?.(); } catch { } });
    return { title, description: "Épingle et retrouve les salons que tu as choisis dans Discord.",
        get buttons() {
            return foreground() ? [{ label: openLabel, onPress: browse },
                ...(bookmarks ? [{ label: channelTabBookmarksLabel, onPress: browseBookmarks }] : [])] : [];
        },
        refresh
    };
}
