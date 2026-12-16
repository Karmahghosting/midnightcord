/*
 * Midnightcord port of the MessageLatency plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Remover = (() => void) & { update?(messageId?: string): void; };
type SettingSpec = {
    title: string;
    onChange(): void;
} & ({ type: "switch"; default: boolean; } | { type: "number"; default: number; writable: true; min: number; max: number; });
interface Message {
    id?: string;
    nonce?: string | number | null;
    author?: { id?: string; bot?: boolean; };
}
interface Host {
    settings: { define(schema: Record<string, SettingSpec>): Record<string, number | boolean>; };
    ui: {
        isNativeDesktopMessageAccessory?: true;
        supportsMessageAccessoryHeader?: boolean;
        addMessageAccessory?(options: {
            placement: "header";
            render(context: { messageId?: string; message?: Message | null; currentUserId?: string | null; }): string | undefined;
        }): Remover;
    };
    onUnload?(cleanup: () => void): void;
}

const legacyAndroidOffset = 1_471_228_928;
const oneDay = 86_400_000;
function timeFromSnowflake(value: unknown) {
    if (isSnowflake(value)) return Number(BigInt(value) >> 22n);
}

function formatDelay(milliseconds: number, precision: boolean) {
    const seconds = precision ? milliseconds / 1000 : Math.floor(milliseconds / 1000);
    if (seconds < 60) return seconds + " s";
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round((seconds % 60) * 1000) / 1000;
    return minutes + " min" + (rest ? " " + rest + " s" : "");
}

interface Preferences {
    enabled?: boolean;
    latency?: number;
    detectDiscordKotlin?: boolean;
    showMillis?: boolean;
    ignoreSelf?: boolean;
}

export function registerMessageLatency(host: Host, defaults: Preferences = {}) {
    const nativeDesktop = host.ui.isNativeDesktopMessageAccessory === true;
    if (typeof host.ui.addMessageAccessory !== "function" || (nativeDesktop && host.ui.supportsMessageAccessoryHeader !== true)) return;
    let active = true;
    let accessory: Remover | undefined;
    const redraw = () => { accessory?.update?.(); };
    const settings = host.settings.define({
        messageLatencyEnabled: { type: "switch", title: "Afficher le délai des messages", default: defaults.enabled === true, onChange: redraw },
        messageLatencyThreshold: {
            type: "number", title: "Seuil du délai en secondes", default: latencyThreshold(defaults.latency),
            writable: true, min: 0, max: Number.MAX_VALUE, onChange: redraw
        },
        messageLatencyShowMillis: { type: "switch", title: "Afficher les millisecondes", default: defaults.showMillis === true, onChange: redraw },
        messageLatencyIgnoreSelf: { type: "switch", title: "Masquer le délai de mes messages", default: defaults.ignoreSelf === true, onChange: redraw },
        messageLatencyDetectLegacy: { type: "switch", title: "Identifier les anciens clients Android", default: defaults.detectDiscordKotlin !== false, onChange: redraw }
    });

    accessory = host.ui.addMessageAccessory({
        placement: "header",
        render({ messageId, message, currentUserId }) {
            if (!active || settings.messageLatencyEnabled !== true || !isSnowflake(message?.id)
                || !isSnowflake(message.author?.id) || message.author.bot) return;
            const desktop = host.ui.isNativeDesktopMessageAccessory === true;
            if (messageId == null ? desktop : messageId !== message.id) return;
            if (settings.messageLatencyIgnoreSelf && (message.author.id === currentUserId
                || (desktop && !isSnowflake(currentUserId)))) return;
            const sent = timeFromSnowflake(message.nonce);
            const received = timeFromSnowflake(message.id);
            if (sent === undefined || received === undefined) return;
            const showMillis = settings.messageLatencyShowMillis === true;
            const delay = received - sent;
            const rounded = showMillis ? delay : Math.round(delay / 1000) * 1000;
            const applyLegacyOffset = -rounded >= legacyAndroidOffset - oneDay;
            const legacy = applyLegacyOffset && settings.messageLatencyDetectLegacy === true;
            const corrected = applyLegacyOffset ? rounded + legacyAndroidOffset : rounded;
            const displayDelay = Math.abs(corrected);
            const threshold = latencyThreshold(settings.messageLatencyThreshold);
            if (displayDelay < threshold * 1000) return legacy ? "Ancien client Android probable" : undefined;

            const formatted = formatDelay(displayDelay, showMillis);
            return (corrected < 0 ? "Horloge en avance de " : "Délai d’envoi estimé de ")
                + formatted + (legacy ? " · ancien client Android probable" : "");
        }
    });
    host.onUnload?.(() => {
        active = false;
        accessory?.();
        accessory = undefined;
    });

    return {
        title: "Délai des messages",
        description: "Estime le délai d’envoi lorsque Discord fournit le nonce du message."
    };
}

function latencyThreshold(value: unknown) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 2;
}
