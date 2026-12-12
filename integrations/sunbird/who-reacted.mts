/*
 * Midnightcord port of WhoReacted's reaction avatar preview.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Message = {
    id?: unknown; channel_id?: unknown; guild_id?: unknown; flags?: number; type?: unknown;
    reactions?: unknown; deleted?: unknown; redacted?: unknown; deleted_at?: unknown;
};
type Context = Place & { messageId: string; message?: Message; };
type Change = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type ReactionType = 0 | 1;
type Emoji = { id: string | null; name: string; };
type Query = { accountId: string; channelId: string; messageId: string; emoji: Emoji; type: ReactionType; };
type Reaction = { emoji: Emoji; type: ReactionType; };
type Scope = { accountId: string; channelId: string; guildId: string | null; };
type Selection = Scope & { messageId: string; reactions: Reaction[]; };
type User = { id: string; label: string; avatar: string; };
type Page = { revoke(): void; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; title?: string; }
    | { type: "image"; title: string; url: string; width: number; height: number; }
    | { type: "buttons"; buttons: Button[]; };

interface Host {
    platform?: string;
    discord?: { reactingUsers?(query: Query): Promise<unknown>; };
    settings: { define(schema: {
        whoReactedEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        whoReactedAvatarClick: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly whoReactedEnabled: boolean; readonly whoReactedAvatarClick: boolean; }; };
    ui: {
        supportsPageImages?: true;
        supportsRevocablePageOnClose?: true;
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(context: Context): boolean; onPress(context: Context): void; }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(text: string): void;
        openUrl?(url: string): void;
    };
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (data: Change) => void): void;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Qui a réagi ?";
const cdn = "https://cdn.discordapp.com";
const hash = /^(?:a_)?[0-9a-f]{32}(?![\s\S])/u;
const unicodeEmoji = /^(?=.*[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3])[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\u20E3\uFE0E\uFE0F#*0-9\u{E0020}-\u{E007F}]+(?![\s\S])/u;
const maxReactions = 20;
const maxUsers = 5;
const pageSize = 5;

function record(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function readEmoji(value: unknown): Emoji | undefined {
    const emoji = record(value);
    if (!emoji || typeof emoji.name !== "string" || emoji.name.length > 64 || emoji.available === false) return;
    if (isSnowflake(emoji.id) && /^[A-Za-z0-9_]{2,32}(?![\s\S])/u.test(emoji.name)) return { id: emoji.id, name: emoji.name };
    if (emoji.id === null && unicodeEmoji.test(emoji.name)) return { id: null, name: emoji.name };
}

function positive(value: unknown) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function readReactions(value: unknown) {
    const results = new Map<string, Reaction>();
    if (!Array.isArray(value) || value.length > maxReactions) return [];
    for (const raw of value) {
        const reaction = record(raw);
        const emoji = readEmoji(reaction?.emoji);
        if (!reaction || !emoji) continue;
        const details = record(reaction.count_details);
        const key = emoji.id ?? emoji.name;
        if (positive(details ? details.normal : reaction.count) && !results.has("0:" + key)) results.set("0:" + key, { emoji, type: 0 });
        if (positive(details?.burst) && !results.has("1:" + key)) results.set("1:" + key, { emoji, type: 1 });
    }
    return [...results.values()];
}

function usersFrom(value: unknown): User[] | undefined {
    if (!Array.isArray(value) || value.length > maxUsers) return;
    const picked = new Map<string, User>();
    for (const entry of value) {
        const user = record(entry);
        if (!user || !isSnowflake(user.id) || picked.has(user.id)) continue;
        let avatar: string;
        if (typeof user.avatar === "string" && hash.test(user.avatar)) {
            avatar = `${cdn}/avatars/${user.id}/${user.avatar}.webp?size=128`;
        } else if (user.avatar === null && user.discriminator === "0") {
            avatar = `${cdn}/embed/avatars/${(BigInt(user.id) >> 22n) % 6n}.png`;
        } else if (user.avatar === null && typeof user.discriminator === "string"
            && /^[0-9]{4}(?![\s\S])/u.test(user.discriminator) && user.discriminator !== "0000") {
            avatar = `${cdn}/embed/avatars/${Number(user.discriminator) % 5}.png`;
        } else continue;
        const label = safeProfileName(user.global_name) ?? safeProfileName(user.username) ?? "Compte Discord";
        picked.set(user.id, { id: user.id, label, avatar });
    }
    // An empty server result differs from a nonempty result that could not be decoded.
    if (!value.length || picked.size) return [...picked.values()];
}

function reactionLabel({ emoji, type }: Reaction) {
    return (emoji.id === null ? emoji.name : ":" + emoji.name + ":") + (type === 1 ? " · Super-réaction" : " · Réaction");
}

export function registerWhoReacted(host: Host, defaults: { enabled?: boolean; avatarClick?: boolean; } = {}) {
    const { ui, discord, gateway } = host;
    if ((host.platform !== undefined && host.platform !== "windows") || ui.supportsPageImages !== true
        || ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function"
        || typeof ui.addMessageAction !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof discord?.reactingUsers !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.on !== "function"
        || gateway?.messageUpdate == null || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;

    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const read = discord.reactingUsers.bind(discord);
    const openUrl = typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    let active = true;
    let owner: string | null | undefined;
    let selected: Selection | undefined;
    let page: Page | undefined;
    let view: object | undefined;
    let reading = false;
    const settings = host.settings.define({
        whoReactedEnabled: { type: "switch", title: "Afficher les personnes qui ont réagi", default: defaults.enabled === true, onChange: invalidate },
        whoReactedAvatarClick: { type: "switch", title: "Proposer l’ouverture du profil sous l’avatar", default: defaults.avatarClick === true, onChange: invalidate }
    });

    function foreground(): Scope | undefined {
        if (!active || settings.whoReactedEnabled !== true) return;
        try {
            const { currentUserId: accountId, channelId, guildId } = getPlace();
            if (isSnowflake(accountId) && isSnowflake(channelId) && (guildId == null || isSnowflake(guildId))
                && (owner === undefined || owner === accountId)) return { accountId, channelId, guildId: guildId ?? null };
        } catch { }
    }

    function select(context: Context): Selection | undefined {
        const place = foreground();
        const { message, messageId } = context;
        if (!place || !isSnowflake(messageId) || message?.id !== messageId
            || context.channelId !== place.channelId || message.channel_id !== place.channelId
            || (context.currentUserId != null && context.currentUserId !== place.accountId)
            || (context.guildId != null && context.guildId !== place.guildId)
            || (message.guild_id != null && message.guild_id !== place.guildId)
            || (message.type !== undefined && message.type !== 0 && message.type !== 19)
            || !hasVisibleMessageFlags(message.flags) || ((message.flags ?? 0) & ((1 << 7) | (1 << 14) | (1 << 19)))
            || message.deleted || message.deleted_at != null || message.redacted) return;
        const reactions = readReactions(message.reactions);
        if (reactions.length) return { ...place, messageId, reactions };
    }

    function closePage() {
        const previous = page;
        page = undefined;
        view = undefined;
        try { previous?.revoke(); } catch { }
    }

    function invalidate() {
        selected = undefined;
        closePage();
    }

    function current(selection: Selection) {
        if (selected !== selection) return false;
        const place = foreground();
        if (place?.accountId === selection.accountId && place.channelId === selection.channelId && place.guildId === selection.guildId) return true;
        invalidate();
        return false;
    }

    function changed(change: Change) {
        const selection = selected;
        if (!selection || change?.channel_id !== selection.channelId
            || (change.guild_id != null && change.guild_id !== selection.guildId)) return;
        if (change.id === selection.messageId
            || (Array.isArray(change.ids) && change.ids.length <= 100 && change.ids.includes(selection.messageId))) invalidate();
    }

    function toast(text: string) { try { ui.toast?.(text); } catch { } }

    function show(selection: Selection, sections: (valid: () => boolean) => Section[]) {
        if (!current(selection)) return;
        closePage();
        const ticket = view = {};
        const valid = () => view === ticket && current(selection);
        try {
            const opened = open({
                title, sections: sections(valid),
                onClose() { if (view === ticket && selected === selection) invalidate(); }
            });
            if (valid()) page = opened;
            else opened.revoke();
        } catch {
            if (valid()) invalidate();
        }
    }

    function list(selection: Selection, position: number) {
        show(selection, valid => {
            const buttons = selection.reactions.slice(position * pageSize, (position + 1) * pageSize);
            const sections: Section[] = [
                { type: "text", text: "Choisis une réaction pour afficher jusqu’à cinq comptes." },
                ...buttons.map(reaction => ({ type: "buttons" as const, buttons: [{
                    label: reactionLabel(reaction), onPress() { if (valid()) void load(selection, position, reaction, valid); }
                }] }))
            ];
            const navigation: Button[] = [];
            if (position > 0) navigation.push({ label: "Page précédente", onPress() { if (valid()) list(selection, position - 1); } });
            if ((position + 1) * pageSize < selection.reactions.length) {
                navigation.push({ label: "Page suivante", onPress() { if (valid()) list(selection, position + 1); } });
            }
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
            return sections;
        });
    }

    async function load(selection: Selection, position: number, reaction: Reaction, valid: () => boolean) {
        if (reading || !valid()) return;
        reading = true;
        try {
            const { accountId, channelId, messageId } = selection;
            const response = await read({ accountId, channelId, messageId, ...reaction });
            if (!valid()) return;
            const users = usersFrom(response);
            if (!users) return toast("Impossible d’afficher les comptes de cette réaction.");
            show(selection, stillVisible => {
                const sections: Section[] = [{
                    type: "text", title: reactionLabel(reaction),
                    text: users.length ? `${users.length} compte${users.length === 1 ? "" : "s"} affiché${users.length === 1 ? "" : "s"}` : "Aucun compte disponible pour cette réaction."
                }];
                for (const user of users) {
                    sections.push({ type: "image", title: user.label, url: user.avatar, width: 64, height: 64 });
                    if (openUrl && settings.whoReactedAvatarClick === true) sections.push({ type: "buttons", buttons: [{
                        label: "Ouvrir le profil de " + user.label, onPress() {
                            if (stillVisible() && settings.whoReactedAvatarClick === true) openUrl("https://discord.com/users/" + user.id);
                        }
                    }] });
                }
                sections.push({ type: "buttons", buttons: [{ label: "Retour aux réactions", onPress() {
                    if (stillVisible()) list(selection, position);
                } }] });
                return sections;
            });
        } catch {
            if (valid()) toast("Impossible de lire cette réaction depuis Discord.");
        } finally { reading = false; }
    }

    const removeAction = ui.addMessageAction({
        label: title,
        visible: context => Boolean(select(context)),
        onPress(context) {
            const result = select(context);
            if (!result) return;
            invalidate();
            selected = result;
            list(result, 0);
        }
    });
    for (const signal of [gateway.messageUpdate, gateway.messageDelete, gateway.messageDeleteBulk]) host.on(signal, changed);
    host.onAccountSwitch(id => { owner = isSnowflake(id) ? id : null; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); removeAction(); });
    return { title: "WhoReacted", description: "Affiche les avatars des personnes qui ont réagi depuis le menu d’un message." };
}
