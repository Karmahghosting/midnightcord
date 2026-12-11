/*
 * Midnightcord port of the GuildPickerDumper export workflow.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { strFromU8, Zip, ZipPassThrough } from "fflate";

import { isSnowflake } from "./portable-settings.mjs";

type Kind = "emojis" | "stickers";
type Format = "webp" | "png" | "apng" | "gif" | "json";
type Place = { guildId?: string | null; currentUserId?: string | null; };
type MenuContext = Place & { target: string; id: string; };
type Asset = { name: string; url: string; format: Format; };
type FileDownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type ReadResponse = { status: number; ok: boolean; text(): string; };

interface Host {
    platform?: string;
    ui?: {
        currentPlace?(): Place;
        addMenuAction?(options: {
            target: "guild";
            label: string;
            visible(context: MenuContext): boolean;
            onPress(context: MenuContext): void;
        }): () => void;
        choose?(options: { title: string; message: string; options: string[]; }): Promise<number>;
        offerFileDownload?(options: { filename: string; data: Uint8Array; }): Promise<FileDownloadResult>;
        toast?(text: string): void;
    };
    discord?: { get?(path: string): Promise<ReadResponse>; };
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    sleep?(milliseconds: number): Promise<void>;
    settings: { define(schema: {
        guildPickerDumperEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly guildPickerDumperEnabled: boolean; }; };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(cleanup: () => void): void;
}

const archiveLimit = 8 * 1024 * 1024;
const fileLimit = 1024 * 1024;
const listLimit = 512 * 1024;
const assetLimit = 120;
const chunkSize = 128 * 1024;
const archiveDate = new Date(1980, 0, 1);
const stickerFormats = [undefined, "png", "apng", "json", "gif"] as const;
const discordCdn = "https://cdn.discordapp.com";
const pngMagic = [137, 80, 78, 71, 13, 10, 26, 10];

class ExportError extends Error { }
class RateLimited extends Error { }

function safeName(value: unknown, fallback: string) {
    if (typeof value !== "string" || value.length > 128) return fallback;
    const name = Array.from(value.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "_").trim()).slice(0, 40).join("");
    return name || fallback;
}

function readAssets(text: string, guild: string, kind: Kind): Asset[] {
    if (typeof text !== "string" || text.length > listLimit) throw new ExportError("La liste des expressions est trop volumineuse.");
    const entries: unknown = JSON.parse(text);
    if (!Array.isArray(entries) || entries.length > 1000) throw new ExportError("Discord a renvoyé une liste d’expressions inattendue.");
    const assets: Asset[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
        if (!entry || !isSnowflake(entry.id) || seen.has(entry.id) || entry.available === false) continue;
        if (entry.guild_id !== undefined && entry.guild_id !== guild) continue;
        let format: Format | undefined;
        let url: string;
        if (kind === "emojis") {
            if (entry.managed === true || !Array.isArray(entry.roles) || entry.roles.length) continue;
            format = "webp";
            url = discordCdn + "/emojis/" + entry.id + ".webp?size=128" + (entry.animated === true ? "&animated=true" : "");
        } else {
            if (entry.type !== 2 || !Number.isInteger(entry.format_type)) continue;
            format = stickerFormats[entry.format_type];
            if (!format) continue;
            const host = format === "gif" ? "https://media.discordapp.net" : discordCdn;
            url = host + "/stickers/" + entry.id + "." + (format === "apng" ? "png" : format);
        }
        seen.add(entry.id);
        const label = safeName(entry.name, kind === "emojis" ? "emoji" : "sticker");
        assets.push({ name: label + "_" + entry.id + "." + format, url, format });
    }
    return assets;
}

function matches(bytes: Uint8Array, offset: number, ascii: string) {
    return bytes.length >= offset + ascii.length && Array.from(ascii).every((char, index) => bytes[offset + index] === char.charCodeAt(0));
}

function matchesPng(bytes: Uint8Array, animated: boolean) {
    if (bytes.length < 33 || !pngMagic.every((byte, index) => bytes[index] === byte) || !matches(bytes, 12, "IHDR")) return false;
    if (!animated) return true;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let offset = 33; offset + 12 <= bytes.length && offset < 65536;) {
        const length = view.getUint32(offset);
        if (length > bytes.length - offset - 12) return false;
        if (matches(bytes, offset + 4, "acTL")) return length === 8 && view.getUint32(offset + 8) > 0;
        if (matches(bytes, offset + 4, "IDAT")) return false;
        offset += length + 12;
    }
    return false;
}

function expectedContent(bytes: Uint8Array, format: Format) {
    switch (format) {
        case "webp": return bytes.length >= 20 && matches(bytes, 0, "RIFF") && matches(bytes, 8, "WEBP")
            && (matches(bytes, 12, "VP8 ") || matches(bytes, 12, "VP8L") || matches(bytes, 12, "VP8X"));
        case "gif": return bytes.length >= 13 && (matches(bytes, 0, "GIF89a") || matches(bytes, 0, "GIF87a"));
        case "png": return matchesPng(bytes, false);
        case "apng": return matchesPng(bytes, true);
        case "json": {
            try {
                const animation = JSON.parse(strFromU8(bytes));
                return animation && typeof animation.v === "string" && Array.isArray(animation.layers);
            } catch { return false; }
        }
    }
}

async function makeArchive(assets: readonly Asset[], download: NonNullable<Host["fetchBytes"]>, sleep: NonNullable<Host["sleep"]>, current: () => boolean) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let complete = false;
    const zip = new Zip((error, chunk, done) => {
        if (error) throw error;
        if (size + chunk.byteLength > archiveLimit) throw new ExportError("L’archive des expressions dépasse la limite de 8 Mio.");
        chunks.push(chunk);
        size += chunk.byteLength;
        complete = done;
    });
    try {
        for (const asset of assets) {
            if (!current()) return;
            const budget = Math.min(fileLimit, archiveLimit - size);
            if (budget <= 0) throw new ExportError("L’archive des expressions dépasse la limite de 8 Mio.");
            const response = await download(asset.url, { maxBytes: budget });
            if (!current()) return;
            if (response.status === 429) throw new RateLimited();
            const { body } = response;
            if (response.status !== 200 || !(body instanceof Uint8Array) || body.byteLength > budget || !expectedContent(body, asset.format))
                throw new ExportError("Une expression est indisponible ou son format est inattendu.");
            const item = new ZipPassThrough(asset.name);
            item.mtime = archiveDate;
            zip.add(item);
            for (let start = 0; start < body.byteLength; start += chunkSize) {
                if (start) await sleep(0);
                if (!current()) return;
                const end = Math.min(body.byteLength, start + chunkSize);
                item.push(body.subarray(start, end), end === body.byteLength);
            }
        }
        zip.end();
        if (!complete || !current()) return;
        const output = new Uint8Array(size);
        let cursor = 0;
        for (const chunk of chunks) {
            output.set(chunk, cursor);
            cursor += chunk.byteLength;
        }
        return output;
    } finally { zip.terminate(); }
}

export function registerGuildPickerDumper(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui, discord } = host;
    if (host.platform !== "windows" || typeof ui?.currentPlace !== "function" || typeof ui.addMenuAction !== "function"
        || typeof ui.choose !== "function" || typeof ui.offerFileDownload !== "function" || typeof ui.toast !== "function"
        || typeof discord?.get !== "function" || typeof host.fetchBytes !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const choose = ui.choose.bind(ui);
    const save = ui.offerFileDownload.bind(ui);
    const toast = ui.toast.bind(ui);
    const get = discord.get.bind(discord);
    const download = host.fetchBytes.bind(host);
    const sleep = host.sleep.bind(host);
    let active = true;
    let generation = 0;
    let busy = false;
    let coolingUntil = 0;
    function invalidate() { generation++; }
    const settings = host.settings.define({
        guildPickerDumperEnabled: {
            type: "switch", title: "Exporter les émojis et stickers du serveur actif", default: defaults.enabled === true, onChange: invalidate
        }
    });

    function selected(context: MenuContext) {
        if (!active || settings.guildPickerDumperEnabled !== true || context.target !== "guild" || !isSnowflake(context.id)) return;
        try {
            const place = ui!.currentPlace!();
            if (place.guildId === context.id && isSnowflake(place.currentUserId)
                && (context.guildId == null || context.guildId === place.guildId)
                && (context.currentUserId == null || context.currentUserId === place.currentUserId)) return place.currentUserId;
        } catch { }
    }

    async function exportSelected(context: MenuContext, kind: Kind) {
        const account = selected(context);
        if (!account) return;
        if (busy) { toast("Un export est déjà ouvert."); return; }
        if (now() < coolingUntil) { toast("Discord limite les exportations. Réessaie dans une minute."); return; }
        const guild = context.id;
        const openedIn = generation;
        const current = () => generation === openedIn && selected(context) === account;
        const title = kind === "emojis" ? "Exporter les émojis" : "Exporter les stickers";
        let result: Uint8Array | undefined;
        busy = true;
        try {
            if (await choose({
                title, message: "Télécharger les expressions disponibles du serveur actif dans un ZIP de 8 Mio maximum ?",
                options: ["Télécharger", "Annuler"]
            }) !== 0 || !current()) return;
            const response = await get("/guilds/" + guild + "/" + kind);
            if (!current()) return;
            if (response.status === 429) throw new RateLimited();
            if (response.status !== 200 || !response.ok) throw new ExportError("Discord n’a pas donné accès aux expressions du serveur.");
            const assets = readAssets(response.text(), guild, kind);
            if (!assets.length) throw new ExportError("Aucune expression disponible à exporter.");
            if (assets.length > assetLimit) throw new ExportError("Le serveur dépasse la limite de 120 expressions par export.");
            result = await makeArchive(assets, download, sleep, current);
            if (!result || !current()) return;
            const outcome = await save({ filename: kind + "_" + guild + ".zip", data: result });
            if (!current() || outcome === "cancelled") return;
            if (outcome === "saved") toast("Archive enregistrée (" + assets.length + (assets.length === 1 ? " expression)." : " expressions)."));
            else if (outcome === "exists") toast("Ce fichier existe déjà. Choisis un autre nom.");
            else toast("Le sélecteur Sunbird n’a pas enregistré l’archive.");
        } catch (error) {
            if (current()) {
                if (error instanceof RateLimited) {
                    coolingUntil = now() + 60_000;
                    toast("Discord limite les exportations. Réessaie dans une minute.");
                } else toast(error instanceof ExportError ? error.message : "Impossible de préparer l’archive des expressions.");
            }
        } finally {
            result?.fill(0);
            busy = false;
        }
    }

    host.onAccountSwitch(invalidate);
    const removeEmoji = ui.addMenuAction({
        target: "guild", label: "Exporter les émojis en ZIP", visible: context => Boolean(selected(context)),
        onPress: context => exportSelected(context, "emojis")
    });
    const removeSticker = ui.addMenuAction({
        target: "guild", label: "Exporter les stickers en ZIP", visible: context => Boolean(selected(context)),
        onPress: context => exportSelected(context, "stickers")
    });
    host.onUnload(() => {
        active = false;
        invalidate();
        try { removeEmoji(); } finally { removeSticker(); }
    });
    return { title: "GuildPickerDumper", description: "Exporte sur demande les émojis ou stickers disponibles du serveur actif." };
}
