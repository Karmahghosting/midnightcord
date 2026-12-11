/*
 * Midnightcord port of the SendTimestamps plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const formats = [
    { name: "Heure", value: "t" },
    { name: "Heure avec secondes", value: "T" },
    { name: "Date courte", value: "d" },
    { name: "Date longue", value: "D" },
    { name: "Date et heure", value: "f" },
    { name: "Date et heure détaillées", value: "F" },
    { name: "Temps relatif", value: "R" }
];

interface Host {
    settings: {
        define(schema: Record<string, { type: "switch"; title: string; default: boolean; }>): Record<string, boolean>;
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: readonly {
                name: string; description: string; type: "string"; required?: boolean;
                minLength?: number; maxLength?: number; choices?: typeof formats;
            }[];
            execute(args: string, context: { options?: Record<string, unknown>; reply(text: string): string; }): void;
        }): void;
    };
    ui: { copy(text: string): void; };
}

function timestamp(time: Date, format: string) {
    return "<t:" + Math.floor(time.getTime() / 1000) + ":" + format + ">";
}

function relativeHour(source: string, now: Date) {
    const parts = /^(\d{1,2}):(\d{2})\s*(am|pm)?$/i.exec(source);
    if (!parts) return;
    let hour = Number(parts[1]);
    const minute = Number(parts[2]);
    const meridiem = parts[3]?.toLowerCase();
    if (minute > 59 || hour > 24 || hour === 24 && minute !== 0) return;
    if (meridiem) {
        if (hour < 1 || hour > 12) return;
        hour = hour % 12 + (meridiem === "pm" ? 12 : 0);
    }
    const result = new Date(now.getTime());
    result.setHours(hour, minute, 0, 0);
    if (result.getHours() !== hour % 24 || result.getMinutes() !== minute) return;
    if (result < now) result.setDate(result.getDate() + 1);
    return result;
}

function localDate(source: string) {
    const parts = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(source);
    if (!parts) return;
    const [year, month, day, hour, minute] = parts.slice(1).map(Number);
    if (year < 1970 || hour > 23 || minute > 59) return;
    const result = new Date(year, month - 1, day, hour, minute);
    if (result.getFullYear() !== year || result.getMonth() !== month - 1 || result.getDate() !== day
        || result.getHours() !== hour || result.getMinutes() !== minute) return;
    return result;
}

export function registerSendTimestamps(host: Host, defaults: { enabled?: boolean; replaceMessageContents?: boolean; } = {}, clock = () => new Date()) {
    const settings = host.settings.define({
        sendTimestampsEnabled: { type: "switch", title: "Activer les horodatages Discord", default: defaults.enabled === true },
        sendTimestampsReplace: {
            type: "switch", title: "Convertir les heures entre accents graves", default: defaults.replaceMessageContents !== false
        }
    });

    host.commands?.register({
        name: "midnightcord-horodatage",
        description: "Copier un horodatage Discord pour une date et une heure locales",
        options: [
            { name: "date", type: "string", required: true, minLength: 16, maxLength: 16, description: "AAAA-MM-JJ HH:MM" },
            { name: "format", type: "string", description: "Format d’affichage dans Discord", choices: formats }
        ],
        execute(_args, context) {
            if (!settings.sendTimestampsEnabled) return;
            const source = context.options?.date;
            const time = typeof source === "string" ? localDate(source) : undefined;
            const format = context.options?.format ?? "f";
            if (!time || !formats.some(choice => choice.value === format)) {
                context.reply("Entre une date et une heure locales valides au format AAAA-MM-JJ HH:MM.");
                return;
            }
            host.ui.copy(timestamp(time, String(format)));
            context.reply("Horodatage Discord copié.");
        }
    });

    return {
        module: {
            title: "Horodatages Discord",
            description: host.commands
                ? "Convertit les heures entre accents graves à l’envoi. La commande locale /midnightcord-horodatage copie une date complète."
                : "Convertit les heures entre accents graves à l’envoi."
        },
        transform(text: string) {
            if (!settings.sendTimestampsEnabled || !settings.sendTimestampsReplace || !text.includes("`")) return text;
            const now = clock();
            return text.split(/(```[\s\S]*?(?:```|$))/g).map((part, index) => {
                if (index % 2) return part;
                return part.replace(/(^|[^`\\])`(\d{1,2}:\d{2}(?: ?(?:am|pm))?)`(?!`)/gi, (original, prefix, source) => {
                    const time = relativeHour(source, now);
                    return time ? prefix + timestamp(time, "t") : original;
                });
            }).join("");
        }
    };
}
