/*
 * Midnightcord port of PrivacyShield's message notification suppression.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import type { IslandVoice } from "./dynamic-islande.mts";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Settings = { privacyShieldEnabled: boolean; privacyShieldHideNotificationPreviews: boolean; };
type Dismiss = () => void;
type NotifyOptions = {
    title: string;
    body?: string;
    durationMs?: number;
    onPress?(): void;
};
type Ui = {
    currentPlace?(): { currentUserId?: string | null; };
    notify?(options: NotifyOptions): Dismiss;
    toast?(message: string): void;
};
type Gateway = { voiceStateUpdate?: unknown; voiceStateUpdateBatch?: unknown; ready?: unknown; };
type Stream = { account: string; session: string; };

interface Host<NativeUi> {
    platform?: string;
    ui: NativeUi;
    gateway?: Gateway;
    hook?(signal: unknown, handler: { after(payload: unknown, ok: boolean): void; }): void;
    settings: { define(schema: Record<keyof Settings, Switch>): Readonly<Settings>; };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const ignore = () => {};
const maxManagedBanners = 128;
const maxVoiceBatch = 128;
const title = "PrivacyShield";

function record(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function sessionId(value: unknown): value is string {
    return typeof value === "string" && value.length <= 128 && /^[!-~]+(?![\s\S])/u.test(value);
}

function fullVoiceState(row: Record<string, unknown>) {
    // The full voice state may omit self_stream when Go Live ends.
    return [row.deaf, row.mute, row.self_deaf, row.self_mute].every(value => typeof value === "boolean");
}

export function registerPrivacyShield<NativeUi extends Ui>(host: Host<NativeUi>, preferences: {
    enabled?: boolean; hideNotificationPreviews?: boolean;
} = {}, island?: { observeVoice(event?: IslandVoice): void; observeNotification(title?: string): void; }) {
    const { gateway, ui } = host;
    if (host.platform !== "windows" || gateway?.voiceStateUpdate == null || typeof host.hook !== "function"
        || typeof ui.currentPlace !== "function" || typeof ui.notify !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const hook = host.hook.bind(host);
    const where = ui.currentPlace.bind(ui);
    const notify = ui.notify.bind(ui);
    const banners = new Set<Dismiss>();
    let active = true;
    let selectedAccount: string | null | undefined;
    let stream: Stream | undefined;
    const sharingListeners = new Set<(account?: string) => void>();
    function setStream(next?: Stream) {
        const previous = stream?.account;
        stream = next;
        if (previous !== next?.account) {
            for (const listener of sharingListeners) listener(next?.account);
        }
    }
    let masked = false;
    let suppressed = 0;
    let settings: Readonly<Settings> | undefined;

    function foreground() {
        if (!active) return;
        try {
            const account = where().currentUserId;
            if (isSnowflake(account) && (selectedAccount === undefined || selectedAccount === account)) return account;
        } catch { }
    }

    function clearBanners() {
        for (const dismiss of banners) dismiss();
    }

    function update(report = false) {
        const account = foreground();
        const hide = stream !== undefined && stream.account === account
            && settings?.privacyShieldEnabled === true && settings?.privacyShieldHideNotificationPreviews === true;
        if (hide === masked) return;
        masked = hide;
        if (hide) {
            clearBanners();
            island?.observeNotification();
        } else {
            const count = suppressed;
            suppressed = 0;
            if (report && count) {
                try {
                    ui.toast?.(count === 1 ? "Une notification de message Midnightcord a été masquée pendant le partage."
                        : count + " notifications de messages Midnightcord ont été masquées pendant le partage.");
                } catch { }
            }
        }
    }

    function observe(account: string, row: Record<string, unknown>) {
        if (row.user_id !== account) return;
        const { channel_id: channel, session_id: session, self_stream: sharing } = row;
        if ((channel !== null && !isSnowflake(channel)) || !sessionId(session)
            || (sharing !== undefined && typeof sharing !== "boolean")) return;
        island?.observeVoice({
            account, channel, session,
            muted: typeof row.self_mute === "boolean" ? row.self_mute : undefined,
            deafened: typeof row.self_deaf === "boolean" ? row.self_deaf : undefined,
            sharing: sharing === true ? true : sharing === false || fullVoiceState(row) ? false : undefined
        });
        const previous = stream?.account === account ? stream : undefined;
        if (channel === null) {
            if (previous?.session !== session) return;
        } else if (sharing === true) {
            setStream({ account, session });
            update();
            return;
        } else if (sharing !== false && !fullVoiceState(row)) return;
        setStream();
        update(previous !== undefined);
    }

    try {
        hook(gateway.voiceStateUpdate, {
            after(payload, ok) {
                const account = foreground();
                const row = record(payload);
                if (ok === true && account && row) observe(account, row);
            }
        });
    } catch { return; }
    if (gateway.voiceStateUpdateBatch != null) {
        try {
            hook(gateway.voiceStateUpdateBatch, {
                after(payload, ok) {
                    const account = foreground();
                    if (ok !== true || !account) return;
                    const rows = Array.isArray(payload) ? payload : record(payload)?.voice_states;
                    if (!Array.isArray(rows) || rows.length > maxVoiceBatch) return;
                    const own = rows.map(record).filter(row => row?.user_id === account);
                    if (own.length === 1 && own[0]) observe(account, own[0]);
                }
            });
        } catch { }
    }
    if (gateway.ready != null) {
        try {
            hook(gateway.ready, {
                after(payload, ok) {
                    const account = foreground();
                    if (ok === true && account && record(record(payload)?.user)?.id === account) reset();
                }
            });
        } catch { }
    }
    settings = host.settings.define({
        privacyShieldEnabled: {
            type: "switch", title: "Activer PrivacyShield", default: preferences.enabled === true, onChange() { update(); }
        },
        privacyShieldHideNotificationPreviews: {
            type: "switch", title: "Masquer les notifications de messages Midnightcord pendant un partage",
            default: preferences.hideNotificationPreviews !== false, onChange() { update(); }
        }
    });

    function reset() {
        setStream();
        masked = false;
        suppressed = 0;
        clearBanners();
        island?.observeNotification();
        island?.observeVoice();
    }

    function show(options: NotifyOptions): Dismiss {
        if (!active) return notify(options);
        update();
        if (masked) {
            suppressed = Math.min(suppressed + 1, Number.MAX_SAFE_INTEGER);
            return ignore;
        }
        if (banners.size >= maxManagedBanners) banners.values().next().value?.();
        let dismiss: Dismiss | undefined;
        function close() {
            if (!banners.delete(close)) return false;
            try { dismiss?.(); } catch { }
            return true;
        }
        dismiss = notify(options.onPress
            ? { ...options, onPress() { if (close()) options.onPress?.(); } }
            : options);
        banners.add(close);
        island?.observeNotification(options.title);
        return close;
    }

    const messageUi = new Proxy(ui, {
        get(target, key, receiver) {
            if (key === "notify") return show;
            return Reflect.get(target, key, receiver);
        }
    });
    host.onAccountSwitch(account => { selectedAccount = account; reset(); });
    host.onUnload(() => { active = false; reset(); });
    return {
        ui: messageUi,
        isSharing(account: string) { return stream?.account === account && foreground() === account; },
        onSharingChange(listener: (account?: string) => void) {
            sharingListeners.add(listener);
            listener(stream?.account);
            return () => sharingListeners.delete(listener);
        },
        mayShowMessagePreviews() { return !masked; },
        module: { title, description: "Masque les notifications de messages de Midnightcord pendant ton partage Discord." }
    };
}
