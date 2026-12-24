/*
 * Midnightcord port of NoMosaic by AutumnVN.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { type ImagePageHost, type ImageSection, registerVerifiedImagePages, sourceImage } from "./fix-images-quality.mts";
import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

interface Host extends ImagePageHost {
    hook?(signal: unknown, handler: { before(event: unknown): unknown; }): void;
    settings: { define(schema: {
        noMosaicEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly noMosaicEnabled: boolean; }; };
}

// One full-width image per row. Only the displayed pair is sent to the
// native viewer, even for long messages with many large attachments.
const perPage = 2;
const componentsV2 = 1 << 15;
const hidden = (nonVisibleLogMessageFlags & ~componentsV2) | (1 << 3) | (1 << 9) | (1 << 13) | (1 << 17);

function object(value: unknown) {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

// Keep every original item (including spoilers and accessibility metadata).
// Reserve unique IDs for the extra rows without renumbering interactive controls.
function splitGalleries(rows: unknown[]) {
    const ids = new Set<number>();
    let remaining = 40;
    let added = 0;
    function inspect(items: unknown[], depth = 0, allowGalleries = true): boolean {
        if (depth > 2 || !items.length || items.length > remaining) return false;
        for (const value of items) {
            const row = object(value);
            if (!row || --remaining < 0 || !Number.isInteger(row.type)) return false;
            const { id, type, components, accessory } = row;
            if (id !== undefined) {
                if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > 0xffffffff || ids.has(id)) return false;
                ids.add(id);
            }
            if (type === 17 && depth !== 0) return false;
            if (components != null && (!Array.isArray(components) || !inspect(components, depth + 1, type === 17))) return false;
            if (accessory != null && !inspect([accessory], depth + 1, false)) return false;
            if (type !== 12) continue;
            const gallery = row.items;
            if (!allowGalleries || components != null || accessory != null || !Array.isArray(gallery)
                || !gallery.length || gallery.length > 10 || gallery.some(item => typeof object(object(item)?.media)?.url !== "string")) return false;
            added += gallery.length - 1;
        }
        return true;
    }
    if (!inspect(rows) || !added || added > remaining) return;
    let next = 1;
    function expand(items: unknown[]) {
        const output: Record<string, unknown>[] = [];
        for (const value of items) {
            const row = value as Record<string, unknown>;
            if (row.type === 17 && Array.isArray(row.components)) output.push({ ...row, components: expand(row.components) });
            else if (row.type === 12 && Array.isArray(row.items) && row.items.length > 1) {
                for (const [index, item] of row.items.entries()) {
                    while (ids.has(next)) next++;
                    output.push({ ...row, ...(index && { id: next++ }), items: [item] });
                }
            } else output.push(row);
        }
        return output;
    }
    return expand(rows);
}

export function registerNoMosaic(host: Host, defaults: { enabled?: boolean; } = {}) {
    let refresh: (() => void) | undefined;
    const installed = registerVerifiedImagePages(host, {
        label: "Afficher les images en colonne", minimum: 2, pickOne: false,
        activate(reset, here) {
            let registered = false;
            const settings = host.settings.define({
                noMosaicEnabled: {
                    type: "switch", title: "Afficher les galeries en colonne et ajouter la vue verticale au menu des images",
                    default: defaults.enabled === true, onChange() { reset(); refresh?.(); }
                }
            });
            refresh = () => {
                const signal = host.gateway?.messageCreate;
                if (registered || signal == null || !host.hook || !settings.noMosaicEnabled) return;
                try {
                    host.hook(signal, { before(event) {
                        const row = object(event);
                        if (!settings.noMosaicEnabled || !row || !Array.isArray(row.components)) return;
                        const { id: message, channel_id: channel, guild_id: guild = null, flags, type } = row;
                        const author = object(row.author)?.id;
                        if (!isSnowflake(message) || !isSnowflake(channel) || !isSnowflake(author) || (guild !== null && !isSnowflake(guild))
                            || (type !== 0 && type !== 19) || typeof flags !== "number" || !Number.isInteger(flags)
                            || flags < 0 || flags > 0xffffffff || !(flags & componentsV2) || flags & hidden
                            || row.deleted || row.deleted_at != null || row.hidden || row.redacted || row.ephemeral) return;
                        const account = host.ui?.currentPlace?.().currentUserId;
                        if (!isSnowflake(account) || account === author || !here({ account, channel, guild, message, author })) return;
                        const components = splitGalleries(row.components);
                        if (components) return { ...row, components };
                    } });
                    registered = true;
                } catch { /* Older runtimes can still open the gallery from the message menu. */ }
            };
            return () => settings.noMosaicEnabled === true;
        },
        sections(images, offset, move) {
            const sections: ImageSection[] = [];
            for (let i = offset; i < Math.min(offset + perPage, images.length); i++) {
                const image = sourceImage(images[i], 1280);
                if (image.type === "image") {
                    sections.push({ ...image, title: `${i + 1}/${images.length} · ${image.title}` });
                }
            }
            const buttons = [];
            if (offset > 0) buttons.push({ label: "Page précédente", onPress: () => move(offset - perPage) });
            if (offset + perPage < images.length) buttons.push({ label: "Page suivante", onPress: () => move(offset + perPage) });
            if (buttons.length) sections.push({ type: "buttons", buttons });
            return sections;
        }
    });
    if (!installed) return;
    refresh?.();
    return {
        title: "NoMosaic", refresh,
        description: "Sépare les nouvelles galeries Components V2 du salon actif et ouvre les images jointes en colonne depuis le menu."
    };
}
