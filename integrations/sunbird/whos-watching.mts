/*
 * Midnightcord port of WhosWatching by Fres and thororen.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { logCacheDocument, type MessageLogStores } from "./message-log-cache-scope.mts";
import { safeProfileName } from "./save-profile-fields.mts";

type Stream = { stream_key?: string; viewer_ids?: unknown; };
type Snapshot = { owner: string; key: string; viewers: string[]; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Panel = { revoke(): void; };
type Ticket = { page?: Panel; offset: number; };
type Section = { type: "text"; text: string; } | { type: "image"; url: string; width: number; height: number; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Header = (() => void) & { update?(patch: { label: string; }): void; };
interface Host {
    gateway?: { ready?: unknown; streamCreate?: unknown; streamUpdate?: unknown; streamDelete?: unknown; };
    hook?(signal: unknown, handler: { after(payload: Stream, ok: boolean): void; }): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    discord?: { foregroundUser?(): string | null; };
    stores?: MessageLogStores;
    settings: { define(schema: {
        whosWatchingEnabled: Switch;
        whosWatchingShowPanel: Switch;
        whosWatchingHoverNames?: Switch;
        whosWatchingOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly whosWatchingEnabled: boolean; readonly whosWatchingShowPanel: boolean; readonly whosWatchingHoverNames?: boolean; }; };
    ui: {
        currentPlace?(): { currentUserId?: string | null; };
        supportsRevocablePageOnClose?: true;
        supportsPageImages?: true;
        openUrl?(url: string): void;
        addHeaderButton?(options: { label: string; icon: string; onPress(ctx?: { currentUserId?: string | null; }): void; }): Header;
        openRevocablePage?(options: {
            title: string; sections: Section[]; onClose(): void;
        }): Panel;
        toast?(text: string): void;
    };
}

const title = "Qui regarde mon stream ?";
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12Q12 -3 22 12Q12 27 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
const maximum = 100;
const tooltipLimit = 4;
const pageSize = 8;

function owned(key: unknown, account: string): key is string {
    if (typeof key !== "string" || key.length > 70) return false;
    const parts = key.split(":");
    return parts.at(-1) === account && parts.slice(1).every(isSnowflake)
        && ((parts.length === 4 && parts[0] === "guild") || (parts.length === 3 && parts[0] === "call"));
}

// Only look up IDs Discord just reported as viewers of the foreground user's own stream.
async function names(stores: MessageLogStores, current: Snapshot) {
    const result = new Map<string, { name: string; avatar?: string; }>();
    if (!current.viewers.length) return result;
    const keys = current.viewers.map(id => id.padStart(20, "0"));
    const rows = await stores.sql<{ id: string; name: unknown; avatar?: unknown; }>(`WITH owner AS (
        SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
    ), viewers AS (
        SELECT k, ${logCacheDocument} AS doc FROM users WHERE k IN (${keys.map(() => "?").join(",")})
    )
    SELECT JSON_EXTRACT(doc, '$.id') AS id,
        JSON_EXTRACT(doc,'$.avatar') AS avatar,
        COALESCE(JSON_EXTRACT(doc,'$.global_name'), JSON_EXTRACT(doc,'$.username')) AS name
    FROM viewers WHERE (SELECT JSON_EXTRACT(doc, '$.id') FROM owner) = ?
        AND JSON_TYPE(doc, '$.id') = 'text'
        AND k = SUBSTR('00000000000000000000' || JSON_EXTRACT(doc, '$.id'), -20)
        AND COALESCE(JSON_TYPE(doc,'$.deleted'),'null') IN ('false','null')
        AND COALESCE(JSON_TYPE(doc,'$.redacted'),'null') IN ('false','null')`, ...keys, current.owner);
    for (const { id, name, avatar } of rows) {
        if (typeof name !== "string" || !current.viewers.includes(id) || name.length > 100) continue;
        const clean = name.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, " ").trim();
        if (clean) result.set(id, { name: clean, avatar: typeof avatar === "string" && /^(?:a_)?[a-f0-9]{32}$/.test(avatar) ? avatar : undefined });
    }
    return result;
}

export function registerWhosWatching(host: Host, defaults: { enabled?: boolean; showPanel?: boolean; } = {}) {
    const { gateway, ui, stores } = host;
    if (gateway?.streamCreate == null || gateway.streamUpdate == null || gateway.streamDelete == null
        || !host.hook || !host.onAccountSwitch || !host.onUnload || !host.discord?.foregroundUser
        || !ui.currentPlace || !ui.openRevocablePage || !ui.supportsRevocablePageOnClose) return;
    const open = ui.openRevocablePage.bind(ui);
    let active = true;
    let selected: string | null | undefined;
    let snapshot: Snapshot | undefined;
    let handle: Header | undefined;
    let ticket: Ticket | undefined;
    const settings = host.settings.define({
        whosWatchingEnabled: { type: "switch", title: "Activer WhosWatching", default: defaults.enabled === true, onChange: refresh },
        whosWatchingShowPanel: { type: "switch", title: "Afficher le nombre de spectateurs dans l’en-tête", default: defaults.showPanel !== false, onChange: refresh },
        ...(stores?.sql && ui.addHeaderButton && { whosWatchingHoverNames: {
            type: "switch" as const, title: "Afficher les noms des spectateurs au survol du bouton de l’en-tête", default: false, onChange: refresh
        } }),
        whosWatchingOpen: { type: "button", title, onPress: () => { void show(); } }
    });

    function owner() {
        if (!active || !settings.whosWatchingEnabled) return;
        try {
            const id = host.discord?.foregroundUser?.();
            if (isSnowflake(id) && ui.currentPlace?.().currentUserId === id && (selected === undefined || selected === id)) return id;
        } catch { }
    }
    function close() {
        const old = ticket;
        ticket = undefined;
        try { old?.page?.revoke(); } catch { }
    }

    // The Windows toolbar renders the button label as its native tooltip.
    // Names are local and optional because that tooltip may appear on a shared screen.
    async function updateTooltip(button: Header, current: Snapshot, heading: string) {
        if (!button.update || !stores?.sql || !settings.whosWatchingHoverNames || !current.viewers.length) return;
        const ids = current.viewers.slice(0, tooltipLimit);
        const labels = await names(stores, { ...current, viewers: ids });
        if (handle !== button || snapshot !== current || owner() !== current.owner || !settings.whosWatchingHoverNames) return;
        const visible: string[] = [];
        for (const id of ids) {
            const name = safeProfileName(labels.get(id)?.name);
            if (name) visible.push(Array.from(name).slice(0, 30).join(""));
        }
        if (!visible.length) return;
        const more = current.viewers.length - visible.length;
        button.update({ label: heading + " · " + visible.join(", ") + (more ? " +" + more : "") });
    }

    function render() {
        const remove = handle;
        handle = undefined;
        try { remove?.(); } catch { }
        const current = snapshot;
        if (!current || owner() !== current.owner || !settings.whosWatchingShowPanel) return;
        try {
            const label = title + " (" + current.viewers.length + ")";
            const button = ui.addHeaderButton?.({
                icon, label,
                onPress(context) {
                    if (button && handle === button && (context?.currentUserId == null || context.currentUserId === current.owner))
                        void show();
                }
            });
            handle = button;
            if (button) void updateTooltip(button, current, label).catch(() => { /* Keep the count on a cache miss. */ });
        } catch { }
    }
    function reset() {
        snapshot = undefined;
        close();
        render();
    }
    function refresh() {
        if (!active || !settings.whosWatchingEnabled) reset();
        else render();
    }
    async function show(offset = 0) {
        if (!active) return;
        const current = snapshot;
        if (!current || current.owner !== owner()) return ui.toast?.("Aucune liste de spectateurs reçue pour ton stream.");
        close();
        const total = current.viewers.length;
        offset = Math.min(offset, Math.max(0, Math.floor((total - 1) / pageSize) * pageSize));
        const viewers = current.viewers.slice(offset, offset + pageSize);
        const view: Ticket = ticket = { offset };
        const valid = () => ticket === view && snapshot === current && current.owner === owner();
        const labels = stores?.sql ? await names(stores, { ...current, viewers }).catch(() => undefined) : undefined;
        if (!valid()) return;
        const sections: Section[] = [];
        if (!total) sections.push({ type: "text", text: "Personne ne regarde ton stream pour le moment." });
        for (const id of viewers) {
            const profile = labels?.get(id);
            if (ui.supportsPageImages && profile?.avatar) sections.push({
                type: "image", url: `https://cdn.discordapp.com/avatars/${id}/${profile.avatar}.png?size=64`, width: 40, height: 40
            });
            const label = profile ? profile.name + " · " + id : id;
            if (ui.openUrl) sections.push({ type: "buttons", buttons: [{ label, onPress() {
                if (!valid()) return;
                close();
                try { ui.openUrl?.("discord://-/users/" + id); } catch { ui.toast?.("Impossible d’ouvrir ce profil."); }
            } }] });
            else sections.push({ type: "text", text: label });
        }
        if (total > pageSize) sections.push({ type: "buttons", buttons: [
            ...(offset ? [{ label: "Précédents", onPress() { if (valid()) void show(offset - pageSize); } }] : []),
            ...(offset + pageSize < total ? [{ label: "Suivants", onPress() { if (valid()) void show(offset + pageSize); } }] : [])
        ] });
        try {
            const page = open({
                title: title + " (" + total + ")", sections,
                onClose() { if (ticket === view) ticket = undefined; }
            });
            if (valid()) view.page = page;
            else page.revoke();
        } catch {
            if (valid()) { close(); ui.toast?.("Impossible d’afficher les spectateurs."); }
        }
    }

    function receive(event: Stream, ok: boolean) {
        const account = owner();
        if (!ok || !account || !owned(event?.stream_key, account)) return;
        const ids = event.viewer_ids;
        if (!Array.isArray(ids) || ids.length > maximum || !ids.every(isSnowflake)) return reset();
        const viewers = Array.from(new Set<string>(ids)).filter(id => id !== account).sort();
        if (snapshot?.key === event.stream_key && viewers.join(",") === snapshot.viewers.join(",")) return;
        const reopen = snapshot?.key === event.stream_key ? ticket?.offset : undefined;
        close();
        snapshot = { owner: account, key: event.stream_key, viewers };
        render();
        if (reopen !== undefined) void show(reopen);
    }
    host.hook(gateway.streamCreate, { after: receive });
    host.hook(gateway.streamUpdate, { after: receive });
    host.hook(gateway.streamDelete, { after(event, ok) {
        if (ok && snapshot && event?.stream_key === snapshot.key) reset();
    } });
    if (gateway.ready != null) host.hook(gateway.ready, { after(_, ok) { if (ok) reset(); } });
    host.onAccountSwitch(id => { selected = id; reset(); });
    host.onUnload(() => { active = false; reset(); });
    return { title: "WhosWatching", description: "Consulte les spectateurs signalés par Discord pour ton propre stream.",
        buttons: [{ label: title, onPress: () => { void show(); } }], refresh };
}
