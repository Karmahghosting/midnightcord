/*
 * Midnightcord port of JumpTo by Samwich and thororen.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mjs";

type Place = { currentUserId: string | null; channelId: string | null; guildId: string | null; };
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
type ReadResponse = { readonly ok: boolean; readonly status: number; text(): string; };

interface Host {
    settings: { define(schema: {
        jumpToEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly jumpToEnabled: boolean; }; };
    discord?: { get?(path: string): Promise<ReadResponse>; };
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
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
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

function exactMessage(entry: unknown, scope: Scope, author?: string) {
    const message = object(entry);
    if (!isSnowflake(message?.id) || message.channel_id !== scope.channel
        || (message.guild_id != null && message.guild_id !== scope.guild)
        || (author !== undefined && object(message.author)?.id !== author)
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
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    let active = true;
    let pending: object | undefined;
    let page: Page | undefined;
    let generation = 0;
    const settings = host.settings.define({
        jumpToEnabled: { type: "switch", default: defaults.enabled === true, title: "Liens du premier ou dernier message", onChange: invalidate }
    });

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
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
                && (place.guildId === null || isSnowflake(place.guildId))) {
                return { account: place.currentUserId, channel: place.channelId, guild: place.guildId };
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

    function present(scope: Scope, id: string, title: string, current: () => boolean) {
        if (!current()) return;
        const url = `https://discord.com/channels/${scope.guild ?? "@me"}/${scope.channel}/${id}`;
        let panel: Page | undefined;
        panel = page = open({
            title,
            sections: [
                { type: "text", text: url },
                { type: "buttons", buttons: [
                    { label: "Copier le lien Discord", onPress() {
                        if (!panel || page !== panel) return;
                        if (!current()) return closePage();
                        try { copy(url); notify("Lien du message copié."); } catch { notify("Impossible de copier le lien."); }
                    } }
                ] }
            ]
        });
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
                const path = `/guilds/${selected.guild}/messages/search?channel_id=${selected.channel}&author_id=${selected.author}&sort_by=timestamp&sort_order=${order}&limit=1`;
                const reply = await get(path);
                if (!current()) return;
                if (reply.status === 202) return notify("Discord indexe encore les messages de ce salon.");
                if (reply.status !== 200 || reply.ok !== true) return notify(unavailable);
                const body = object(parse(reply));
                if (body?.doing_deep_historical_index === true) return notify("Discord indexe encore les messages de ce salon.");
                const found = body?.messages;
                if (Array.isArray(found) && found.length === 0) return notify("Aucun message de cet auteur trouvé dans ce salon.");
                const id = Array.isArray(found) && found.length === 1 && Array.isArray(found[0]) && found[0].length === 1
                    ? exactMessage(found[0][0], selected, selected.author) : undefined;
                if (!id) return notify(unavailable);
                return present(selected, id, order === "asc" ? "Premier message de cet auteur" : "Dernier message de cet auteur", current);
            }

            if (selected.guild === null) {
                // A missing guild ID alone does not establish that the channel is a DM.
                const response = await get(`/channels/${selected.channel}`);
                if (!current()) return;
                if (response.status !== 200 || response.ok !== true) return notify(unavailable);
                const channel = object(parse(response));
                if (channel?.id !== selected.channel || channel.guild_id != null
                    || (channel.type !== 1 && channel.type !== 3)) return notify(unavailable);
            }
            if (!current()) return;
            const response = await get(`/channels/${selected.channel}/messages?limit=1`);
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
