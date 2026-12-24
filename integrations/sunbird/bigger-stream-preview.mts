/*
 * Midnightcord port of BiggerStreamPreview.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Place = { accountId: string; guildId: string | null; channelId: string; };
type Voice = { userId: string; guildId: string | null; channelId: string | null; streaming: boolean; username?: string; };
type Stream = { seen: number; username?: string; };
type Room = { place: Place; streaming: Map<string, Stream>; };
type Selection = { room: Room; owner: string; stream: Stream; };
type Menu = { target: string; id: string; currentUserId?: string | null; userId?: string; channelId?: string; guildId?: string; };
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
            target: "user" | "channel"; label: string; visible(context: Menu): boolean; onPress(context: Menu): void;
        }): (() => void);
        choose?(options: { title: string; options: string[]; }): Promise<number>;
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
    const user = record(record(row.member)?.user);
    const username = user?.id === row.user_id && typeof user.username === "string" && /^[a-z0-9._]{2,32}$/.test(user.username)
        ? user.username : undefined;
    return { userId: row.user_id, channelId: row.channel_id, guildId: row.guild_id ?? null, streaming: row.self_stream === true, username };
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
    let offeredRoom: Selection[] | undefined;
    let choosing: object | undefined;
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
        offeredRoom = choosing = undefined;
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
            if (stream && fresh(stream.seen, time)) {
                stream.seen = time;
                stream.username = voice.username ?? stream.username;
            }
            else {
                if (room.streaming.size >= maxStreams) {
                    for (const [owner, snapshot] of room.streaming) {
                        if (!fresh(snapshot.seen, time)) room.streaming.delete(owner);
                    }
                }
                if (room.streaming.size < maxStreams) room.streaming.set(voice.userId, { seen: time, username: voice.username });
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
                title, sections: [{ type: "image", url, width: 1280, height: 720 }],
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

    function roomStreams(context: Menu) {
        const place = syncRoom();
        if (!place || !room || context.target !== "channel" || context.currentUserId !== place.accountId
            || context.id !== place.channelId || (context.channelId != null && context.channelId !== place.channelId)
            || (context.guildId != null && context.guildId !== place.guildId)) return;
        const streams: Selection[] = [];
        for (const [owner, stream] of room.streaming) {
            if (fresh(stream.seen, now())) streams.push({ room, owner, stream });
        }
        if (streams.length === 1 || (streams.length && ui.choose)) return streams;
    }

    async function chooseStream(options: Selection[]) {
        if (choosing || reading) return;
        if (options.length === 1) return read(options[0]);
        if (!ui.choose) return;
        const ticket = choosing = {};
        try {
            const index = await ui.choose({
                title: "Choisir un partage d’écran",
                options: options.map(({ owner, stream }) => stream.username ? "@" + stream.username : "Utilisateur " + owner)
            });
            const selected = Number.isSafeInteger(index) ? options[index] : undefined;
            if (choosing === ticket && selected && current(selected)) await read(selected);
        } catch { /* The picker may close during navigation. */ }
        finally { if (choosing === ticket) choosing = undefined; }
    }

    const removeRoomMenu = ui.addMenuAction({
        target: "channel",
        label: "Agrandir un partage de ce salon",
        visible(context) {
            offeredRoom = roomStreams(context);
            return !!offeredRoom;
        },
        onPress(context) {
            const before = offeredRoom;
            offeredRoom = undefined;
            const after = roomStreams(context);
            if (!before || !after || before.length !== after.length
                || before.some((entry, i) => entry.stream !== after[i].stream || entry.room !== after[i].room)) return;
            void chooseStream(before);
        }
    });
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
                && fromMenu.stream === fromClick.stream) {
                choosing = undefined;
                void read(fromMenu);
            }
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
        removeRoomMenu();
    });
    return { title: "BiggerStreamPreview", description: "Agrandit l’aperçu du partage d’une personne dans le salon vocal ouvert." };
}
