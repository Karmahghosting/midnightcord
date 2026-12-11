/*
 * Midnightcord port of the MessageLatency plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type Refresh = { update?: () => void; };
type SettingSpec = {
    title: string;
    onChange(): void;
} & ({ type: "switch"; default: boolean; } | { type: "number"; default: number; });
interface Message {
    id?: string;
    nonce?: string | number | null;
    author?: { id?: string; bot?: boolean; };
}
interface Host {
    settings: { define(schema: Record<string, SettingSpec>): Record<string, number | boolean>; };
    ui: {
        addMessageAccessory?(options: {
            placement: "header";
            render(context: { message?: Message; currentUserId?: string | null; }): string | undefined;
        }): Refresh;
    };
}

const legacyAndroidOffset = 1_471_228_928;
const oneDay = 86_400_000;
const maxSnowflake = (1n << 64n) - 1n;

function timeFromSnowflake(value: unknown) {
    if (typeof value !== "string" || !/^\d{17,20}$/.test(value)) return;
    const id = BigInt(value);
    if (id > maxSnowflake) return;
    return Number(id >> 22n);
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
    if (typeof host.ui.addMessageAccessory !== "function") return;
    let accessory: Refresh | undefined;
    const redraw = () => { accessory?.update?.(); };
    const settings = host.settings.define({
        messageLatencyEnabled: { type: "switch", title: "Afficher le délai des messages", default: defaults.enabled === true, onChange: redraw },
        messageLatencyThreshold: { type: "number", title: "Seuil du délai en secondes", default: latencyThreshold(defaults.latency), onChange: redraw },
        messageLatencyShowMillis: { type: "switch", title: "Afficher les millisecondes", default: defaults.showMillis === true, onChange: redraw },
        messageLatencyIgnoreSelf: { type: "switch", title: "Masquer le délai de mes messages", default: defaults.ignoreSelf === true, onChange: redraw },
        messageLatencyDetectLegacy: { type: "switch", title: "Identifier les anciens clients Android", default: defaults.detectDiscordKotlin !== false, onChange: redraw }
    });

    accessory = host.ui.addMessageAccessory({
        placement: "header",
        render({ message, currentUserId }) {
            if (!settings.messageLatencyEnabled || !message?.author || message.author.bot) return;
            if (settings.messageLatencyIgnoreSelf && currentUserId && message.author.id === currentUserId) return;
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

    return {
        title: "Délai des messages",
        description: "Estime le délai d’envoi lorsque Discord fournit le nonce du message."
    };
}

function latencyThreshold(value: unknown) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 2;
}
