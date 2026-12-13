/*
 * Midnightcord port of QuickMention by kemo.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & { messageId: string; message?: {
    id: string; channel_id: string; guild_id?: string | null; author?: { id?: string; }; type?: number; flags?: number;
    deleted?: unknown; redacted?: unknown; deleted_at?: unknown;
}; };
type Selection = { accountId: string; channelId: string; guildId: string | null; messageId: string; authorId: string; };
type Setting = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    settings: { define(schema: { quickMentionEnabled: Setting; }): { readonly quickMentionEnabled: boolean; }; };
    ui: {
        currentPlace?(): Place;
        insertComposerForForeground?(draft: { accountId: string; channelId: string; text: string; }): Promise<boolean>;
        addMessageAction?(action: { label: string; visible(context: Context): boolean; onPress(context: Context): void; }): () => void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

function sameSelection(a: Selection, b: Selection | undefined) {
    return a.accountId === b?.accountId && a.channelId === b.channelId && a.guildId === b.guildId
        && a.messageId === b.messageId && a.authorId === b.authorId;
}

export function registerQuickMention(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.insertComposerForForeground !== "function"
        || typeof ui.addMessageAction !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const insert = ui.insertComposerForForeground.bind(ui);
    let active = true;
    let account: string | null | undefined;
    let offer: Selection | undefined;
    let revision = 0;
    let inserting = false;
    function invalidate() { offer = undefined; revision++; }
    const settings = host.settings.define({
        quickMentionEnabled: { type: "switch", title: "Mentionner l’auteur depuis le menu d’un message",
            default: defaults.enabled === true, onChange: invalidate }
    });

    function select(context: Context): Selection | undefined {
        if (!active || settings.quickMentionEnabled !== true) return;
        const { message, messageId } = context;
        const authorId = message?.author?.id;
        if (!isSnowflake(messageId) || message?.id !== messageId || !isSnowflake(authorId)
            || (message.type !== undefined && message.type !== 0 && message.type !== 19)
            || !hasVisibleMessageFlags(message.flags) || ((message.flags ?? 0) & nonVisibleLogMessageFlags) !== 0
            || message.deleted || message.redacted || message.deleted_at != null) return;
        try {
            const { currentUserId: accountId, channelId, guildId } = place();
            if (!isSnowflake(accountId) || !isSnowflake(channelId) || (guildId != null && !isSnowflake(guildId))
                || (account !== undefined && account !== accountId) || context.currentUserId !== accountId
                || context.channelId !== channelId || message.channel_id !== channelId
                || (context.guildId != null && context.guildId !== guildId)
                || (message.guild_id != null && message.guild_id !== guildId)) return;
            return { accountId, channelId, guildId: guildId ?? null, messageId, authorId };
        } catch { }
    }

    const remove = ui.addMessageAction({
        label: "Mentionner l’auteur",
        visible(context) { offer = inserting ? undefined : select(context); return offer !== undefined; },
        async onPress(context) {
            const selection = offer;
            offer = undefined;
            if (!selection || inserting || !sameSelection(selection, select(context))) return;
            inserting = true;
            const started = revision;
            let inserted = false;
            try {
                const { accountId, channelId, authorId } = selection;
                inserted = await insert({ accountId, channelId, text: "<@" + authorId + "> " });
            } catch { }
            finally { inserting = false; }
            if (!inserted && started === revision && sameSelection(selection, select(context))) {
                try { ui.toast?.("Le champ du message n’est pas disponible."); } catch { }
            }
        }
    });
    host.onAccountSwitch(user => { account = user; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); try { remove(); } catch { } });
    return { title: "QuickMention", description: "Insère la mention de l’auteur dans le brouillon du salon affiché." };
}
