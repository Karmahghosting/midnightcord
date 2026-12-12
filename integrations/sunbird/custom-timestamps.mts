/*
 * Midnightcord port of the CustomTimestamps message header.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isPortableTimestampFormat, isSnowflake } from "./portable-settings.mjs";

interface MessageContext {
    messageId: string;
    channelId?: string | null;
    message?: { id: string; channel_id?: string; timestamp: string; } | null;
}

interface Remover { (): void; update?(messageId?: string): void; }

const originalFormats = {
    cozyFormat: "[calendar]",
    sameDayFormat: "[Aujourd’hui à] HH:mm:ss",
    lastDayFormat: "[Hier à] HH:mm:ss",
    lastWeekFormat: "ddd DD.MM.YYYY HH:mm:ss",
    sameElseFormat: "ddd DD.MM.YYYY HH:mm:ss"
};
type Formats = typeof originalFormats;
type FormatName = keyof Formats;
type FormatSetting = `customTimestamps${Capitalize<FormatName>}`;
type SettingSpecs = Record<FormatSetting, { type: "text"; title: string; default: string; onChange(): void; }> & {
    customTimestampsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
};
type Settings = Readonly<Record<FormatSetting, string> & { customTimestampsEnabled: boolean; }>;

interface Host {
    settings: { define(schema: SettingSpecs): Settings; };
    ui: {
        isNativeDesktopMessageAccessory?: true;
        supportsMessageAccessoryHeader?: boolean;
        addMessageAccessory?(options: {
            placement: "header";
            render(context: MessageContext): { text: string; markup?: true; } | undefined;
        }): Remover;
    };
    sleep?(milliseconds: number): Promise<void>;
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (userId: string) => void): void;
}

const timestamp = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/;
const tokens = /\[([^\[\]\r\n]*)\]|YYYY|YY|MMMM|MMM|MM|M|dddd|ddd|DD|D|HH|H|hh|h|mm|m|ss|s|SSS|ZZ|Z|A|a|LLLL|LLL|LTS|LL|LT|L/g;
const weekdays = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
const months = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const shortMonths = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const dayMs = 86_400_000;
const minuteMs = 60_000;
const relativeUnits = [
    { milliseconds: 365 * dayMs, singular: "an", plural: "ans" },
    { milliseconds: 30 * dayMs, singular: "mois", plural: "mois" },
    { milliseconds: dayMs, singular: "jour", plural: "jours" },
    { milliseconds: 60 * minuteMs, singular: "heure", plural: "heures" },
    { milliseconds: minuteMs, singular: "minute", plural: "minutes" }
];

function validFormat(value: unknown, fallback: string) {
    return isPortableTimestampFormat(value) ? value : fallback;
}

function parseDate(value: unknown) {
    const parts = typeof value === "string" && timestamp.exec(value);
    if (!parts) return;
    const [, calendar, clock, fraction = "", zone] = parts;
    const day = new Date(`${calendar}T00:00:00.000Z`);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== calendar) return;
    const moment = new Date(`${calendar}T${clock}.${fraction.slice(0, 3).padEnd(3, "0")}${zone}`);
    if (moment.getTime() >= 1_420_070_400_000) return moment;
}

function localDay(date: Date) {
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / dayMs;
}

function formatTokens(date: Date) {
    const pad = (part: number) => String(part).padStart(2, "0");
    const day = date.getDate();
    const month = date.getMonth();
    const year = date.getFullYear();
    const hour = date.getHours();
    const minute = date.getMinutes();
    const second = date.getSeconds();
    const weekday = weekdays[date.getDay()];
    const longDate = `${day} ${months[month]} ${year}`;
    const time = `${pad(hour)}:${pad(minute)}`;
    const offsetMinutes = -date.getTimezoneOffset();
    const zoneSign = offsetMinutes < 0 ? "-" : "+";
    const zoneHours = pad(Math.floor(Math.abs(offsetMinutes) / 60));
    const zoneMinutes = pad(Math.abs(offsetMinutes) % 60);
    return {
        YYYY: String(year), YY: pad(year % 100),
        MMMM: months[month], MMM: shortMonths[month], MM: pad(month + 1), M: String(month + 1),
        dddd: weekday, ddd: weekday.slice(0, 3) + ".", DD: pad(day), D: String(day),
        HH: pad(hour), H: String(hour), hh: pad(hour % 12 || 12), h: String(hour % 12 || 12),
        mm: pad(minute), m: String(minute), ss: pad(second), s: String(second),
        SSS: String(date.getMilliseconds()).padStart(3, "0"),
        Z: `${zoneSign}${zoneHours}:${zoneMinutes}`, ZZ: `${zoneSign}${zoneHours}${zoneMinutes}`,
        A: hour < 12 ? "AM" : "PM", a: hour < 12 ? "am" : "pm",
        L: `${pad(day)}/${pad(month + 1)}/${year}`, LL: longDate,
        LLL: `${longDate} ${time}`, LLLL: `${weekday} ${longDate} ${time}`,
        LT: time, LTS: `${time}:${pad(second)}`
    };
}

function relativeText(date: Date, current: Date) {
    const difference = date.getTime() - current.getTime();
    const absolute = Math.abs(difference);
    const unit = relativeUnits.find(candidate => absolute >= candidate.milliseconds);
    if (!unit) return difference > 0 ? "Dans moins d’une minute" : "À l’instant";
    const amount = Math.floor(absolute / unit.milliseconds);
    return `${difference > 0 ? "Dans" : "Il y a"} ${amount} ${amount === 1 ? unit.singular : unit.plural}`;
}

function formatHeader(format: string, date: Date, current: Date, settings: Settings): { text: string; } {
    const fields = formatTokens(date);
    function render(pattern: string, calendar?: string): string {
        return pattern.replace(tokens, (token, literal: string | undefined) => {
            if (literal === "calendar" && calendar) return render(calendar);
            if (literal === "relative") return "[relative]";
            return literal ?? fields[token as keyof typeof fields];
        });
    }

    const elapsedDays = localDay(current) - localDay(date);
    let calendar: string;
    if (elapsedDays === 0) calendar = validFormat(settings.customTimestampsSameDayFormat, originalFormats.sameDayFormat);
    else if (elapsedDays === 1) calendar = validFormat(settings.customTimestampsLastDayFormat, originalFormats.lastDayFormat);
    else if (elapsedDays > 1 && elapsedDays < 7) calendar = validFormat(settings.customTimestampsLastWeekFormat, originalFormats.lastWeekFormat);
    else calendar = validFormat(settings.customTimestampsSameElseFormat, originalFormats.sameElseFormat);
    return { text: render(format, calendar) };
}

export function registerCustomTimestamps(
    host: Host,
    preferences: { enabled?: boolean; formats?: Partial<Formats>; } = {},
    now = Date.now
) {
    const nativeDesktop = host.ui.isNativeDesktopMessageAccessory === true;
    if (typeof host.ui.addMessageAccessory !== "function" || (nativeDesktop && host.ui.supportsMessageAccessoryHeader !== true)) return;
    let active = true;
    let accessory: Remover | undefined;
    let relativeRedrawPending = false;
    function redraw() {
        if (active) accessory?.update?.();
    }
    function formatSetting(key: FormatName, title: string) {
        return { type: "text" as const, title, default: validFormat(preferences.formats?.[key], originalFormats[key]), onChange: redraw };
    }
    const settings = host.settings.define({
        customTimestampsEnabled: {
            type: "switch", title: "Afficher un horodatage personnalisé dans les messages",
            default: preferences.enabled === true, onChange: redraw
        },
        customTimestampsCozyFormat: formatSetting("cozyFormat", "Format d’affichage de l’horodatage"),
        customTimestampsSameDayFormat: formatSetting("sameDayFormat", "Format [calendar] pour aujourd’hui"),
        customTimestampsLastDayFormat: formatSetting("lastDayFormat", "Format [calendar] pour hier"),
        customTimestampsLastWeekFormat: formatSetting("lastWeekFormat", "Format [calendar] pour la dernière semaine"),
        customTimestampsSameElseFormat: formatSetting("sameElseFormat", "Format [calendar] pour les dates plus anciennes")
    });

    function scheduleRelativeRedraw() {
        if (relativeRedrawPending || typeof host.sleep !== "function") return;
        relativeRedrawPending = true;
        // A redraw starts a new timer only if a relative timestamp is actually rendered again.
        void host.sleep(minuteMs).then(() => {
            relativeRedrawPending = false;
            if (settings.customTimestampsEnabled === true && settings.customTimestampsCozyFormat === "[relative]") redraw();
        }, () => { relativeRedrawPending = false; });
    }

    accessory = host.ui.addMessageAccessory({
        placement: "header",
        render({ message, messageId, channelId }) {
            if (!active || settings.customTimestampsEnabled !== true || message?.id !== messageId || !isSnowflake(messageId)
                || (channelId != null && (!isSnowflake(channelId) || channelId !== message.channel_id))) return;
            const date = parseDate(message.timestamp);
            if (!date) return;
            const format = validFormat(settings.customTimestampsCozyFormat, originalFormats.cozyFormat);
            const current = new Date(now());
            if (!Number.isFinite(current.getTime())) return;
            if (format === "[relative]") {
                if (!nativeDesktop) return { text: `<t:${Math.floor(date.getTime() / 1_000)}:R>`, markup: true };
                scheduleRelativeRedraw();
                return { text: relativeText(date, current) };
            }
            const rendered = formatHeader(format, date, current, settings);
            if (rendered.text.trim()) return rendered;
        }
    });
    host.onAccountSwitch?.(redraw);
    host.onUnload?.(() => {
        active = false;
        accessory?.();
        accessory = undefined;
    });
    return {
        title: "Horodatages personnalisés",
        description: "Ajoute un format choisi en regard de l’heure Discord. Tu peux utiliser DD/MM/YYYY HH:mm:ss, [calendar] et [relative].",
        refresh: redraw
    };
}
