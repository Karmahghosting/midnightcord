/*
 * Midnightcord port of JumpTo by Samwich and thororen.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { decodeGuildAuthorMessage, guildAuthorMessagePath } from "./guild-message-search.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mjs";

type Place = { currentUserId: string | null; channelId: string | null; guildId?: string | null; };
type MessageContext = {
    currentUserId: string | null;
    channelId: string | null;
    messageId: string;
    message?: { id: string; channel_id: string; guild_id?: string | null; flags?: number; author?: { id: string; }; };
};
type MenuContext = {
    target: "user" | "channel" | "guild";
    id: string;
    currentUserId: string | null;
    channelId?: string;
};
type Scope = { account: string; channel: string; guild: string | null; };
type AuthorScope = Scope & { guild: string; author: string; selectedId: string; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type ResultPage = { handle?: Page; opening: boolean; };
type ReadResponse = { readonly ok: boolean; readonly status: number; text(): string; };

interface Host {
    settings: { define(schema: {
        jumpToEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly jumpToEnabled: boolean; }; };
    discord?: {
        get?(path: string): Promise<ReadResponse>;
        getForForeground?(account: string, path: string): Promise<ReadResponse>;
        canReadForForeground?(path: string): boolean;
    };
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress?(context: MessageContext): void;
            children?: { label: string; onPress(context: MessageContext): void; }[];
        }): (() => void) | void;
        addMenuAction?(options: {
            target: "channel";
            label: string;
            visible(context: MenuContext): boolean;
            onPress(context: MenuContext): void;
        }): (() => void) | void;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): Page;
        openUrl?(url: string): void;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxResponse = 256 * 1024;
const unavailable = "Impossible de vérifier le lien du message dans ce salon.";

function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function parse(response: ReadResponse): unknown {
    const text = response.text();
    if (typeof text !== "string" || text.length > maxResponse) throw new Error("Unusable response");
    return JSON.parse(text);
}

function exactMessage(entry: unknown, scope: Scope) {
    const message = object(entry);
    if (!isSnowflake(message?.id) || message.channel_id !== scope.channel
        || (message.guild_id != null && message.guild_id !== scope.guild)
        || (message.flags !== undefined && (typeof message.flags !== "number" || !hasVisibleMessageFlags(message.flags)))) return;
    return message.id;
}

export function registerJumpTo(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { discord, ui } = host;
    if (typeof discord?.get !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.addMessageAction !== "function" || typeof ui.addMenuAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const get = discord.get.bind(discord);
    const read = typeof discord.getForForeground === "function" ? discord.getForForeground.bind(discord) : undefined;
    const request = (scope: Scope, path: string) => read ? read(scope.account, path) : get(path);
    const open = ui.openRevocablePage.bind(ui);
    const canClose = ui.supportsRevocablePageOnClose === true;
    const openUrl = canClose && typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    const copy = ui.copy.bind(ui);
    let active = true;
    let pending: object | undefined;
    let page: ResultPage | undefined;
    let generation = 0;
    const settings = host.settings.define({
        jumpToEnabled: { type: "switch", default: defaults.enabled === true, title: "Liens du premier ou dernier message", onChange: invalidate }
    });

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.handle?.revoke(); } catch { }
    }

    function invalidate() {
        generation++;
        pending = undefined;
        closePage();
    }

    function notify(text: string) { try { ui.toast?.(text); } catch { } }

    function foreground(): Scope | undefined {
        if (!active || settings.jumpToEnabled !== true) return;
        try {
            const place = ui.currentPlace?.();
            if (isSnowflake(place?.currentUserId) && isSnowflake(place.channelId)
                && (place.guildId == null || isSnowflake(place.guildId))) {
                return { account: place.currentUserId, channel: place.channelId, guild: place.guildId ?? null };
            }
        } catch { }
    }

    function messageChannelScope(context: MessageContext) {
        const here = foreground();
        const { message, messageId, channelId, currentUserId } = context;
        if (!here || channelId !== here.channel || (currentUserId !== null && currentUserId !== here.account)
            || !isSnowflake(messageId) || message?.id !== messageId || message.channel_id !== here.channel
            || (message.guild_id != null && message.guild_id !== here.guild) || !hasVisibleMessageFlags(message.flags)) return;
        return here;
    }

    function messageScope(context: MessageContext): AuthorScope | undefined {
        const here = messageChannelScope(context);
        const author = context.message?.author?.id;
        if (here?.guild && isSnowflake(author)) return { ...here, guild: here.guild, author, selectedId: context.messageId };
    }

    function channelScope(context: MenuContext) {
        const here = foreground();
        if (here && context.target === "channel" && context.id === here.channel
            && (context.channelId === undefined || context.channelId === here.channel)
            && (context.currentUserId === null || context.currentUserId === here.account)) return here;
    }

    function present(scope: Scope | AuthorScope, id: string, title: string, current: () => boolean) {
        if (!current() || !isSnowflake(id)) return;
        const destination = `/channels/${scope.guild ?? "@me"}/${scope.channel}/${id}`;
        const url = "https://discord.com" + destination;
        const messagePath = `/channels/${scope.channel}/messages/${id}`;
        const panel: ResultPage = page = { opening: false };

        function pageCurrent() {
            if (page !== panel || !panel.handle) return false;
            if (current()) return true;
            closePage();
            return false;
        }

        function canReadMessage() {
            try { return !discord?.canReadForForeground || discord.canReadForForeground(messagePath) === true; }
            catch { return false; }
        }

        async function openMessage() {
            if (!pageCurrent() || !read || !openUrl || panel.opening || !canReadMessage()) return;
            panel.opening = true;
            try {
                const response = await read(scope.account, messagePath);
                if (!pageCurrent()) return;
                const found = response.status === 200 && response.ok === true ? object(parse(response)) : undefined;
                if (exactMessage(found, scope) !== id || found?.deleted === true || found?.redacted === true
                    || found?.deleted_at != null || ("author" in scope && object(found?.author)?.id !== scope.author)) return notify(unavailable);
                if (!pageCurrent()) return;
                openUrl("discord://-" + destination);
                if (page === panel) closePage();
            } catch {
                if (pageCurrent()) notify("Impossible d’ouvrir le message dans Discord.");
            } finally { panel.opening = false; }
        }

        const buttons: Button[] = [{ label: "Copier le lien Discord", onPress() {
            if (!pageCurrent()) return;
            try { copy(url); notify("Lien du message copié."); } catch { notify("Impossible de copier le lien."); }
        } }];
        if (read && openUrl && canReadMessage()) {
            buttons.push({ label: "Ouvrir le message dans Discord", onPress() { void openMessage(); } });
        }
        try {
            const handle = open({
                title,
                sections: [{ type: "text", text: url }, { type: "buttons", buttons }],
                ...(canClose && { onClose() { if (page === panel) page = undefined; } })
            });
            if (page === panel) panel.handle = handle;
            else handle.revoke();
        } catch (error) {
            if (page === panel) closePage();
            throw error;
        }
    }

    async function lookup(selected: Scope | AuthorScope, order: "asc" | "desc", reread: () => Scope | AuthorScope | undefined) {
        if (pending) return;
        invalidate();
        const ticket = pending = {};
        const revision = generation;
        const current = () => {
            if (revision !== generation) return false;
            const here = reread();
            return here?.account === selected.account && here.channel === selected.channel && here.guild === selected.guild
                && (!("author" in selected) || Boolean("author" in here
                    && here.author === selected.author && here.selectedId === selected.selectedId));
        };
        try {
            if ("author" in selected) {
                const path = guildAuthorMessagePath(selected, selected.author, order);
                const reply = await request(selected, path);
                if (!current()) return;
                const result = decodeGuildAuthorMessage(reply, selected, selected.author);
                if (result.kind === "indexing") return notify("Discord indexe encore les messages de ce salon.");
                if (result.kind === "empty") return notify("Aucun message de cet auteur trouvé dans ce salon.");
                if (result.kind !== "found") return notify(unavailable);
                return present(selected, result.id, order === "asc" ? "Premier message de cet auteur" : "Dernier message de cet auteur", current);
            }

            if (selected.guild === null) {
                // A missing guild ID alone does not establish that the channel is a DM.
                const response = await request(selected, `/channels/${selected.channel}`);
                if (!current()) return;
                if (response.status !== 200 || response.ok !== true) return notify(unavailable);
                const channel = object(parse(response));
                if (channel?.id !== selected.channel || channel.guild_id != null
                    || (channel.type !== 1 && channel.type !== 3)) return notify(unavailable);
            }
            if (!current()) return;
            const response = await request(selected, `/channels/${selected.channel}/messages?limit=1`);
            if (!current()) return;
            if (response.status !== 200 || response.ok !== true) return notify(unavailable);
            const found = parse(response);
            if (Array.isArray(found) && found.length === 0) return notify("Aucun message trouvé dans ce salon.");
            const id = Array.isArray(found) && found.length === 1 ? exactMessage(found[0], selected) : undefined;
            if (!id) return notify(unavailable);
            present(selected, id, "Dernier message du salon", current);
        } catch {
            if (current()) notify(unavailable);
        } finally {
            if (pending === ticket) pending = undefined;
        }
    }

    function fromMessage(context: MessageContext, order: "asc" | "desc") {
        const selected = messageScope(context);
        if (selected) void lookup(selected, order, () => messageScope(context));
    }

    const removeMessage = ui.addMessageAction({
        label: "Liens des messages de cet auteur",
        visible: context => messageScope(context) !== undefined,
        children: [
            { label: "Premier message de cet auteur", onPress: context => fromMessage(context, "asc") },
            { label: "Dernier message de cet auteur", onPress: context => fromMessage(context, "desc") }
        ]
    });
    const removeDm = ui.addMessageAction({
        label: "Lien du dernier message privé",
        visible: context => messageChannelScope(context)?.guild === null,
        onPress(context) {
            const selected = messageChannelScope(context);
            if (selected?.guild === null) void lookup(selected, "desc", () => messageChannelScope(context));
        }
    });
    const removeChannel = ui.addMenuAction({
        target: "channel",
        label: "Lien du dernier message",
        visible: context => channelScope(context) !== undefined,
        onPress(context) {
            const selected = channelScope(context);
            if (selected) void lookup(selected, "desc", () => channelScope(context));
        }
    });
    host.onAccountSwitch(invalidate);
    host.onUnload(() => { active = false; invalidate(); removeMessage?.(); removeDm?.(); removeChannel?.(); });
    return { title: "JumpTo", description: "Copie le lien du premier ou dernier message d’un auteur dans le salon actif, ou du dernier message du salon." };
}
