/*
 * Midnightcord port of the FastPFP avatar and banner actions.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { base64 } from "@scure/base";

import { allowsForegroundPatch } from "./command-account.mts";

import {
    type DiscordImageCandidate as Candidate, type DiscordImageReply as Response,
    matchesDiscordImage, parseDiscordImageReply as parse, readDiscordAttachedImages, sameDiscordImage as sameImage
} from "./discord-attached-image.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { maxProfileSetsImageBytes, validateProfileSetsImage } from "./profile-sets-import.mts";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & { messageId: string; message?: unknown; };
type Scope = { account: string; channel: string; guild: string | null; message: string; };
type Destination = "avatar" | "banner";
type Selection = { scope: Scope; images: Candidate[]; };

interface Host {
    discord?: {
        getForForeground?(account: string, path: string): Promise<Response>;
        canPatchForForeground?(path: string): boolean;
        patchForForeground?(account: string, path: string, body: { avatar?: string; banner?: string; }): Promise<Response>;
    };
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    settings: { define(schema: { fastPfpEnabled: {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }; }): { readonly fastPfpEnabled: boolean; }; };
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: {
            label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): () => void;
        choose?(options: { title: string; message?: string; options: (string | { label: string; danger?: boolean; })[]; }): Promise<number>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const label = "Utiliser une image sur mon profil";
const noSource = "Cette image du message n’est plus disponible.";
const noImage = "Impossible de vérifier l’image PNG, JPEG ou GIF sélectionnée.";
const noUpdate = "Discord n’a pas confirmé le changement d’image du profil.";
const profilePath = "/users/@me";
const imageHash = /^[a-f0-9]{32}(?![\s\S])/u;
const gifHash = /^(?:a_)?[a-f0-9]{32}(?![\s\S])/u;
// Base64 plus the JSON envelope must fit Sunbird's 256 KiB PATCH body limit.
const maxBytes = maxProfileSetsImageBytes;
const limits = { maxBytes, maxDimension: 4096, gifs: true } as const;

function attachments(input: unknown, scope: Scope) {
    return readDiscordAttachedImages(input, scope, limits);
}

function sameScope(left: Scope, right: Scope | undefined) {
    return left.account === right?.account && left.channel === right.channel && left.guild === right.guild && left.message === right.message;
}

export function registerFastPfp(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { discord, ui } = host;
    if (typeof discord?.getForForeground !== "function" || typeof discord.patchForForeground !== "function"
        || !allowsForegroundPatch(discord, profilePath) || typeof host.fetchBytes !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.addMessageAction !== "function" || typeof ui.choose !== "function" || typeof ui.toast !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const get = discord.getForForeground.bind(discord);
    const patch = discord.patchForForeground.bind(discord);
    const read = host.fetchBytes.bind(host);
    const getPlace = ui.currentPlace.bind(ui);
    const choose = ui.choose.bind(ui);
    const toast = ui.toast.bind(ui);
    let loaded = true;
    let trackedAccount: string | null | undefined;
    let offered: Selection | undefined;
    let pending: Scope | undefined;
    let updating: Scope | undefined;
    const settings = host.settings.define({
        fastPfpEnabled: { type: "switch", default: defaults.enabled === true, title: "Utiliser une image de message comme avatar ou bannière", onChange: invalidate }
    });

    function invalidate() { offered = undefined; pending = undefined; }

    function foreground(message: string): Scope | undefined {
        if (!loaded || settings.fastPfpEnabled !== true || !allowsForegroundPatch(discord, profilePath) || !isSnowflake(message)) return;
        try {
            const { currentUserId: account, channelId: channel, guildId: guild } = getPlace();
            if (isSnowflake(account) && isSnowflake(channel) && (guild == null || isSnowflake(guild))
                && (trackedAccount === undefined || trackedAccount === account)) return { account, channel, guild: guild ?? null, message };
        } catch { }
    }

    function selected(context: Context): Selection | undefined {
        const scope = foreground(context.messageId);
        if (!scope || context.channelId !== scope.channel || context.currentUserId !== scope.account
            || (context.guildId != null && context.guildId !== scope.guild)) return;
        const images = attachments(context.message, scope);
        if (images.length) return { scope, images };
    }

    function notice(text: string) { try { toast(text); } catch { } }

    async function apply({ scope, images }: Selection) {
        const current = () => pending === scope && sameScope(scope, foreground(scope.message));
        let bytes: Uint8Array | undefined;
        try {
            const names = images.map((image, index) => {
                const name = safeProfileName(image.filename) ?? "Image";
                return images.length === 1 ? name : `${index + 1}. ${name}`;
            });
            const choice = images.length === 1 ? 0 : await choose({ title: "Choisir l’image", options: names });
            if (!current() || !Number.isInteger(choice) || choice < 0 || choice >= images.length) return;
            const image = images[choice];
            const destination = await choose({ title: label,
                message: `L’image « ${names[choice]} » sera visible sur ton profil Discord global. Choisis l’image de profil à remplacer.`,
                options: [{ label: "Remplacer mon avatar", danger: true }, { label: "Remplacer ma bannière", danger: true }, "Annuler"]
            });
            if (!current() || (destination !== 0 && destination !== 1)) return;
            const field: Destination = destination === 0 ? "avatar" : "banner";
            const path = `/channels/${scope.channel}/messages/${scope.message}`;
            const initial = await get(scope.account, path);
            if (!current()) return;
            if (!attachments(parse(initial, 524_288), scope).some(file => sameImage(image, file))) return notice(noSource);
            const file = await read(image.url, { maxBytes: image.size });
            if (file.body instanceof Uint8Array) bytes = file.body;
            if (!current()) return;
            if (file.status !== 200 || !bytes || !matchesDiscordImage(image, bytes, maxBytes)) return notice(noImage);
            const value = `data:${image.mime};base64,${base64.encode(bytes)}`;
            if (image.mime === "image/gif" && !validateProfileSetsImage(value)) return notice(noImage);
            const latest = await get(scope.account, path);
            if (!current()) return;
            if (!attachments(parse(latest, 524_288), scope).some(file => sameImage(image, file))) return notice(noSource);
            bytes.fill(0);
            updating = scope;
            const updated = await patch(scope.account, profilePath, { [field]: value });
            if (!current()) return;
            if (updated.status === 429) return notice("Discord limite les changements de profil. Réessaie dans un moment.");
            const profile = parse(updated, 65_536);
            const hash = profile?.[field];
            const expectedHash = image.mime === "image/gif" ? gifHash : imageHash;
            if (profile?.id !== scope.account || typeof hash !== "string" || !expectedHash.test(hash)) return notice(noUpdate);
            notice(field === "avatar" ? "Avatar mis à jour." : "Bannière mise à jour.");
        } catch {
            if (current()) notice(updating === scope ? noUpdate : noImage);
        } finally {
            bytes?.fill(0);
            if (pending === scope) pending = undefined;
            if (updating === scope) updating = undefined;
        }
    }

    const removeAction = ui.addMessageAction({
        label,
        visible(context) {
            offered = selected(context);
            return offered !== undefined;
        },
        onPress(context) {
            const request = offered;
            offered = undefined;
            const clicked = selected(context);
            if (!request || !clicked || !sameScope(request.scope, clicked.scope) || pending || updating
                || request.images.length !== clicked.images.length
                || !request.images.every((image, index) => sameImage(image, clicked.images[index]))) return;
            pending = request.scope;
            void apply(request);
        }
    });
    host.onAccountSwitch(account => { trackedAccount = account; invalidate(); });
    host.onUnload(() => { loaded = false; invalidate(); try { removeAction(); } catch { } });
    return { title: "FastPFP", description: label };
}
