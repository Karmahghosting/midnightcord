/*
 * Midnightcord port of the SendTimestamps plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createNativeTimestampPicker, parseLocalTimestampDate, timestampFormats, timestampMarkup, type TimestampPickerHost } from "./send-timestamps-picker.mts";

const formats = timestampFormats.filter(format => format.value !== "");
type Setting = { type: "switch"; title: string; default: boolean; onChange?(): void; } | { type: "button"; title: string; onPress(): void; };

interface Host extends TimestampPickerHost {
    settings: {
        define(schema: Record<string, Setting>): Record<string, boolean>;
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: readonly {
                name: string; description: string; type: "text"; required?: boolean;
                minLength?: number; maxLength?: number; choices?: typeof formats;
            }[];
            execute(args: string, context: { options?: Record<string, unknown>; reply(text: string): void; }): void;
        }): void;
    };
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

export function registerSendTimestamps(host: Host, defaults: { enabled?: boolean; replaceMessageContents?: boolean; composerPicker?: boolean; } = {}, clock = () => new Date()) {
    const picker = createNativeTimestampPicker(host, () => settings.sendTimestampsEnabled === true, () => settings.sendTimestampsComposerPicker === true, clock);
    const settings = host.settings.define({
        sendTimestampsEnabled: { type: "switch", title: "Activer les horodatages Discord", default: defaults.enabled === true, onChange: picker?.refresh },
        sendTimestampsReplace: {
            type: "switch", title: "Convertir les heures entre accents graves", default: defaults.replaceMessageContents !== false
        },
        ...(picker?.hasComposer && {
            sendTimestampsComposerPicker: {
                type: "switch", title: "Afficher le bouton d’horodatage dans le composeur",
                default: defaults.composerPicker !== false, onChange: picker.refresh
            }
        }),
        ...(picker && { sendTimestampsPickerOpen: { type: "button", title: picker.copyLabel, onPress: picker.openClipboard } })
    });

    host.commands?.register({
        name: "midnightcord-horodatage",
        description: "Copier un horodatage Discord pour une date et une heure locales",
        options: [
            { name: "date", type: "text", required: true, minLength: 16, maxLength: 16, description: "AAAA-MM-JJ HH:MM" },
            { name: "format", type: "text", description: "Format d’affichage dans Discord", choices: formats }
        ],
        execute(_args, context) {
            if (!settings.sendTimestampsEnabled) return;
            const source = context.options?.date;
            const time = typeof source === "string" ? parseLocalTimestampDate(source) : undefined;
            const format = context.options?.format ?? "f";
            if (!time || !formats.some(choice => choice.value === format)) {
                context.reply("Entre une date et une heure locales valides au format AAAA-MM-JJ HH:MM.");
                return;
            }
            host.ui.copy(timestampMarkup(time, String(format)));
            context.reply("Horodatage Discord copié.");
        }
    });

    const description = "Convertit les heures entre accents graves à l’envoi.";
    return {
        module: {
            title: "Horodatages Discord",
            description: picker
                ? "Prépare un horodatage depuis le sélecteur natif. " + description
                : description + (host.commands ? " La commande locale /midnightcord-horodatage copie une date complète." : ""),
            ...(picker && { buttons: [{ label: picker.copyLabel, onPress: picker.openClipboard }] })
        },
        refresh: picker?.refresh,
        transform(text: string) {
            if (!settings.sendTimestampsEnabled || !settings.sendTimestampsReplace || !text.includes("`")) return text;
            const now = clock();
            return text.split(/(```[\s\S]*?(?:```|$))/g).map((part, index) => {
                if (index % 2) return part;
                return part.replace(/(^|[^`\\])`(\d{1,2}:\d{2}(?: ?(?:am|pm))?)`(?!`)/gi, (original, prefix, source) => {
                    const time = relativeHour(source, now);
                    return time ? prefix + timestampMarkup(time, "t") : original;
                });
            }).join("");
        }
    };
}
