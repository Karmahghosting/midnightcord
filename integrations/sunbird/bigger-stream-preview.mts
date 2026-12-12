/*
 * Midnightcord port of BiggerStreamPreview.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Place = { accountId: string; guildId: string | null; channelId: string; };
type Voice = { userId: string; guildId: string | null; channelId: string | null; streaming: boolean; };
type Stream = { seen: number; };
type Room = { place: Place; streaming: Map<string, Stream>; };
type Selection = { room: Room; owner: string; stream: Stream; };
type Menu = { target: string; id: string; currentUserId?: string | null; userId?: string; };
type Page = { revoke(): void; };

interface Host {
    settings: { define(schema: { biggerStreamPreviewEnabled: {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }; }): { readonly biggerStreamPreviewEnabled: boolean; }; };
    discord?: {
        getForForeground?(accountId: string, path: string): Promise<{ ok: boolean; status: number; text(): string; }>;
    };
    gateway?: { ready?: unknown; voiceStateUpdate?: unknown; voiceStateUpdateBatch?: unknown; };
    on?(signal: unknown, handler: (event: unknown) => void): void;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
        supportsPageImages?: true;
        supportsRevocablePageOnClose?: true;
        addMenuAction?(options: {
            target: "user"; label: string; visible(context: Menu): boolean; onPress(context: Menu): void;
        }): (() => void);
        openRevocablePage?(options: {
            title: string; sections: { type: "image"; url: string; width: number; height: number; }[]; onClose(): void;
        }): Page;
        toast?(text: string): void;
    };
}

const maxStreams = 64;
const maxBatch = 128;
const streamTtl = 30 * 60_000;
const maxResponse = 4_096;
const title = "Aperçu du partage d’écran";
const failure = "Impossible d’afficher l’aperçu du partage.";

function record(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function voiceState(value: unknown): Voice | undefined {
    const row = record(value);
    if (!row || !isSnowflake(row.user_id) || (row.channel_id !== null && !isSnowflake(row.channel_id))
        || (row.guild_id != null && !isSnowflake(row.guild_id))) return;
    return { userId: row.user_id, channelId: row.channel_id, guildId: row.guild_id ?? null, streaming: row.self_stream === true };
}

function samePlace(before: Place, after: Place | undefined) {
    return before.accountId === after?.accountId && before.channelId === after.channelId && before.guildId === after.guildId;
}

function fresh(seen: number, now: number) {
    return Number.isFinite(now) && now >= seen && now - seen <= streamTtl;
}

function streamKey({ guildId, channelId }: Place, owner: string) {
    return guildId ? `guild:${guildId}:${channelId}:${owner}` : `call:${channelId}:${owner}`;
}

function previewUrl(text: string, key: string) {
    if (typeof text !== "string" || text.length > maxResponse) return;
    const url = record(JSON.parse(text))?.url;
    if (typeof url !== "string" || url.length > 320) return;
    const match = /^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/streams\/([A-Za-z\d:%]+)\/[A-Fa-f\d]{16,64}(?:\.(?:png|jpe?g|webp))?(?![\s\S])/.exec(url);
    if (match?.[1].replace(/%3a/gi, ":") === key) return url;
}

export function registerBiggerStreamPreview(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { discord, gateway, ui } = host;
    if (typeof discord?.getForForeground !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.addMenuAction !== "function" || typeof ui.openRevocablePage !== "function"
        || ui.supportsPageImages !== true || ui.supportsRevocablePageOnClose !== true || typeof ui.toast !== "function"
        || typeof host.on !== "function" || gateway?.voiceStateUpdate == null
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const get = discord.getForForeground.bind(discord);
    const where = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const toast = ui.toast.bind(ui);
    let active = true;
    let trackedAccount: string | null | undefined;
    let room: Room | undefined;
    let offered: Selection | undefined;
    let page: { ticket: object; selection: Selection; view: Page; } | undefined;
    let reading = false;
    const settings = host.settings.define({
        biggerStreamPreviewEnabled: {
            type: "switch", title: "Agrandir les aperçus des partages d’écran", default: defaults.enabled === true, onChange: clearRoom
        }
    });

    function foreground(): Place | undefined {
        if (!active || settings.biggerStreamPreviewEnabled !== true) return;
        try {
            const view = where();
            if (isSnowflake(view?.currentUserId) && isSnowflake(view.channelId)
                && (trackedAccount === undefined || trackedAccount === view.currentUserId)
                && (view.guildId == null || isSnowflake(view.guildId))) {
                return { accountId: view.currentUserId, channelId: view.channelId, guildId: view.guildId ?? null };
            }
        } catch { }
    }

    function closePage() {
        const previous = page;
        page = undefined;
        previous?.view.revoke();
    }

    function clearRoom() {
        room = undefined;
        offered = undefined;
        closePage();
    }

    function syncRoom() {
        const place = foreground();
        if (room && !samePlace(room.place, place)) clearRoom();
        return place;
    }

    function observe(voices: Voice[]) {
        const place = syncRoom();
        if (!place) return;
        for (const voice of voices) {
            if (voice.userId !== place.accountId || voice.guildId !== place.guildId) continue;
            if (voice.channelId === place.channelId) room ??= { place, streaming: new Map() };
            else clearRoom();
        }
        if (!room) return;
        const time = now();
        for (const voice of voices) {
            if (voice.userId === place.accountId || voice.guildId !== place.guildId) continue;
            if (voice.channelId !== place.channelId || !voice.streaming || !Number.isFinite(time)) {
                room.streaming.delete(voice.userId);
                if (page?.selection.owner === voice.userId) closePage();
                continue;
            }
            const stream = room.streaming.get(voice.userId);
            if (stream && fresh(stream.seen, time)) stream.seen = time;
            else {
                if (room.streaming.size >= maxStreams) {
                    for (const [owner, snapshot] of room.streaming) {
                        if (!fresh(snapshot.seen, time)) room.streaming.delete(owner);
                    }
                }
                if (room.streaming.size < maxStreams) room.streaming.set(voice.userId, { seen: time });
            }
        }
    }

    function selected(context: Menu): Selection | undefined {
        const place = syncRoom();
        if (!place || !room || context.target !== "user" || !isSnowflake(context.id) || context.id === place.accountId
            || context.currentUserId !== place.accountId || (context.userId !== undefined && context.userId !== context.id)) return;
        const stream = room.streaming.get(context.id);
        if (stream && fresh(stream.seen, now())) return { room, owner: context.id, stream };
    }

    function current(selection: Selection) {
        return samePlace(selection.room.place, syncRoom()) && room === selection.room
            && room.streaming.get(selection.owner) === selection.stream && fresh(selection.stream.seen, now());
    }

    async function read(selection: Selection) {
        if (reading || !current(selection)) return;
        reading = true;
        try {
            closePage();
            const place = selection.room.place;
            const key = streamKey(place, selection.owner);
            const response = await get(place.accountId, `/streams/${key}/preview`);
            if (!current(selection)) return;
            if (response.status === 404) { toast("Discord ne fournit aucun aperçu pour ce partage."); return; }
            if (response.status === 429) { toast("Discord limite les demandes d’aperçu. Réessaie dans un moment."); return; }
            const url = response.ok === true && response.status === 200 ? previewUrl(response.text(), key) : undefined;
            if (!current(selection)) return;
            if (!url) { toast(failure); return; }
            const ticket = {};
            const view = open({
                title, sections: [{ type: "image", url, width: 512, height: 288 }],
                onClose() { if (page?.ticket === ticket) page = undefined; }
            });
            if (current(selection)) page = { ticket, selection, view };
            else view.revoke();
        } catch {
            if (current(selection)) toast(failure);
        } finally {
            reading = false;
        }
    }

    const removeMenu = ui.addMenuAction({
        target: "user",
        label: "Agrandir l’aperçu du partage",
        visible(context) {
            offered = selected(context);
            return offered !== undefined;
        },
        onPress(context) {
            const fromMenu = offered;
            offered = undefined;
            const fromClick = selected(context);
            if (fromMenu && fromClick && fromMenu.room === fromClick.room && fromMenu.owner === fromClick.owner
                && fromMenu.stream === fromClick.stream) void read(fromMenu);
        }
    });
    host.on(gateway.voiceStateUpdate, event => {
        if (!active || settings.biggerStreamPreviewEnabled !== true) return;
        const voice = voiceState(event);
        if (voice) observe([voice]);
    });
    if (gateway.voiceStateUpdateBatch != null) host.on(gateway.voiceStateUpdateBatch, event => {
        if (!active || settings.biggerStreamPreviewEnabled !== true) return;
        const values = Array.isArray(event) ? event : record(event)?.voice_states;
        if (Array.isArray(values) && values.length <= maxBatch) {
            observe(values.map(voiceState).filter(voice => voice !== undefined));
        }
    });
    if (gateway.ready != null) host.on(gateway.ready, event => {
        const place = syncRoom();
        if (place && record(record(event)?.user)?.id === place.accountId) clearRoom();
    });
    host.onAccountSwitch(id => {
        trackedAccount = isSnowflake(id) ? id : null;
        clearRoom();
    });
    host.onUnload(() => {
        if (!active) return;
        active = false;
        clearRoom();
        removeMenu();
    });
    return { title: "BiggerStreamPreview", description: "Agrandit l’aperçu du partage d’une personne dans le salon vocal ouvert." };
}
