/* Midnightcord port of Vencord UnsuppressEmbeds by Vendicated and contributors. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Message = {
    id?: unknown;
    channel_id?: unknown;
    guild_id?: unknown;
    type?: unknown;
    author?: { id?: unknown; };
    flags?: unknown;
    embeds?: unknown;
    message_snapshots?: unknown;
};
type Context = Place & { messageId: string; message?: Message; };
type Selection = { account: string; channel: string; guild: string | null; id: string; author: string; hidden: boolean; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Response = { status: number; ok: boolean; text(): string; };
type OwnResult = "hidden" | "shown" | "stale" | "refused" | "unavailable" | "unconfirmed";

interface OwnHost {
    settings: { define(schema: { unsuppressEmbedsEnabled: Switch; }): { readonly unsuppressEmbedsEnabled: boolean; }; };
    ui: {
        addOwnEmbedVisibilityActions?(onResult: (status: OwnResult) => void): () => void;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
}

const ownResultMessages: Record<OwnResult, string> = {
    hidden: "Aperçus masqués.",
    shown: "Aperçus réaffichés.",
    stale: "Le message ou le salon a changé. Rouvre le menu du message.",
    refused: "Discord a refusé la modification des aperçus.",
    unavailable: "Impossible de vérifier les aperçus de ce message.",
    unconfirmed: "Discord n’a pas confirmé la modification des aperçus."
};

export function registerOwnUnsuppressEmbeds(host: OwnHost, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.addOwnEmbedVisibilityActions !== "function" || typeof host.onUnload !== "function") return;
    const mount = ui.addOwnEmbedVisibilityActions.bind(ui);
    let active = true;
    let remove: (() => void) | undefined;
    const settings = host.settings.define({
        unsuppressEmbedsEnabled: {
            type: "switch", default: defaults.enabled === true, title: "Masquer et réafficher les aperçus de mes messages",
            onChange: refresh
        }
    });

    function refresh() {
        if (!active || settings.unsuppressEmbedsEnabled !== true) {
            const previous = remove;
            remove = undefined;
            try { previous?.(); } catch { }
            return;
        }
        if (remove) return;
        try {
            const current = mount(status => {
                if (active && remove && remove === current && settings.unsuppressEmbedsEnabled === true && Object.hasOwn(ownResultMessages, status)) {
                    try { ui.toast?.(ownResultMessages[status]); } catch { }
                }
            });
            if (typeof current === "function") remove = current;
        } catch { }
    }

    host.onUnload(() => { active = false; refresh(); });
    refresh();
    return {
        title: "UnsuppressEmbeds",
        description: "Masque ou réaffiche les aperçus de liens de tes messages depuis leur menu.",
        refresh
    };
}

interface Host {
    settings: { define(schema: { unsuppressEmbedsEnabled: Switch; unsuppressEmbedsModeration: Switch; }):
        { readonly unsuppressEmbedsEnabled: boolean; readonly unsuppressEmbedsModeration: boolean; }; };
    discord?: {
        getForForeground?(accountId: string, path: string): Promise<Response>;
        patchForForeground?(accountId: string, path: string, body: { flags: number; }): Promise<Response>;
    };
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: {
            label: string;
            visible(context: Context): boolean;
            onPress(context: Context): void;
        }): () => void;
        choose?(options: { title: string; message: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const suppressed = 1 << 2;
const unavailableFlags = (1 << 3) | (1 << 6) | (1 << 7) | (1 << 13) | (1 << 15);
const maxResponse = 1_048_576;
const hideLabel = "Masquer les aperçus";
const showLabel = "Réafficher les aperçus";

function messageFlags(message: Message) {
    const { flags = 0 } = message;
    if (typeof flags !== "number" || !Number.isInteger(flags) || flags < 0 || flags > 0xffffffff
        || (flags & unavailableFlags) || (message.type !== undefined && message.type !== 0 && message.type !== 19)
        || !isSnowflake(message.author?.id)) return;
    return flags;
}

function hasEmbeds(message: Message) {
    if (Array.isArray(message.embeds) && message.embeds.length > 0) return true;
    return Array.isArray(message.message_snapshots) && message.message_snapshots.slice(0, 3).some(snapshot =>
        snapshot && Array.isArray(snapshot.message?.embeds) && snapshot.message.embeds.length > 0);
}

function matches(message: Message | null | undefined, id: string, channel: string, guild: string | null) {
    return message?.id === id && message.channel_id === channel
        && (message.guild_id == null || message.guild_id === guild);
}

export function registerUnsuppressEmbeds(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, discord } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof discord?.getForForeground !== "function" || typeof discord.patchForForeground !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const currentPlace = ui.currentPlace.bind(ui);
    const get = discord.getForForeground.bind(discord);
    const patch = discord.patchForForeground.bind(discord);
    const choose = typeof ui.choose === "function" ? ui.choose.bind(ui) : undefined;
    let active = true;
    let account: string | null | undefined;
    let pending: object | undefined;
    const cancel = () => { pending = undefined; };
    const settings = host.settings.define({
        unsuppressEmbedsEnabled: {
            type: "switch", default: defaults.enabled === true, title: "Masquer et réafficher les aperçus de liens", onChange: cancel
        },
        unsuppressEmbedsModeration: {
            type: "switch", default: false, title: "Proposer aussi l’action de modération", onChange: cancel
        }
    });

    function place() {
        if (!active || settings.unsuppressEmbedsEnabled !== true) return;
        try {
            const place = currentPlace();
            if (isSnowflake(place?.currentUserId) && isSnowflake(place.channelId)
                && (place.guildId == null || isSnowflake(place.guildId))
                && (account === undefined || account === place.currentUserId)) {
                return { account: place.currentUserId, channel: place.channelId, guild: isSnowflake(place.guildId) ? place.guildId : null };
            }
        } catch { }
    }

    function eligible(author: string, scope: { account: string; guild: string | null; }) {
        return author === scope.account || !!(choose && scope.guild && settings.unsuppressEmbedsModeration === true);
    }

    function select(context: Context, hidden: boolean): Selection | undefined {
        const scope = place();
        const { message, messageId } = context;
        if (!scope || !isSnowflake(messageId) || context.channelId !== scope.channel
            || (context.currentUserId != null && context.currentUserId !== scope.account)
            || (context.guildId != null && context.guildId !== scope.guild) || !message
            || !matches(message, messageId, scope.channel, scope.guild)) return;
        const author = message.author?.id;
        const flags = messageFlags(message);
        if (!isSnowflake(author) || !eligible(author, scope) || flags === undefined
            || Boolean(flags & suppressed) !== hidden || (!hidden && !hasEmbeds(message))) return;
        return { ...scope, id: messageId, author, hidden };
    }

    function notify(text: string) { try { ui.toast?.(text); } catch { } }

    async function apply(context: Context, hidden: boolean) {
        const selected = select(context, hidden);
        if (!selected || pending) return;
        const ticket = pending = {};
        const current = () => {
            const scope = place();
            return pending === ticket && scope?.account === selected.account && scope.channel === selected.channel
                && scope.guild === selected.guild && eligible(selected.author, scope);
        };
        try {
            if (selected.author !== selected.account) {
                if (!choose) return;
                const label = hidden ? showLabel : hideLabel;
                const result = await choose({
                    title: label,
                    message: "Cette action modifie les aperçus de ce message pour tout le salon. Discord vérifie ton autorisation Gérer les messages.",
                    options: [label, "Annuler"]
                });
                if (result !== 0 || !current()) return;
            }
            const path = "/channels/" + selected.channel + "/messages/" + selected.id;
            const response = await get(selected.account, path);
            if (!current()) return;
            if (!response.ok) return notify("Ce message n’est plus disponible.");
            const text = response.text();
            if (text.length > maxResponse) return notify("Impossible de vérifier l’état de ce message.");
            const message: Message | null = JSON.parse(text);
            if (!message || !matches(message, selected.id, selected.channel, selected.guild) || message.author?.id !== selected.author) {
                return notify("Impossible de vérifier l’état de ce message.");
            }
            const flags = messageFlags(message);
            if (flags === undefined || Boolean(flags & suppressed) !== selected.hidden || (!selected.hidden && !hasEmbeds(message))) {
                return notify("Les aperçus ont changé. Rouvre le menu du message.");
            }
            const next = (selected.hidden ? flags & ~suppressed : flags | suppressed) >>> 0;
            const updated = await patch(selected.account, path, { flags: next });
            if (!current()) return;
            if (updated.ok) notify(selected.hidden ? "Aperçus réaffichés." : "Aperçus masqués.");
            else if (updated.status === 403) notify("Discord a refusé la modification des aperçus.");
            else notify("Impossible de modifier les aperçus.");
        } catch { if (current()) notify("Impossible de modifier les aperçus."); }
        finally { if (pending === ticket) pending = undefined; }
    }

    const remove = [
        ui.addMessageAction({ label: hideLabel, visible: context => !!select(context, false), onPress: context => { void apply(context, false); } }),
        ui.addMessageAction({ label: showLabel, visible: context => !!select(context, true), onPress: context => { void apply(context, true); } })
    ];
    host.onAccountSwitch(id => { account = isSnowflake(id) ? id : null; cancel(); });
    host.onUnload(() => {
        active = false;
        cancel();
        for (const release of remove) {
            try { release(); } catch { }
        }
    });
}
