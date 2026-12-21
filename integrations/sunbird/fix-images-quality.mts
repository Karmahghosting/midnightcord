/*
 * Midnightcord port of FixImagesQuality by Nuckyz and Ven.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
    type DiscordImageCandidate, type DiscordImageReply, type ImageMessageScope,
    parseDiscordImageReply, readDiscordAttachedImages, sameDiscordImage, sameDiscordImageMetadata
} from "./discord-attached-image.mts";
import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, originalUrl } from "./uncompressed-images.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & { messageId: string; message?: unknown; };
type Change = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Scope = ImageMessageScope & { account: string; author: string; };
type Selection = { scope: Scope; images: DiscordImageCandidate[]; };
type View = { selection: Selection; page?: { revoke(): void; }; };
export type ImageSection = { type: "image"; title: string; url: string; width: number; height: number; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };

export interface ImagePageHost {
    discord?: {
        foregroundUser?(): string | null;
        getForForeground?(account: string, path: string): Promise<DiscordImageReply>;
    };
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (event: Change) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui?: {
        currentPlace?(): Place;
        supportsPageImages?: true;
        supportsRevocablePageOnClose?: true;
        addMessageAction?(options: {
            label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): (() => void) | void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        openRevocablePage?(options: { title: string; sections: ImageSection[]; onClose(): void; }): { revoke(): void; };
        toast?(text: string): void;
    };
}

type Options = {
    label: string;
    minimum: number;
    pickOne: boolean;
    activate(reset: () => void): () => boolean;
    sections(images: DiscordImageCandidate[], index: number, move: (next: number) => void): ImageSection[];
};

const limits = { maxBytes: 16 * 1024 * 1024, maxDimension: 8192, gifs: true } as const;
const unavailable = "Impossible de vérifier les images de ce message.";
const blockedFlags = nonVisibleLogMessageFlags | (1 << 3) | (1 << 9) | (1 << 13) | (1 << 17);

function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function attached(scope: Scope, input: unknown) {
    const row = object(input);
    if (!row || object(row.author)?.id !== scope.author || row.deleted_at != null
        || ["deleted", "redacted", "hidden", "ephemeral"].some(key => row[key] != null && row[key] !== false)
        || (typeof row.flags === "number" && (row.flags & blockedFlags))
        || !Array.isArray(row.attachments) || row.attachments.length > 25) return [];
    // The local model can contain a resized media proxy. Only normalize a
    // path bound to this exact attachment. Never try an unrelated fallback.
    const attachments = row.attachments.map(item => {
        const file = object(item) as Attachment | undefined;
        if (!file || typeof file.filename !== "string") return;
        return { ...file, url: originalUrl(file.url, scope.channel, file) };
    });
    return readDiscordAttachedImages({ ...row, attachments }, scope, limits);
}

export function sourceImage(image: DiscordImageCandidate, bound: number): ImageSection {
    // Scale the layout, not the signed CDN resource.
    const scale = Math.min(1, bound / Math.max(image.width, image.height));
    return {
        type: "image", title: image.filename + " · " + image.width + " × " + image.height + " px",
        url: image.url, width: Math.max(1, Math.round(image.width * scale)), height: Math.max(1, Math.round(image.height * scale))
    };
}

export function registerVerifiedImagePages(host: ImagePageHost, options: Options) {
    const { ui, discord, gateway } = host;
    if (ui?.supportsPageImages !== true || ui.supportsRevocablePageOnClose !== true
        || typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof discord?.foregroundUser !== "function"
        || typeof discord.getForForeground !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.onUnload !== "function" || typeof host.on !== "function"
        || gateway?.messageUpdate == null || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return false;

    const account = discord.foregroundUser.bind(discord);
    const get = discord.getForForeground.bind(discord);
    const place = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const choose = ui.choose?.bind(ui);
    let active = true;
    let expected: string | null | undefined;
    let offered: Selection | undefined;
    let view: View | undefined;
    const enabled = options.activate(reset);

    function close() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }
    function reset() { offered = undefined; close(); }
    function here(scope: Scope) {
        if (!active || !enabled() || (expected !== undefined && expected !== scope.account)) return false;
        try {
            const at = place();
            return at.currentUserId === scope.account && account() === scope.account
                && at.channelId === scope.channel && (at.guildId ?? null) === scope.guild;
        } catch { return false; }
    }

    function select(context: Context): Selection | undefined {
        const { currentUserId: account, channelId: channel, guildId: guild = null, messageId: message } = context;
        const author = object(object(context.message)?.author)?.id;
        if (!isSnowflake(account) || !isSnowflake(channel) || !isSnowflake(message)
            || !isSnowflake(author) || (guild !== null && !isSnowflake(guild))) return;
        const scope = { account, channel, guild, message, author };
        if (!here(scope)) return;
        const images = attached(scope, context.message);
        if (images.length < options.minimum || (options.pickOne && images.length > 1 && !choose)) return;
        return { scope, images };
    }

    function changed(event: Change) {
        const matches = (scope?: Scope) => scope && event?.channel_id === scope.channel
            && (event.guild_id == null || event.guild_id === scope.guild)
            && (event.id === scope.message || (Array.isArray(event.ids)
                && (event.ids.length > 100 || event.ids.includes(scope.message))));
        if (matches(offered?.scope)) offered = undefined;
        if (matches(view?.selection.scope)) close();
    }

    async function present(selection: Selection, requested?: number) {
        close();
        const activeView: View = view = { selection };
        const { scope, images } = selection;
        const current = () => view === activeView && here(scope);
        try {
            let index = requested ?? 0;
            if (requested === undefined && options.pickOne && images.length > 1) {
                index = await choose!({
                    title: options.label,
                    options: images.map(image => image.filename + " · " + image.width + " × " + image.height)
                });
            }
            if (!Number.isSafeInteger(index) || !images[index] || !current()) return;
            // Read only after a click. Reconfirm all identities, metadata and
            // ordering before the native page may fetch any refreshed URL.
            const reply = await get(scope.account, `/channels/${scope.channel}/messages/${scope.message}`);
            if (!current()) return;
            const fresh = attached(scope, parseDiscordImageReply(reply));
            if (fresh.length !== images.length || images.some((image, i) => !sameDiscordImageMetadata(image, fresh[i])))
                throw new Error();
            if (!current()) return;
            const sections = options.sections(fresh, index, next => {
                if (activeView.page && current() && Number.isSafeInteger(next) && fresh[next]) void present(selection, next);
            });
            const page = open({
                title: options.label, sections,
                onClose() { if (view === activeView) view = undefined; }
            });
            if (current()) activeView.page = page;
            else page.revoke();
        } catch {
            if (current()) try { ui?.toast?.(unavailable); } catch { }
        } finally {
            if (view === activeView && !activeView.page) view = undefined;
        }
    }

    const remove = ui.addMessageAction({
        label: options.label,
        visible(context) {
            offered = select(context);
            return offered !== undefined;
        },
        onPress(context) {
            const before = offered;
            offered = undefined;
            const after = select(context);
            if (!before || !after || !here(before.scope) || before.scope.author !== after.scope.author
                || before.scope.message !== after.scope.message || before.images.length !== after.images.length
                || before.images.some((image, i) => !sameDiscordImage(image, after.images[i]))) return;
            void present(after);
        }
    });
    host.on(gateway.messageUpdate, changed);
    host.on(gateway.messageDelete, changed);
    host.on(gateway.messageDeleteBulk, changed);
    host.onAccountSwitch(id => { expected = id; reset(); });
    host.onUnload(() => { active = false; reset(); remove?.(); });
    return true;
}

interface Host extends ImagePageHost {
    settings: { define(schema: {
        fixImagesQualityEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly fixImagesQualityEnabled: boolean; }; };
}

export function registerFixImagesQuality(host: Host, defaults: { enabled?: boolean; } = {}) {
    const installed = registerVerifiedImagePages(host, {
        label: "Afficher l’image source dans Discord", minimum: 1, pickOne: true,
        activate(reset) {
            const settings = host.settings.define({
                fixImagesQualityEnabled: {
                    type: "switch", title: "Afficher les images sources dans la visionneuse",
                    default: defaults.enabled === true, onChange: reset
                }
            });
            return () => settings.fixImagesQualityEnabled === true;
        },
        sections(images, index) { return [sourceImage(images[index], 2048)]; }
    });
    if (installed) return {
        title: "FixImagesQuality",
        description: "Affiche une image jointe depuis sa source Discord, sans redimensionnement du fichier par le proxy."
    };
}
