/*
 * Midnightcord port of the MessageColors plugin's color preview.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { transformOutsideCode } from "./outgoing-text.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type SettingsKey = "messageColorsEnabled" | "messageColorsEnableShortHexCodes";
type Remover = (() => void) & { update?(): void; };
type Preview = { text: string; color?: number; };

interface Context {
    messageId: string;
    channelId?: string | null;
    message?: { id: string; channel_id?: string; content?: string; };
}

interface Host {
    settings: { define(schema: Record<SettingsKey, Switch>): Readonly<Record<SettingsKey, boolean>>; };
    ui: { addMessageAccessory?(options: { placement: "content"; render(context: Context): Preview | undefined; }): Remover; };
    onUnload?(cleanup: () => void): void;
}

const tokens = new RegExp([
    /\\[^\r\n]|\|\|/.source,
    /!?\[(?:\\[^\r\n]|[^\[\]\\\r\n]|\[[^\[\]\r\n]{0,1024}\]){0,1024}\]\((?:\\[^\r\n]|[^()\\\r\n]|\([^()\r\n]{0,2048}\)){0,2048}\)/.source,
    /<[^<>\r\n]{1,2048}>|\b(?:[a-z][a-z0-9+.-]{0,20}:\/\/|www\.|discord\.(?:gg|com)\/)[^\s<>`]+/.source,
    /(#(?:[\da-f]{6}|[\da-f]{3})(?![\p{L}\p{M}\p{N}_])|\b(?:rgba?|hsl)\([ \t\d°%.,+/-]{1,80}\))/u.source
].join("|"), "giu");
const maxMessageLength = 8_000;

function colorValue(red: number, green: number, blue: number, alpha = 1) {
    return Math.round(alpha * 255) * 0x1000000
        + Math.round(red) * 0x10000 + Math.round(green) * 0x100 + Math.round(blue);
}

function hslColor(values: string[]) {
    const [hueText, saturationText, lightnessText] = values;
    if (values.length !== 3 || !/^\d{1,6}°?$/.test(hueText) || !/^\d{1,3}%$/.test(saturationText)
        || !/^\d{1,3}%$/.test(lightnessText)) return;
    const hue = Number.parseInt(hueText, 10) % 360 / 60;
    const saturation = Number.parseInt(saturationText, 10) / 100;
    const lightness = Number.parseInt(lightnessText, 10) / 100;
    if (saturation > 1 || lightness > 1) return;

    const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
    const intermediate = chroma * (1 - Math.abs(hue % 2 - 1));
    const offset = lightness - chroma / 2;
    const [r, g, b] = [
        [chroma, intermediate, 0], [intermediate, chroma, 0], [0, chroma, intermediate],
        [0, intermediate, chroma], [intermediate, 0, chroma], [chroma, 0, intermediate]
    ][Math.floor(hue)];
    return colorValue((r + offset) * 255, (g + offset) * 255, (b + offset) * 255);
}

function rgbColor(type: string, values: string[]) {
    const [red, green, blue, alpha] = values;
    if (values.length !== (type === "rgba" ? 4 : 3)
        || ![red, green, blue].every(value => /^\d{1,3}$/.test(value) && Number(value) <= 255)
        || (alpha !== undefined && (!/^(?:0?(?:\.\d+)?|1(?:\.0+)?)$/.test(alpha) || !alpha))) return;
    return colorValue(Number(red), Number(green), Number(blue), alpha === undefined ? 1 : Number(alpha));
}

function parseColor(literal: string, shortHex: boolean) {
    if (literal.startsWith("#")) {
        const hex = literal.slice(1);
        if (hex.length === 3 && !shortHex) return;
        const expanded = hex.length === 3 ? hex.replace(/./g, "$&$&") : hex;
        return 0xff000000 + Number.parseInt(expanded, 16);
    }

    const start = literal.indexOf("(");
    const type = literal.slice(0, start).toLowerCase();
    const values = literal.slice(start + 1, -1).trim().split(/[ \t]*[,/][ \t]*|[ \t]+/);
    return type === "hsl" ? hslColor(values) : rgbColor(type, values);
}

function previewColor(text: string, shortHex: boolean): Preview | undefined {
    let preview: Preview | undefined;
    let inSpoiler = false;
    // Code is shielded by the shared scanner. Spoilers can span multiple
    // prose segments, including an inline code span, so keep their shared state.
    transformOutsideCode(text, plain => {
        if (preview) return plain;
        for (const match of plain.matchAll(tokens)) {
            if (match[0] === "||") inSpoiler = !inSpoiler;
            const literal = match[1];
            if (inSpoiler || !literal || /[\p{L}\p{M}\p{N}_#/.]/u.test(plain[match.index - 1] ?? "")) continue;
            const color = parseColor(literal, shortHex);
            if (color === undefined) continue;
            const visible = "◼ " + literal;
            preview = color < 0x1000000 ? { text: visible + " (transparent)" } : { text: visible, color };
            break;
        }
        return plain;
    });
    return preview;
}

export function registerMessageColors(host: Host, defaults: { enabled?: boolean; enableShortHexCodes?: boolean; } = {}) {
    if (typeof host.ui.addMessageAccessory !== "function" || typeof host.onUnload !== "function") return;
    const addAccessory = host.ui.addMessageAccessory.bind(host.ui);
    let active = true;
    let remove: Remover | undefined;

    function clear() {
        const previous = remove;
        remove = undefined;
        previous?.();
    }

    const settings = host.settings.define({
        messageColorsEnabled: {
            type: "switch", title: "Afficher un aperçu des couleurs dans les messages", default: defaults.enabled === true, onChange: refresh
        },
        messageColorsEnableShortHexCodes: {
            type: "switch", title: "Reconnaître les couleurs courtes comme #39f", default: defaults.enableShortHexCodes !== false, onChange: refresh
        }
    });

    function refresh() {
        if (!active || settings.messageColorsEnabled !== true) {
            clear();
            return;
        }
        if (remove?.update) {
            remove.update();
            return;
        }
        clear();
        remove = addAccessory({
            placement: "content",
            render({ message, messageId, channelId }) {
                if (!active || settings.messageColorsEnabled !== true || !messageId || message?.id !== messageId
                    || (channelId && message.channel_id !== channelId)) return;
                const { content } = message;
                if (typeof content !== "string" || !content || content.length > maxMessageLength) return;
                return previewColor(content, settings.messageColorsEnableShortHexCodes === true);
            }
        });
    }

    host.onUnload(() => {
        active = false;
        clear();
    });
    return {
        title: "Couleurs des messages",
        description: "Affiche un aperçu de la première couleur HEX, RGB, RGBA ou HSL reconnue sous le message.",
        refresh
    };
}
