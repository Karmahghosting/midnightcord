/* SPDX-License-Identifier: GPL-3.0-or-later */

import * as quietHours from "../../src/midnightcordplugins/quietHours/quietHours.ts";
import { isSnowflake } from "./portable-settings.mjs";

const { isWithinQuietHours, parseVipUserIds } =
    (Reflect.get(quietHours, "default") as typeof quietHours | undefined) ?? quietHours;

type Settings = {
    readonly quietHoursAlertsEnabled: boolean;
    readonly quietHoursAlertsStart: string;
    readonly quietHoursAlertsEnd: string;
    readonly quietHoursAlertsVipUsers: string;
    readonly quietHoursAlertsDigest: boolean;
};
type Spec = { title: string; } & ({ type: "switch"; default: boolean; onChange?(value: boolean): void; }
    | { type: "text"; default: string; onChange?(value: string): void; });
export type AllowMessageAlert = (accountId: string, authorId: string, messageId: string) => boolean;

interface Host {
    settings: { define(schema: Record<keyof Settings, Spec>): Settings; };
    ui: { currentPlace?(): { currentUserId: string | null; }; toast?(message: string): void; };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Heures calmes";
const checkInterval = 15_000;
const deduplicationWindow = 256;

export function registerQuietHoursAlerts(host: Host, clock = () => new Date(), preferences: { quietDigest?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.toast !== "function" || typeof host.sleep !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const currentPlace = ui.currentPlace.bind(ui);
    const toast = ui.toast.bind(ui);
    const sleep = host.sleep.bind(host);
    const recent = new Set<string>();
    let active = true;
    let selectedAccount: string | null | undefined;
    let digestAccount: string | undefined;
    let count = 0;
    let watching = false;
    let vipSource: string | undefined;
    let vip = new Set<string>();

    const settings = host.settings.define({
        quietHoursAlertsEnabled: { type: "switch", title: "Filtrer les alertes Midnightcord pendant les heures calmes", default: false, onChange: update },
        quietHoursAlertsStart: { type: "text", title: "Début des heures calmes (HH:MM)", default: "22:00", onChange: update },
        quietHoursAlertsEnd: { type: "text", title: "Fin des heures calmes (HH:MM)", default: "08:00", onChange: update },
        quietHoursAlertsVipUsers: { type: "text", title: "Contacts prioritaires pendant les heures calmes (identifiants Discord)", default: "" },
        quietHoursAlertsDigest: {
            type: "switch", title: "Afficher le nombre de messages filtrés à la fin", default: preferences.quietDigest !== false,
            onChange(value) { if (!value) clear(); }
        }
    });

    function foreground() {
        try {
            const id = currentPlace()?.currentUserId;
            if (isSnowflake(id) && (selectedAccount === undefined || selectedAccount === id)) return id;
        } catch { }
    }

    function clear() {
        recent.clear();
        count = 0;
        digestAccount = undefined;
    }

    function isQuiet() {
        return isWithinQuietHours(clock(), settings.quietHoursAlertsStart, settings.quietHoursAlertsEnd);
    }

    function update() {
        if (!count) return;
        if (!active || settings.quietHoursAlertsEnabled !== true || settings.quietHoursAlertsDigest !== true
            || foreground() !== digestAccount) {
            clear();
            return;
        }
        if (isQuiet()) return;
        const total = count;
        clear();
        try { toast(`Heures calmes · alertes masquées pour ${total} message${total === 1 ? "" : "s"}.`); } catch { }
    }

    async function watch() {
        watching = true;
        try {
            while (count) {
                await sleep(checkInterval);
                update();
            }
        } catch { clear(); }
        finally { watching = false; }
    }

    const allowAlert: AllowMessageAlert = (accountId, authorId, messageId) => {
        if (!active || settings.quietHoursAlertsEnabled !== true) return true;
        if (!isSnowflake(messageId) || !isSnowflake(authorId) || foreground() !== accountId) return false;
        update();
        if (!isQuiet()) return true;
        const source = settings.quietHoursAlertsVipUsers;
        if (source !== vipSource) {
            vipSource = source;
            vip = parseVipUserIds(typeof source === "string" ? source.slice(0, 4096) : "");
        }
        if (vip.has(authorId)) return true;
        if (settings.quietHoursAlertsDigest === true && !recent.has(messageId)) {
            digestAccount = accountId;
            recent.add(messageId);
            if (recent.size > deduplicationWindow) recent.delete(recent.values().next().value!);
            count = Math.min(count + 1, Number.MAX_SAFE_INTEGER);
            if (!watching) void watch();
        }
        return false;
    };

    host.onAccountSwitch(accountId => { selectedAccount = accountId; clear(); });
    host.onUnload(() => { active = false; clear(); vip.clear(); });
    return { allowAlert, module: { title, description: "Filtre les alertes de messages Midnightcord selon les horaires locaux et tes contacts prioritaires." } };
}
