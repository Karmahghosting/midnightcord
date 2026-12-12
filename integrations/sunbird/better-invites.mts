/*
 * Midnightcord port of BetterInvites by iamme and thororen.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type MessageContext = Place & {
    messageId: string;
    message?: { id: string; channel_id: string; guild_id?: string | null; content?: string; flags?: number; type?: number; };
};
type Scope = { account: string; channel: string; guild: string | null; };
type Selection = Scope & { messageId: string; codes: string[]; };
type MessageChange = { id?: unknown; ids?: unknown; channel_id?: unknown; };
type Section = { type: "text"; title: string; text: string; };
type Page = { revoke(): void; };
type ReadResponse = { readonly ok: boolean; readonly status: number; text(): string; };

interface Host {
    settings: { define(schema: {
        betterInvitesEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly betterInvitesEnabled: boolean; }; };
    discord?: { getForForeground?(accountId: string, path: string): Promise<ReadResponse>; };
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (change: MessageChange) => void): void;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): Place;
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(message: string): void;
    };
}

const label = "Prévisualiser l’invitation Discord";
const unavailable = "Impossible de lire cette invitation Discord.";
const maxCodes = 5;
const maxMessage = 4000;
const maxResponse = 64 * 1024;
const hiddenContent = /[\p{Cf}\p{Surrogate}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;
const unsafeDisplay = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;
const inviteToken = /^(?:[<(\[])?https:\/\/(?:discord\.gg\/|discord\.com\/invite\/)([a-z0-9-]{2,32})[>)\].,!;:]*$/i;

function inviteCodes(text: unknown) {
    if (typeof text !== "string" || text.length > maxMessage || hiddenContent.test(text)
        || text.includes("||") || text.includes("`")) return [];
    const codes = new Set<string>();
    for (const token of text.split(/\s+/u)) {
        const code = inviteToken.exec(token)?.[1];
        if (code) codes.add(code);
        if (codes.size === maxCodes) break;
    }
    return [...codes];
}

function readObject(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function readLabel(value: unknown, limit: number) {
    if (typeof value !== "string" || value.length > limit || unsafeDisplay.test(value)) return;
    return value.trim() || undefined;
}

function readCount(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
}

function expiration(value: unknown) {
    if (value === null) return "Sans expiration";
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) {
        const expires = new Date(value);
        if (Number.isFinite(expires.getTime())) return expires.toISOString().slice(0, 16).replace("T", " à ") + " UTC";
    }
}

function inviteSections(response: ReadResponse, code: string): Section[] | undefined {
    const text = response.text();
    if (typeof text !== "string" || text.length > maxResponse) return;
    const invite = readObject(JSON.parse(text));
    if (!invite || invite.code !== code || (invite.type !== undefined && invite.type !== 0)) return;
    const guild = readObject(invite.guild);
    const guildName = readLabel(guild?.name, 200);
    if (!isSnowflake(guild?.id) || !guildName) return;
    const result: Section[] = [{ type: "text", title: "Serveur", text: guildName }];
    const add = (title: string, value: string | undefined) => {
        if (value) result.push({ type: "text", title, text: value });
    };
    const channel = readObject(invite.channel);
    const inviter = readObject(invite.inviter);
    const members = readCount(invite.approximate_member_count);
    const online = readCount(invite.approximate_presence_count);
    add("Description", readLabel(guild.description, 512));
    if (isSnowflake(channel?.id)) add("Salon", readLabel(channel.name, 200));
    if (isSnowflake(inviter?.id)) add("Invitation créée par", readLabel(inviter.global_name, 80) ?? readLabel(inviter.username, 80));
    add("Expiration", expiration(invite.expires_at));
    if (members !== undefined) add("Membres (estimation)", online !== undefined && online <= members ? `${members} · ${online} en ligne` : String(members));
    return result;
}

function samePlace(a: Scope, b: Scope | undefined) {
    return a.account === b?.account && a.channel === b.channel && a.guild === b.guild;
}

export function registerBetterInvites(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, discord, gateway } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.choose !== "function" || typeof discord?.getForForeground !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.on !== "function"
        || gateway?.messageUpdate == null || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;
    const getPlace = ui.currentPlace.bind(ui);
    const choose = ui.choose.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const get = discord.getForForeground.bind(discord);
    let active = true;
    let notedAccount: string | null | undefined;
    let selection: Selection | undefined;
    let page: Page | undefined;
    const settings = host.settings.define({
        betterInvitesEnabled: { type: "switch", title: "Aperçu des invitations Discord", default: defaults.enabled === true, onChange: invalidate }
    });

    function foreground(): Scope | undefined {
        if (!active || settings.betterInvitesEnabled !== true) return;
        try {
            const { currentUserId: account, channelId: channel, guildId: guild } = getPlace();
            if (isSnowflake(account) && (notedAccount === undefined || account === notedAccount) && isSnowflake(channel)
                && (guild == null || isSnowflake(guild))) return { account, channel, guild: guild ?? null };
        } catch { }
    }

    function selected(context: MessageContext): Selection | undefined {
        const scope = foreground();
        const { message, messageId, channelId, currentUserId } = context;
        if (!scope || scope.channel !== channelId || (currentUserId != null && currentUserId !== scope.account)
            || !isSnowflake(messageId) || message?.id !== messageId || message.channel_id !== scope.channel
            || (message.guild_id != null && message.guild_id !== scope.guild)
            || (message.type !== 0 && message.type !== 19) || !hasVisibleMessageFlags(message.flags)) return;
        const codes = inviteCodes(message.content);
        if (codes.length) return { ...scope, messageId, codes };
    }

    function invalidate() {
        selection = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function current(source: Selection) {
        return selection === source && samePlace(source, foreground());
    }

    function notice(message: string) { try { ui.toast?.(message); } catch { } }

    async function preview(source: Selection) {
        try {
            const index = source.codes.length === 1 ? 0 : await choose({
                title: "Quelle invitation prévisualiser ?",
                options: source.codes.map(code => "discord.gg/" + code)
            });
            if (!current(source)) return;
            const code = Number.isInteger(index) ? source.codes[index] : undefined;
            if (!code) return;
            const response = await get(source.account, `/invites/${code}?with_counts=true`);
            if (!current(source)) return;
            if (!response.ok) return notice(response.status === 404
                ? "Cette invitation est introuvable ou a expiré."
                : response.status === 429 ? "Discord limite la consultation des invitations. Réessaie dans un moment." : unavailable);
            const sections = inviteSections(response, code);
            if (!sections) return notice("L’aperçu d’un serveur n’est pas disponible pour cette invitation.");
            let panel: Page | undefined;
            panel = page = open({ title: "Aperçu de l’invitation", sections, onClose() { if (panel && page === panel) invalidate(); } });
        } catch { if (current(source)) notice(unavailable); }
        finally { if (selection === source && !page) selection = undefined; }
    }

    function messageChanged({ id, ids, channel_id }: MessageChange) {
        if (selection && channel_id === selection.channel
            && (id === selection.messageId || (Array.isArray(ids) && ids.includes(selection.messageId)))) invalidate();
    }

    const removeAction = ui.addMessageAction({
        label,
        visible: context => selected(context) !== undefined,
        onPress(context) {
            const source = selected(context);
            if (!source || (selection && current(selection))) return;
            invalidate();
            selection = source;
            void preview(source);
        }
    });
    host.on(gateway.messageUpdate, messageChanged);
    host.on(gateway.messageDelete, messageChanged);
    host.on(gateway.messageDeleteBulk, messageChanged);
    host.onAccountSwitch(accountId => {
        notedAccount = isSnowflake(accountId) ? accountId : null;
        invalidate();
    });
    host.onUnload(() => {
        active = false;
        invalidate();
        try { removeAction(); } catch { }
    });
    return {
        title: "BetterInvites",
        description: "Affiche les détails des liens d’invitation Discord depuis le menu d’un message.",
        enabledSetting: "betterInvitesEnabled" as const
    };
}
