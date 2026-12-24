/* Midnightcord port of the ImageZoom lens. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { bindNativeLibrary, type NativeLibrary, type NativeLibraryLoader } from "./native-library.mts";
import { base64 } from "@scure/base";

import {
    type DiscordImageCandidate, type DiscordImageReply, type ImageMessageScope,
    matchesDiscordImage, parseDiscordImageReply, readDiscordAttachedImages, sameDiscordImage, sameDiscordImageMetadata
} from "./discord-attached-image.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, originalUrl } from "./uncompressed-images.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & { messageId: string; message?: unknown; };
type Scope = ImageMessageScope & { account: string; };
type Selection = { scope: Scope; images: DiscordImageCandidate[]; };
type Change = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Defaults = {
    enabled?: boolean; saveZoomValues?: boolean; invertScroll?: boolean; square?: boolean;
    nearestNeighbour?: boolean; zoom?: number; size?: number; zoomSpeed?: number;
};
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Bounds = { min: number; max: number; };
type Numeric = { type: "number"; title: string; default: number; writable: true; onChange(): void; } & Bounds;
type Definitions = {
    imageZoomEnabled: Switch; imageZoomSaveValues: Switch; imageZoomInvertScroll: Switch;
    imageZoomSquare: Switch; imageZoomNearestNeighbour: Switch; imageZoomFactor: Numeric;
    imageZoomDiameter: Numeric; imageZoomSpeed: Numeric;
};
type Values = { readonly [K in keyof Definitions]: Definitions[K]["default"]; };
type Lens = { zoom: number; diameter: number; };
type OpenViewer = { library: number; id: string; scope: Scope; base: Lens; last: Lens; remember: boolean; };

interface Host {
    platform?: string;
    settings: { define(schema: Definitions): Values; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    native?: NativeLibraryLoader & {
        call?(id: number, entry: string, input: string): string | undefined;
    };
    discord?: { getForForeground?(account: string, path: string): Promise<DiscordImageReply>; };
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    sleep?(ms: number): Promise<void>;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (change: Change) => void): void;
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(context: Context): boolean; onPress(context: Context): void; }): (() => void) | void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        toast?(message: string): void;
    };
}

const label = "Ouvrir avec la loupe ImageZoom";
const limits = { maxBytes: 4 * 1024 * 1024, maxDimension: 8192, gifs: true } as const;
const zoomBounds = { min: 1, max: 50 };
const diameterBounds = { min: 50, max: 1000 };
const speedBounds = { min: 0.1, max: 5 };
const invalidSource = "Cette image du message n’est plus disponible.";
const unavailable = "Impossible d’ouvrir cette image dans la loupe.";

function inRange(value: unknown, { min, max }: Bounds): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function readLens(value: unknown): Lens | undefined {
    if (!value || typeof value !== "object") return;
    const { zoom, diameter } = value as Partial<Lens>;
    if (inRange(zoom, zoomBounds) && inRange(diameter, diameterBounds)) return { zoom, diameter };
}

function reply(value: string | undefined): Record<string, unknown> | undefined {
    if (!value || value.length > 200) return;
    try {
        const data = JSON.parse(value);
        if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch { }
}

function sameScope(left: Scope, right: Scope | undefined) {
    return left.account === right?.account && left.channel === right.channel && left.guild === right.guild && left.message === right.message;
}

// Phoenix may cache only a resized media URL. Use its attachment identity
// for the menu, never as the download source. readSelected still requires
// original metadata and an untransformed URL from the current message.
function cachedImages(input: unknown, scope: Scope) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return [];
    const message = input as { attachments?: unknown; };
    if (!Array.isArray(message.attachments) || message.attachments.length > 25) return [];
    const attachments = message.attachments.map(item => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const row = item as Attachment;
        if (typeof row.url !== "string" || !row.url.startsWith("https://media.discordapp.net/attachments/")) return row;
        const url = originalUrl(row.url, scope.channel, row);
        return url ? { ...row, url } : row;
    });
    return readDiscordAttachedImages({ ...message, attachments }, scope, limits);
}

function readTicket(value: unknown): value is string {
    return typeof value === "string" && /^[1-9][0-9]{0,19}(?![\s\S])/u.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

export function registerImageZoom(host: Host, library: NativeLibrary | null | undefined, defaults: Defaults = {}) {
    const { ui, discord, native, gateway, storage } = host;
    if (host.platform !== "windows"
        || typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function" || typeof ui.choose !== "function"
        || typeof discord?.getForForeground !== "function" || typeof native?.call !== "function"
        || typeof host.fetchBytes !== "function" || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.on !== "function"
        || gateway?.messageUpdate == null || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;

    const availableLoad = bindNativeLibrary(native, library,
        url => /^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-native-image-viewer-x64\.dll(?![\s\S])/i.test(url));
    if (!availableLoad) return;
    const load = availableLoad;
    const get = discord.getForForeground.bind(discord);
    const fetch = host.fetchBytes.bind(host);
    const sleep = host.sleep.bind(host);
    const call = native.call.bind(native);
    const place = ui.currentPlace.bind(ui);
    const choose = ui.choose.bind(ui);
    let active = true;
    let account: string | null | undefined;
    let offered: Selection | undefined;
    let pending: Scope | undefined;
    let viewer: OpenViewer | undefined;
    let loaded: Promise<number> | undefined;
    const settings = host.settings.define({
        imageZoomEnabled: { type: "switch", title: "Activer la loupe ImageZoom", default: defaults.enabled === true, onChange: invalidate },
        imageZoomSaveValues: { type: "switch", title: "Retenir le zoom et la taille de la loupe", default: defaults.saveZoomValues !== false, onChange: invalidate },
        imageZoomInvertScroll: { type: "switch", title: "Inverser le sens de la molette", default: defaults.invertScroll !== false, onChange: invalidate },
        imageZoomSquare: { type: "switch", title: "Utiliser une loupe carrée", default: defaults.square === true, onChange: invalidate },
        imageZoomNearestNeighbour: { type: "switch", title: "Agrandir sans lisser les pixels", default: defaults.nearestNeighbour === true, onChange: invalidate },
        imageZoomFactor: {
            type: "number", title: "Grossissement initial (1 à 50×)", default: inRange(defaults.zoom, zoomBounds) ? defaults.zoom : 2,
            writable: true, ...zoomBounds, onChange: invalidate
        },
        imageZoomDiameter: {
            type: "number", title: "Diamètre initial (50 à 1 000 px)", default: inRange(defaults.size, diameterBounds) ? defaults.size : 100,
            writable: true, ...diameterBounds, onChange: invalidate
        },
        imageZoomSpeed: {
            type: "number", title: "Vitesse de la molette (0,1 à 5)", default: inRange(defaults.zoomSpeed, speedBounds) ? defaults.zoomSpeed : 0.5,
            writable: true, ...speedBounds, onChange: invalidate
        }
    });

    function notify(text: string) { try { ui.toast?.(text); } catch { } }
    function foreground(message: string): Scope | undefined {
        if (!active || settings.imageZoomEnabled !== true || !isSnowflake(message)) return;
        try {
            const { currentUserId, channelId, guildId } = place();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && (guildId == null || isSnowflake(guildId))
                && (account === undefined || account === currentUserId)) {
                return { account: currentUserId, channel: channelId, guild: guildId ?? null, message };
            }
        } catch { }
    }

    function select(context: Context): Selection | undefined {
        const scope = foreground(context.messageId);
        if (!scope || context.channelId !== scope.channel || context.currentUserId !== scope.account
            || (context.guildId != null && context.guildId !== scope.guild)) return;
        const images = cachedImages(context.message, scope);
        if (images.length) return { scope, images };
    }

    function release(opened: OpenViewer) {
        if (viewer !== opened) return;
        viewer = undefined;
        try { call(opened.library, "midnightcord_image_close", opened.id); } catch { }
    }

    function invalidate() {
        offered = undefined;
        pending = undefined;
        if (viewer) release(viewer);
    }

    function changed(change: Change) {
        const matches = (scope: Scope | undefined) => scope && change?.channel_id === scope.channel
            && (change.guild_id == null || change.guild_id === scope.guild)
            && (change.id === scope.message || (Array.isArray(change.ids)
                && (change.ids.length > 100 || change.ids.includes(scope.message))));
        if (matches(offered?.scope)) offered = undefined;
        if (matches(pending)) pending = undefined;
        if (viewer && matches(viewer.scope)) release(viewer);
    }

    function configSlot(scope: Scope) { return "midnightcord.image-zoom.v1:" + scope.account; }

    function remembered(scope: Scope, base: Lens): Lens {
        if (settings.imageZoomSaveValues !== true) return base;
        try {
            const value = storage?.get(configSlot(scope)) as { base?: Lens; last?: Lens; } | undefined;
            if (value?.base?.zoom === base.zoom && value.base.diameter === base.diameter) return readLens(value.last) ?? base;
        } catch { }
        return base;
    }

    async function watch(opened: OpenViewer) {
        const current = () => viewer === opened && sameScope(opened.scope, foreground(opened.scope.message));
        let checks = 0;
        try {
            while (current()) {
                await sleep(250);
                if (!current()) return;
                const status = reply(call(opened.library, "midnightcord_image_poll", opened.id));
                const lens = status?.status === "open" || status?.status === "closed" ? readLens(status) : undefined;
                if (opened.remember && lens && (lens.zoom !== opened.last.zoom || lens.diameter !== opened.last.diameter)) {
                    opened.last = lens;
                    try { storage?.set(configSlot(opened.scope), { base: opened.base, last: lens }); } catch { }
                }
                if (status?.status === "open") continue;
                if (status?.status === "opening" && ++checks < 40) continue;
                if (status?.status !== "closed") notify(unavailable);
                return;
            }
        } catch {
            if (current()) notify(unavailable);
        } finally { release(opened); }
    }

    function libraryId() {
        loaded ??= load().then(id => {
            if (!Number.isSafeInteger(id) || id < 0 || id > 0xffffffff) throw new Error();
            return id;
        }).catch((error: unknown) => { loaded = undefined; throw error; });
        return loaded;
    }

    async function open({ scope, images }: Selection) {
        pending = scope;
        const current = () => pending === scope && sameScope(scope, foreground(scope.message));
        const path = `/channels/${scope.channel}/messages/${scope.message}`;
        let bytes: Uint8Array | undefined;
        try {
            const index = images.length === 1 ? 0 : await choose({ title: "Choisir l’image à agrandir",
                options: [...images.map((image, index) => `${index + 1}. ${image.filename} · ${image.width} × ${image.height}`), "Annuler"] });
            const image = Number.isSafeInteger(index) ? images[index] : undefined;
            if (!image || !current()) return;
            const lib = await libraryId();
            const readSelected = async () => {
                if (!current()) return;
                const verified = parseDiscordImageReply(await get(scope.account, path));
                if (current()) return readDiscordAttachedImages(verified, scope, limits).find(item => sameDiscordImageMetadata(image, item));
            };
            if (!current()) return;
            const selected = await readSelected();
            if (!selected) {
                if (current()) notify(invalidSource);
                return;
            }
            const { status, body } = await fetch(selected.url, { maxBytes: selected.size });
            if (body instanceof Uint8Array) bytes = body;
            if (!current()) return;
            if (status !== 200 || !bytes || !matchesDiscordImage(image, bytes, limits.maxBytes)) return notify(unavailable);
            if (!await readSelected()) {
                if (current()) notify(invalidSource);
                return;
            }
            const base = readLens({ zoom: settings.imageZoomFactor, diameter: settings.imageZoomDiameter }) ?? { zoom: 2, diameter: 100 };
            const lens = remembered(scope, base);
            const speed = inRange(settings.imageZoomSpeed, speedBounds) ? settings.imageZoomSpeed : 0.5;
            const remember = settings.imageZoomSaveValues === true;
            const flags = Number(settings.imageZoomInvertScroll === true) | (Number(remember) << 1)
                | (Number(settings.imageZoomSquare === true) << 2) | (Number(settings.imageZoomNearestNeighbour === true) << 3);
            const request = `IZ1 ${lens.zoom} ${lens.diameter} ${speed} ${flags}\n${base64.encode(bytes)}`;
            bytes.fill(0);
            if (!current()) return;
            const id = reply(call(lib, "midnightcord_image_open", request))?.id;
            if (!readTicket(id)) return notify(unavailable);
            const opened = viewer = { library: lib, id, scope, base, last: lens, remember };
            void watch(opened);
        } catch {
            if (current()) notify(unavailable);
        } finally {
            bytes?.fill(0);
            if (pending === scope) pending = undefined;
        }
    }

    const remove = ui.addMessageAction({
        label,
        visible(context) {
            offered = select(context);
            return offered !== undefined;
        },
        onPress(context) {
            const request = offered;
            offered = undefined;
            const clicked = select(context);
            if (!request || !clicked || pending || viewer || !sameScope(request.scope, clicked.scope)
                || request.images.length !== clicked.images.length
                || !request.images.every((image, index) => sameDiscordImage(image, clicked.images[index]))) return;
            void open(clicked);
        }
    });
    host.on(gateway.messageUpdate, changed);
    host.on(gateway.messageDelete, changed);
    host.on(gateway.messageDeleteBulk, changed);
    host.onAccountSwitch(id => { account = isSnowflake(id) ? id : null; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); try { remove?.(); } catch { } });
    return { title: "ImageZoom", description: "Ouvre une image PNG, JPEG ou GIF jointe dans la loupe Windows." };
}
