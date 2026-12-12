/*
 * Midnightcord port of the ShowTimeoutDuration plugin.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

interface MessageContext {
    messageId: string;
    message?: {
        id: string;
        webhook_id?: string | null;
        author?: { bot?: boolean; };
        member?: { communication_disabled_until?: string | null; };
    };
}

interface Remover {
    (): void;
    update?(messageId?: string): void;
}

interface Host {
    settings: {
        define(schema: {
            showTimeoutDurationEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            showTimeoutDurationDisplayStyle: {
                type: "select"; title: string; default: string; options: { value: string; label: string; }[]; onChange(): void;
            };
        }): { readonly showTimeoutDurationEnabled: boolean; readonly showTimeoutDurationDisplayStyle: string; };
    };
    ui: {
        isNativeDesktopMessageAccessory?: true;
        supportsMessageAccessoryHeader?: boolean;
        addMessageAccessory?(options: {
            placement: "header";
            render(context: MessageContext): { text: string; markup?: true; } | undefined;
        }): Remover;
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): Remover;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (userId: string) => void): void;
}

// Original settings values, kept for Cloud preference import.
const inline = "ssalggnikool";
const menu = "tooltip";
const isoTimestamp = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/;

function cachedDeadline({ message, messageId }: MessageContext, now: number) {
    if (!message || message.id !== messageId || !isSnowflake(messageId)
        || message.author?.bot || message.webhook_id || !Number.isFinite(now)) return;
    const raw = message.member?.communication_disabled_until;
    const match = typeof raw === "string" && isoTimestamp.exec(raw);
    if (!match) return;
    const [, calendar, clock, fraction = "", zone] = match;
    const date = new Date(`${calendar}T00:00:00.000Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== calendar) return;
    const milliseconds = fraction.slice(0, 3).padEnd(3, "0");
    const deadline = new Date(`${calendar}T${clock}.${milliseconds}${zone}`);
    if (deadline.getTime() > now) return deadline;
}

function formatDuration(seconds: number) {
    const days = Math.floor(seconds / 86_400);
    const hours = Math.floor(seconds / 3_600) % 24;
    const minutes = Math.floor(seconds / 60) % 60;
    const remainder = seconds % 60;
    const parts = [days && `${days} j`, hours && `${hours} h`, minutes && `${minutes} min`, remainder && `${remainder} s`];
    return parts.filter(Boolean).join(" ");
}

function formatDeadline(deadline: Date) {
    const pad = (part: number) => String(part).padStart(2, "0");
    const date = [deadline.getDate(), deadline.getMonth() + 1, deadline.getFullYear()].map(pad).join("/");
    const time = [deadline.getHours(), deadline.getMinutes(), deadline.getSeconds()].map(pad).join(":");
    return `${date} à ${time}`;
}

export function registerShowTimeoutDuration(
    host: Host,
    preferences: { enabled?: boolean; displayStyle?: string; } = {},
    now = Date.now
) {
    const { ui } = host;
    const native = ui.isNativeDesktopMessageAccessory === true;
    const canDrawHeader = typeof ui.addMessageAccessory === "function" && (!native || ui.supportsMessageAccessoryHeader === true);
    const styles: { value: string; label: string; }[] = [];
    if (canDrawHeader) styles.push({ value: inline, label: "Dans l’en-tête du message" });
    if (typeof ui.addMessageAction === "function" && typeof ui.showSheet === "function") {
        styles.push({ value: menu, label: "Dans le menu du message" });
    }
    if (!styles.length) return;

    let active = true;
    let accessory: Remover | undefined;
    const redraw = () => { if (active) accessory?.update?.(); };
    function displayStyle(value?: string) {
        return styles.find(style => style.value === value)?.value ?? styles[0].value;
    }
    const settings = host.settings.define({
        showTimeoutDurationEnabled: {
            type: "switch", title: "Afficher la durée du timeout", default: preferences.enabled === true, onChange: redraw
        },
        showTimeoutDurationDisplayStyle: {
            type: "select", title: "Affichage de la durée du timeout",
            default: displayStyle(preferences.displayStyle), options: styles, onChange: redraw
        }
    });

    function enabled(style: string) {
        return active && settings.showTimeoutDurationEnabled === true && style === displayStyle(settings.showTimeoutDurationDisplayStyle);
    }
    // Classic also exposes remaining time from its tooltip in the inline mode.
    const showDurationAction = () => enabled(menu) || (native && enabled(inline));
    accessory = canDrawHeader ? ui.addMessageAccessory!({
        placement: "header",
        render(context) {
            if (!enabled(inline)) return;
            const deadline = cachedDeadline(context, now());
            if (deadline) {
                // Native header pieces draw plain text, including for grouped rows.
                if (native) return { text: "Fin du timeout · " + formatDeadline(deadline) };
                return { text: `Fin du timeout enregistrée · <t:${Math.ceil(deadline.getTime() / 1_000)}:R>`, markup: true };
            }
        }
    }) : undefined;
    const action = typeof ui.showSheet === "function" ? ui.addMessageAction?.({
        label: "Afficher la durée du timeout",
        visible: context => showDurationAction() && !!cachedDeadline(context, now()),
        onPress(context) {
            if (!showDurationAction()) return;
            const openedAt = now();
            const deadline = cachedDeadline(context, openedAt);
            if (!deadline) return;
            const remaining = formatDuration(Math.ceil((deadline.getTime() - openedAt) / 1_000));
            void ui.showSheet?.({
                title: "Durée du timeout",
                text: `Temps restant estimé · ${remaining}\nFin enregistrée le ${formatDeadline(deadline)}.`,
                options: ["Fermer"]
            }).catch(() => undefined);
        }
    }) : undefined;
    host.onAccountSwitch?.(redraw);
    host.onUnload?.(() => {
        if (!active) return;
        active = false;
        accessory?.();
        action?.();
    });
    return {
        title: "Durée du timeout",
        description: "Affiche la fin du timeout lorsqu’elle est fournie avec le message par Discord.",
        refresh: redraw
    };
}
