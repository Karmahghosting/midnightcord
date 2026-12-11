/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

interface ReadConsent {
    approved: Promise<boolean>;
    read(): Record<string, boolean | number> | null;
    close(): void;
}
interface Access { account: string; lease: ReadConsent; approved: boolean; }

interface Host {
    settings: { requestSidecarRead?(id: string): ReadConsent | null; };
    ui: { currentPlace?(): { currentUserId?: string | null; }; toast?(message: string): void; };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(handler: () => void): void;
}

export function registerNotificationVolumeBackup(host: Host) {
    const request = host.settings.requestSidecarRead?.bind(host.settings);
    if (!request || typeof host.ui.currentPlace !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.onUnload !== "function") return;
    let active = true;
    let access: Access | undefined;

    function foreground() {
        if (!active) return;
        try {
            const id = host.ui.currentPlace?.().currentUserId;
            if (isSnowflake(id)) return id;
        } catch { }
    }

    function notify(text: string) { try { host.ui.toast?.(text); } catch { } }
    function revoke() {
        const previous = access;
        access = undefined;
        try { previous?.lease.close(); } catch { }
    }

    function readVolume() {
        const current = access;
        if (!current?.approved) return;
        if (foreground() === current.account) {
            try {
                const volume = current.lease.read()?.notificationVolume;
                if (typeof volume === "number" && Number.isFinite(volume) && volume >= 0 && volume <= 100) return volume;
            } catch { }
        }
        revoke();
    }

    async function authorize() {
        if (access) return;
        const account = foreground();
        if (!account) return;
        let requested: Access | undefined;
        try {
            const lease = request?.("Midnightcord-NotificationVolume");
            if (!lease) { notify("Le module Volume des notifications est indisponible."); return; }
            requested = access = { account, lease, approved: false };
            const approved = await lease.approved;
            if (access !== requested) return;
            if (approved !== true || foreground() !== account) { revoke(); return; }
            requested.approved = true;
            if (readVolume() !== undefined) notify("Volume des notifications disponible pour les sauvegardes.");
        } catch {
            if (access === requested && foreground() === account) {
                revoke();
                notify("Impossible d’autoriser la lecture du volume des notifications.");
            }
        }
    }

    host.onAccountSwitch(revoke);
    host.onUnload(() => { active = false; revoke(); });
    return {
        title: "Volume des notifications",
        description: "Inclut le volume des notifications du module Rust dans les exports et les sauvegardes en envoi uniquement.",
        readOnlySettings: {
            sunbirdNotificationVolume: { title: "Volume des notifications", default: 100, read: readVolume }
        },
        get buttons() {
            if (!active) return [];
            if (access?.approved && readVolume() !== undefined) {
                return [{ label: "Retirer le volume des sauvegardes", onPress: revoke }];
            }
            return [{ label: "Inclure le volume dans mes sauvegardes", onPress() { void authorize(); } }];
        }
    };
}
