/*
 * Midnightcord port of the SendTimestamps composer picker.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; };
type Draft = { accountId: string; channelId: string; };
type Target = ({ kind: "draft"; } & Draft) | { kind: "clipboard"; accountId: string; };
type Button = { label: string; onPress(): void; };
type Section =
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "text"; text: string; }
    | { type: "code"; text: string; monospace: boolean; }
    | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type View = { page?: Page; };

export interface TimestampPickerHost {
    ui: {
        currentPlace?(): Place;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        insertComposerForForeground?(options: Draft & { text: string; }): Promise<boolean>;
        addComposerButton?(options: { label: string; icon: string; backpackId: string; backpackLabel: string; onPress(context?: Place): void; }): () => void;
        copy(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

export const timestampFormats = [
    { name: "Date longue et heure (par défaut)", value: "" },
    { name: "Heure", value: "t" },
    { name: "Heure avec secondes", value: "T" },
    { name: "Date courte", value: "d" },
    { name: "Date longue", value: "D" },
    { name: "Date et heure", value: "f" },
    { name: "Jour, date et heure", value: "F" },
    { name: "Date courte et heure", value: "s" },
    { name: "Date courte et heure avec secondes", value: "S" },
    { name: "Temps relatif", value: "R" }
] as const;
type Format = typeof timestampFormats[number];

const title = "Créer un horodatage Discord";
const composerLabel = "Insérer un horodatage Discord";
const copyLabel = "Créer un horodatage à copier";
const dateLabel = "Date et heure locales (AAAA-MM-JJ HH:MM)";
const dateLength = 16;
const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18m-9 4v3h3"/></svg>';
const months = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const weekdays = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];

function pad(value: number) { return String(value).padStart(2, "0"); }

function dateInput(time: Date) {
    if (!Number.isFinite(time.getTime()) || time.getFullYear() < 1970 || time.getFullYear() > 9999) return "";
    return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

export function parseLocalTimestampDate(source: string) {
    if (source.length !== dateLength) return;
    const parts = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(source);
    if (!parts) return;
    const [year, month, day, hour, minute] = parts.slice(1).map(Number);
    if (year < 1970 || hour > 23 || minute > 59) return;
    const result = new Date(year, month - 1, day, hour, minute);
    if (dateInput(result) !== source.replace("T", " ")) return;
    return result;
}

export function timestampMarkup(time: Date, format: string) {
    return `<t:${Math.floor(time.getTime() / 1000)}${format ? ":" + format : ""}>`;
}

function relativePreview(time: Date, now: Date) {
    const seconds = (time.getTime() - now.getTime()) / 1000;
    const absolute = Math.abs(seconds);
    if (absolute < 60) return "à l’instant";
    const [duration, singular, plural]: [number, string, string] = absolute < 3_600 ? [60, "minute", "minutes"]
        : absolute < 86_400 ? [3_600, "heure", "heures"]
        : absolute < 2_592_000 ? [86_400, "jour", "jours"]
        : absolute < 31_536_000 ? [2_592_000, "mois", "mois"] : [31_536_000, "an", "ans"];
    const amount = Math.floor(absolute / duration);
    return `${seconds < 0 ? "il y a" : "dans"} ${amount} ${amount === 1 ? singular : plural}`;
}

function preview(time: Date, format: Format, now: Date) {
    const hour = `${pad(time.getHours())}:${pad(time.getMinutes())}`;
    const day = `${pad(time.getDate())}/${pad(time.getMonth() + 1)}/${time.getFullYear()}`;
    const longDay = `${time.getDate()} ${months[time.getMonth()]} ${time.getFullYear()}`;
    switch (format.value) {
        case "t": return hour;
        case "T": return hour + ":00";
        case "d": return day;
        case "D": return longDay;
        case "F": return `${weekdays[time.getDay()]} ${longDay} à ${hour}`;
        case "s": return `${day}, ${hour}`;
        case "S": return `${day}, ${hour}:00`;
        case "R": return relativePreview(time, now);
        default: return `${longDay} à ${hour}`;
    }
}

export function createNativeTimestampPicker(host: TimestampPickerHost, readEnabled: () => boolean, readComposerPicker: () => boolean, clock: () => Date) {
    const { ui } = host;
    if (ui.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const place = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const insert = ui.insertComposerForForeground?.bind(ui);
    const composer = ui.addComposerButton?.bind(ui);
    const hasComposer = !!(insert && composer);
    let active = true;
    let expectedAccount: string | null | undefined;
    let view: View | undefined;
    let generation = 0;
    let removeButton: (() => void) | undefined;

    function notice(text: string) { try { ui.toast?.(text); } catch { } }
    function enabled() { return active && readEnabled(); }

    function foreground(context?: Place) {
        if (!enabled()) return;
        try {
            const { currentUserId: accountId, channelId } = place();
            if (isSnowflake(accountId) && (expectedAccount === undefined || expectedAccount === accountId)
                && (context?.currentUserId == null || context.currentUserId === accountId)
                && (context?.channelId == null || context.channelId === channelId)) {
                return { accountId, channelId: isSnowflake(channelId) ? channelId : undefined };
            }
        } catch { }
    }

    function sameTarget(target: Target) {
        const scope = foreground();
        return scope?.accountId === target.accountId && (target.kind === "clipboard" || (scope.channelId === target.channelId && readComposerPicker()));
    }

    function invalidate() {
        generation++;
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function show(target: Target, sections: (current: () => boolean) => Section[]) {
        invalidate();
        if (!sameTarget(target)) return;
        const next: View = view = {};
        function current() {
            if (view !== next) return false;
            if (sameTarget(target)) return true;
            invalidate();
            return false;
        }
        try {
            const page = open({ title, sections: sections(current), onClose() {
                if (view === next) { view = undefined; generation++; }
            } });
            if (current()) next.page = page;
            else page.revoke();
        } catch {
            if (current()) {
                invalidate();
                notice("Impossible d’ouvrir le sélecteur d’horodatage.");
            }
        }
    }

    function showDate(target: Target, initial: string) {
        show(target, current => [{
            type: "input", label: dateLabel, initial, maxLength: dateLength,
            onSubmit(raw) {
                if (!current()) return;
                const time = typeof raw === "string" && parseLocalTimestampDate(raw);
                if (!time) return notice("Entre une date et une heure locales valides.");
                showFormats(target, time);
            }
        }]);
    }

    function showFormats(target: Target, time: Date) {
        const now = clock();
        show(target, current => [
            { type: "text", text: dateInput(time) },
            ...timestampFormats.map(format => ({
                type: "buttons" as const, buttons: [{
                    label: `${format.name} · ${preview(time, format, now)}`,
                    onPress() { if (current()) showPreview(target, time, format); }
                }]
            })),
            { type: "buttons", buttons: [{ label: "Modifier la date et l’heure", onPress() { if (current()) showDate(target, dateInput(time)); } }] }
        ]);
    }

    function showPreview(target: Target, time: Date, format: Format) {
        const markup = timestampMarkup(time, format.value);
        show(target, current => [
            { type: "text", text: preview(time, format, clock()) },
            { type: "code", text: markup, monospace: true },
            { type: "buttons", buttons: [
                ...(target.kind === "draft" ? [{
                    label: "Insérer dans le brouillon", onPress() { if (current()) void insertTimestamp(target, time, format, markup); }
                }] : []),
                { label: "Copier l’horodatage", onPress() {
                    if (!current()) return;
                    try {
                        ui.copy(markup);
                        invalidate();
                        notice("Horodatage Discord copié.");
                    } catch { notice("Impossible de copier l’horodatage."); }
                } },
                { label: "Changer le format", onPress() { if (current()) showFormats(target, time); } }
            ] }
        ]);
    }

    async function insertTimestamp(target: Extract<Target, { kind: "draft"; }>, time: Date, format: Format, markup: string) {
        if (!insert) return;
        invalidate();
        const started = generation;
        if (!sameTarget(target)) return;
        let inserted = false;
        try { inserted = await insert({ accountId: target.accountId, channelId: target.channelId, text: markup + " " }); } catch { }
        if (!inserted && started === generation && sameTarget(target)) {
            notice("Le brouillon n’est pas accessible. Tu peux copier l’horodatage.");
            showPreview(target, time, format);
        }
    }

    function openClipboard() {
        if (!enabled()) return notice("Active les horodatages dans les réglages Midnightcord.");
        const scope = foreground();
        if (scope) showDate({ kind: "clipboard", accountId: scope.accountId }, dateInput(clock()));
    }

    function openComposer(context?: Place) {
        if (!readComposerPicker()) return;
        const scope = foreground(context);
        if (scope?.channelId) showDate({ kind: "draft", accountId: scope.accountId, channelId: scope.channelId }, dateInput(clock()));
    }

    function refresh() {
        invalidate();
        if (enabled() && hasComposer && readComposerPicker()) {
            try {
                removeButton ??= composer?.({ label: composerLabel, icon, backpackId: "SendTimestamps", backpackLabel: composerLabel, onPress: openComposer });
            } catch { }
        } else {
            const old = removeButton;
            removeButton = undefined;
            try { old?.(); } catch { }
        }
    }

    host.onAccountSwitch(accountId => { expectedAccount = isSnowflake(accountId) ? accountId : null; invalidate(); });
    host.onUnload(() => { active = false; refresh(); });

    return { hasComposer, copyLabel, openClipboard, refresh };
}
