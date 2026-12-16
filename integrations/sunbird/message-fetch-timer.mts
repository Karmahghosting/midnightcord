/*
 * Midnightcord port of MessageFetchTimer's message history timing.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isMessageFetchTimerColor, isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
type Place = { currentUserId?: string | null; channelId?: string | null; };
type RequestMetadata = { method: string; path: string; };
type ResponseMetadata = RequestMetadata & { status: number; transportStatus?: number; transportDurationMs?: number; };
type Filter = { method: "GET"; pathPrefix: "/channels/"; pathSuffix: "/messages"; };
type Remove = () => void;
type Button = Remove & { update(patch: { tint: number; }): void; };

interface Host {
    platform?: string;
    discord?: {
        onRequest?(filter: Filter, observer: (request: RequestMetadata) => void): Remove;
        onResponse?(filter: Filter, observer: (response: ResponseMetadata) => void): Remove;
    };
    settings: { define(schema: {
        messageFetchTimerEnabled: Switch;
        messageFetchTimerShowIcon: Switch;
        messageFetchTimerShowMs: Switch;
        messageFetchTimerIconColor: { type: "text"; title: string; default: string; onChange(): void; };
        messageFetchTimerShow: { type: "button"; title: string; onPress(): void; };
    }): {
        readonly messageFetchTimerEnabled: boolean;
        readonly messageFetchTimerShowIcon: boolean;
        readonly messageFetchTimerShowMs: boolean;
        readonly messageFetchTimerIconColor: string;
    }; };
    ui: {
        currentPlace?(): Place;
        toast?(text: string): void;
        addComposerButton?(options: { label: string; icon: string; tint: number; onPress(place: Place): void; }): Button;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: Remove): void;
}

type Preferences = { enabled?: boolean; showIcon?: boolean; showMs?: boolean; iconColor?: string; };
type Started = { generation: object; account: string; at: number; };
type Pending = { remaining: number; paths: Map<string, number>; started?: Started; };

const label = "Temps de réponse réseau des messages";
const clockIcon = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16Zm-1 2v7l5.5 3.2 1-1.7L13 12V6h-2Z"/></svg>';
const history: Filter = { method: "GET", pathPrefix: "/channels/", pathSuffix: "/messages" };
const maxPending = 128;
const maxSamples = 32;
const defaultColor = "#00d166";
const messagesPath = /^\/channels\/(\d{17,20})\/messages(?:\?(?:limit|before|after|around)=\d{1,20}(?:&(?:limit|before|after|around)=\d{1,20}){0,3})?$/u;

function historyRoute(metadata: RequestMetadata) {
    if (typeof metadata.method !== "string" || metadata.method.toUpperCase() !== history.method
        || typeof metadata.path !== "string" || metadata.path.length > 160) return;
    const match = messagesPath.exec(metadata.path);
    if (match?.[0] === metadata.path && isSnowflake(match[1])) return { channel: match[1], path: match[0] };
}

function hexColor(value: unknown) {
    return typeof value === "string" && isMessageFetchTimerColor(value) ? value : defaultColor;
}

function tint(value: unknown) {
    const hex = hexColor(value).slice(1);
    return 0xff000000 + Number.parseInt(hex.length === 3 ? hex.replace(/./g, "$&$&") : hex, 16);
}

export function registerMessageFetchTimer(host: Host, defaults: Preferences = {}, now = Date.now) {
    const { discord, ui } = host;
    if ((host.platform !== undefined && host.platform !== "windows") || typeof ui.currentPlace !== "function"
        || typeof ui.toast !== "function" || typeof discord?.onRequest !== "function" || typeof discord.onResponse !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;

    const currentPlace = ui.currentPlace.bind(ui);
    const toast = ui.toast.bind(ui);
    const onRequest = discord.onRequest.bind(discord);
    const onResponse = discord.onResponse.bind(discord);
    let active = true;
    let owner: string | null | undefined;
    let generation = {};
    let listening: object | undefined;
    let removeHooks: Remove | undefined;
    let button: Button | undefined;
    let saturated = false;
    const pending = new Map<string, Pending>();
    const measured = new Map<string, { account: string; duration: number; }>();
    const settings = host.settings.define({
        messageFetchTimerEnabled: { type: "switch", title: "Mesurer la réponse réseau des messages", default: defaults.enabled === true, onChange: refresh },
        messageFetchTimerShowIcon: { type: "switch", title: "Afficher le bouton dans le composeur", default: defaults.showIcon !== false, onChange: refresh },
        messageFetchTimerShowMs: { type: "switch", title: "Afficher les millisecondes", default: defaults.showMs !== false },
        messageFetchTimerIconColor: { type: "text", title: "Couleur de l’icône (#RGB ou #RRGGBB)", default: hexColor(defaults.iconColor), onChange: refresh },
        messageFetchTimerShow: { type: "button", title: "Voir la dernière mesure du salon", onPress() { show(); } }
    });

    function foreground() {
        try {
            const { currentUserId: account, channelId: channel } = currentPlace();
            if (typeof account === "string" && isSnowflake(account) && (owner === undefined || owner === account)
                && typeof channel === "string" && isSnowflake(channel)) return { account, channel };
        } catch { }
    }

    function invalidateMeasurements() {
        generation = {};
        measured.clear();
    }

    function show(context?: Place) {
        if (!active || !listening || settings.messageFetchTimerEnabled !== true) return;
        const place = foreground();
        if (!place || (context?.currentUserId != null && context.currentUserId !== place.account)
            || (context?.channelId != null && context.channelId !== place.channel)) return;
        const result = measured.get(place.channel);
        if (result?.account !== place.account) return toast("Aucune mesure réseau disponible pour ce salon.");
        const { duration } = result;
        const seconds = Math.round(duration / 1000);
        const formatted = settings.messageFetchTimerShowMs === true ? Math.round(duration) + " ms" : seconds ? seconds + " s" : "< 1 s";
        toast("Réponse réseau des messages · " + formatted);
    }

    function start(metadata: RequestMetadata) {
        const route = historyRoute(metadata);
        if (!route || saturated) return;
        const { channel, path } = route;
        const previous = pending.get(channel);
        if ((!previous && pending.size >= maxPending) || (previous && previous.remaining >= maxPending)) {
            // An untracked request could answer later and be mistaken for another request.
            saturated = true;
            pending.clear();
            return;
        }
        if (previous) {
            previous.remaining++;
            previous.paths.set(path, (previous.paths.get(path) ?? 0) + 1);
            previous.started = undefined;
            return;
        }
        const place = foreground();
        pending.set(channel, {
            remaining: 1,
            paths: new Map([[path, 1]]),
            ...(place?.channel === channel && { started: { generation, account: place.account, at: now() } })
        });
    }

    function complete(metadata: ResponseMetadata) {
        const route = historyRoute(metadata);
        if (!route || saturated) return;
        const { channel, path } = route;
        const entry = pending.get(channel);
        const pathCount = entry?.paths.get(path);
        if (!entry || !pathCount) return;
        if (pathCount === 1) entry.paths.delete(path);
        else entry.paths.set(path, pathCount - 1);
        if (--entry.remaining > 0) return;
        pending.delete(channel);
        const started = entry.started;
        const transport = metadata.transportStatus !== undefined || metadata.transportDurationMs !== undefined;
        const status = transport ? metadata.transportStatus : metadata.status;
        if (!started || started.generation !== generation || typeof status !== "number"
            || !Number.isInteger(status) || status < 200 || status >= 300) return;
        const place = foreground();
        if (place?.channel !== channel || place.account !== started.account) return;
        const elapsed = transport ? metadata.transportDurationMs : now() - started.at;
        if (typeof elapsed !== "number" || !Number.isFinite(elapsed) || elapsed < 0) return;
        measured.delete(channel);
        measured.set(channel, { account: place.account, duration: elapsed });
        if (measured.size > maxSamples) {
            const oldest = measured.keys().next().value;
            if (oldest !== undefined) measured.delete(oldest);
        }
    }

    function removeButton() {
        const previous = button;
        button = undefined;
        try { previous?.(); } catch { }
    }

    function release() {
        listening = undefined;
        const previous = removeHooks;
        removeHooks = undefined;
        pending.clear();
        saturated = false;
        invalidateMeasurements();
        removeButton();
        try { previous?.(); } catch { }
    }

    function refresh() {
        if (!active || settings.messageFetchTimerEnabled !== true) return release();
        if (!listening) {
            const ticket = {};
            const current = () => listening === ticket && active && settings.messageFetchTimerEnabled === true;
            let stopResponse: Remove | undefined;
            try {
                stopResponse = onResponse(history, metadata => { if (current()) complete(metadata); });
                const stopRequest = onRequest(history, metadata => { if (current()) start(metadata); });
                removeHooks = () => { try { stopRequest(); } finally { stopResponse?.(); } };
                listening = ticket;
            } catch {
                try { stopResponse?.(); } catch { }
                return;
            }
        }
        if (settings.messageFetchTimerShowIcon !== true || typeof ui.addComposerButton !== "function") return removeButton();
        const color = tint(settings.messageFetchTimerIconColor);
        try {
            if (button) button.update({ tint: color });
            else {
                const mounted = ui.addComposerButton({
                    label, icon: clockIcon, tint: color, onPress(context) { if (button === mounted) show(context); }
                });
                button = mounted;
            }
        } catch { removeButton(); }
    }

    host.onAccountSwitch(accountId => {
        owner = isSnowflake(accountId) ? accountId : null;
        invalidateMeasurements();
    });
    host.onUnload(() => { active = false; release(); });
    return { title: "MessageFetchTimer", description: "Mesure le temps de réponse réseau des messages du salon actif.", refresh };
}
