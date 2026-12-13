/*
 * Midnightcord port of MoreUserTags for native message headers.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sameLogScope, type MessageLogScope, type MessageLogStores } from "./message-log-cache-scope.mts";
import { readMoreUserTagsPermissions, roleTags } from "./more-user-tags-permissions.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Badge = { text: string; } | null;

interface MessageContext extends Place {
    messageId: string;
    message?: {
        id: string;
        type?: number;
        flags?: number;
        channel_id?: string;
        guild_id?: string | null;
        author?: { id: string; bot?: boolean; system?: boolean; };
        webhook_id?: string;
        application_id?: string | null;
        interaction_metadata?: unknown;
        message_reference?: object | null;
    };
}
interface Remover { (): void; update?(messageId?: string): void; }
interface Setting<Type extends "switch" | "text"> {
    type: Type;
    title: string;
    default: Type extends "switch" ? boolean : string;
    onChange(): void;
}
interface Host {
    settings: {
        define(schema: {
            moreUserTagsEnabled: Setting<"switch">;
            moreUserTagsShowWebhookTagFully: Setting<"switch">;
            moreUserTagsWebhookShowInChat: Setting<"switch">;
            moreUserTagsWebhookText: Setting<"text">;
        } & Record<string, Setting<"switch"> | Setting<"text">>): {
            readonly moreUserTagsEnabled: boolean;
            readonly moreUserTagsShowWebhookTagFully: boolean;
            readonly moreUserTagsWebhookShowInChat: boolean;
            readonly moreUserTagsWebhookText: string;
        } & Readonly<Record<string, boolean | string>>;
    };
    stores?: MessageLogStores;
    ui: {
        isNativeDesktopMessageAccessory?: true;
        supportsMessageAccessoryHeader?: boolean;
        currentPlace?(): Place;
        addMessageAccessory?(options: {
            placement: "header";
            shouldHydrate?(context: Place): boolean;
            render(context: MessageContext): Badge | Promise<Badge>;
        }): Remover;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}
type TagOptions = { showInChat?: boolean; text?: string; };
interface Preferences {
    enabled?: boolean;
    dontShowForBots?: boolean;
    showWebhookTagFully?: boolean;
    tagSettings?: Partial<Record<"WEBHOOK" | typeof roleTags[number]["key"], TagOptions>>;
}

const defaultLabel = "Webhook";
const isCrosspost = 1 << 1;
const maxPending = 64;

function checkedLabel(value: unknown, fallback: string) {
    if (typeof value !== "string" || value.length > 32 || /[\p{C}]/u.test(value)) return fallback;
    return value.trim() || fallback;
}

function isWebhookMessage({ message, messageId }: MessageContext, includeFollowed: boolean) {
    if (!isSnowflake(messageId) || message?.id !== messageId || !isSnowflake(message.webhook_id)
        || message.author?.id !== message.webhook_id || message.application_id != null || message.interaction_metadata != null) return false;
    const followed = (typeof message.flags === "number" && (message.flags & isCrosspost) !== 0)
        || (message.type === 0 && Boolean(message.message_reference));
    return includeFollowed || !followed;
}

export function registerMoreUserTags(host: Host, preferences: Preferences = {}) {
    const { ui, stores } = host;
    if (typeof ui.addMessageAccessory !== "function"
        || (ui.isNativeDesktopMessageAccessory === true && ui.supportsMessageAccessoryHeader !== true)) return;
    const place = ui.isNativeDesktopMessageAccessory === true && stores && typeof stores.sql === "function"
        && host.onAccountSwitch && host.onUnload ? ui.currentPlace?.bind(ui) : undefined;
    let active = true;
    let activeAccount: string | null | undefined;
    let generation = 0;
    let accessory: Remover | undefined;
    const pending = new Map<string, Promise<Badge>>();
    function redraw() {
        generation++;
        pending.clear();
        if (active) accessory?.update?.();
    }

    const webhook = preferences.tagSettings?.WEBHOOK;
    const roleSettings: Record<string, Setting<"switch"> | Setting<"text">> = {};
    if (place) {
        roleSettings.moreUserTagsHideRolesForBots = {
            type: "switch", title: "Masquer les libellés de rôle des bots", default: preferences.dontShowForBots === true, onChange: redraw
        };
        for (const { key, suffix, label } of roleTags) {
            const tag = preferences.tagSettings?.[key];
            roleSettings["moreUserTagsShow" + suffix] = {
                type: "switch", title: "Afficher le libellé · " + label, default: tag?.showInChat !== false, onChange: redraw
            };
            roleSettings["moreUserTagsText" + suffix] = {
                type: "text", title: "Texte du libellé · " + label, default: checkedLabel(tag?.text, label), onChange: redraw
            };
        }
    }

    const settings = host.settings.define({
        moreUserTagsEnabled: {
            type: "switch", title: place ? "Afficher les libellés des auteurs" : "Identifier les messages publiés par webhook",
            default: preferences.enabled === true, onChange: redraw
        },
        moreUserTagsShowWebhookTagFully: {
            type: "switch", title: "Afficher le libellé dans les annonces suivies", default: preferences.showWebhookTagFully === true, onChange: redraw
        },
        moreUserTagsWebhookShowInChat: {
            type: "switch", title: "Afficher le libellé Webhook dans les messages", default: webhook?.showInChat !== false, onChange: redraw
        },
        moreUserTagsWebhookText: {
            type: "text", title: "Texte du libellé Webhook", default: checkedLabel(webhook?.text, defaultLabel), onChange: redraw
        },
        ...roleSettings
    });

    function foreground(context: Place): MessageLogScope | undefined {
        if (!active || settings.moreUserTagsEnabled !== true || !place) return;
        try {
            const { currentUserId: accountId, channelId, guildId } = place();
            if (isSnowflake(accountId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (activeAccount === undefined || activeAccount === accountId)
                && (context.currentUserId == null || context.currentUserId === accountId)
                && (context.channelId == null || context.channelId === channelId)
                && (context.guildId == null || context.guildId === guildId)) return { accountId, channelId, guildId };
        } catch { }
    }

    function grantBadge(context: MessageContext): Badge | Promise<Badge> {
        const { message, messageId } = context;
        if (!stores || !isSnowflake(messageId) || !message || message.id !== messageId
            || message.webhook_id != null || message.author?.system === true || !isSnowflake(message.author?.id)
            || (settings.moreUserTagsHideRolesForBots === true && message.author.bot === true)) return null;
        const scope = foreground(context);
        if (!scope || message.channel_id !== scope.channelId
            || (message.guild_id != null && message.guild_id !== scope.guildId)) return null;
        const authorId = message.author.id;
        const run = generation;
        const key = [scope.accountId, scope.channelId, scope.guildId, messageId, authorId].join(":");
        const running = pending.get(key);
        if (running) return running;
        if (pending.size >= maxPending) return null;
        const promise = readMoreUserTagsPermissions(stores, scope, messageId, authorId).then(result => {
            if (!result || generation !== run || !sameLogScope(scope, foreground(context))) return null;
            for (const tag of roleTags) {
                if (result.owner && tag.key !== "OWNER") continue;
                if (settings["moreUserTagsShow" + tag.suffix] !== true) continue;
                const applies = tag.key === "OWNER" ? result.owner
                    : tag.key === "ADMINISTRATOR" ? result.bits === -1n
                        : (result.bits & tag.bits) !== 0n;
                if (applies) return { text: checkedLabel(settings["moreUserTagsText" + tag.suffix], tag.label) };
            }
            return null;
        }).finally(() => {
            if (pending.get(key) === promise) pending.delete(key);
        });
        pending.set(key, promise);
        return promise;
    }

    accessory = ui.addMessageAccessory({
        placement: "header",
        shouldHydrate(context) {
            return settings.moreUserTagsWebhookShowInChat === true
                || (foreground(context) !== undefined && roleTags.some(tag => settings["moreUserTagsShow" + tag.suffix] === true));
        },
        render(context) {
            if (!active || settings.moreUserTagsEnabled !== true) return null;
            if (settings.moreUserTagsWebhookShowInChat === true && isWebhookMessage(context, settings.moreUserTagsShowWebhookTagFully === true)) {
                return { text: checkedLabel(settings.moreUserTagsWebhookText, defaultLabel) };
            }
            return place && roleTags.some(tag => settings["moreUserTagsShow" + tag.suffix] === true) ? grantBadge(context) : null;
        }
    });

    if (place) host.onAccountSwitch?.(account => {
        activeAccount = isSnowflake(account) ? account : null;
        redraw();
    });
    host.onUnload?.(() => {
        active = false;
        redraw();
        const remove = accessory;
        accessory = undefined;
        remove?.();
    });

    return place
        ? { title: "MoreUserTags", description: "Affiche les rôles de modération et les webhooks dans les en-têtes des messages.", refresh: redraw }
        : { title: "Libellé Webhook", description: "Identifie les messages publiés par un webhook dans le chat.", refresh: redraw };
}
