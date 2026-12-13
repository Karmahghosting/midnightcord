/*
 * Midnightcord port of the direct CopyStickerLinks action.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

type StickerFormat = 1 | 2 | 3 | 4;
type Sticker = { id: string; format: StickerFormat; };
export type StickerPlace = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type MessageContext = StickerPlace & {
    messageId: string;
    message?: {
        id: string;
        channel_id: string;
        guild_id?: string | null;
        type?: number;
        flags?: number;
        deleted?: unknown;
        redacted?: unknown;
        deleted_at?: unknown;
        sticker_items?: unknown;
        stickers?: unknown;
    };
};
type Selection = Sticker & { account: string; channel: string; guild: string | null; message: string; };
type Action = { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; };

interface Host {
    ui: {
        currentPlace?(): StickerPlace;
        addMessageAction?(action: Action): (() => void) | void;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(listener: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

function oneSticker(rows: unknown): Sticker | null | undefined {
    if (rows === undefined || (Array.isArray(rows) && rows.length === 0)) return null;
    if (!Array.isArray(rows) || rows.length !== 1) return;
    const item = rows[0] as { id?: unknown; format_type?: unknown; } | null;
    const format = item?.format_type;
    if (isSnowflake(item?.id) && (format === 1 || format === 2 || format === 3 || format === 4)) return { id: item.id, format };
}

export function stickerUrl(id: string, format: StickerFormat) {
    if (format === 4) return `https://media.discordapp.net/stickers/${id}.gif`;
    return `https://cdn.discordapp.com/stickers/${id}.${format === 3 ? "json" : "png"}`;
}

export function registerCopyStickerLink(host: Host, isEnabled: () => boolean) {
    const { ui } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function" || typeof ui.copy !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const copy = ui.copy.bind(ui);
    let active = true;
    let lastAccount: string | null | undefined;
    let visibleSelection: Selection | undefined;
    function select(context: MessageContext): Selection | undefined {
        if (!active || !isEnabled() || !context) return;
        const { currentUserId: account, channelId: channel, messageId, message } = context;
        if (!isSnowflake(account) || !isSnowflake(channel)
            || (lastAccount !== undefined && lastAccount !== account) || !isSnowflake(messageId)
            || message?.id !== messageId || message.channel_id !== channel
            || !hasVisibleMessageFlags(message.flags) || ((message.flags ?? 0) & nonVisibleLogMessageFlags)
            || (message.type !== undefined && message.type !== 0 && message.type !== 19)
            || message.deleted || message.redacted || message.deleted_at != null) return;

        const primary = oneSticker(message.sticker_items);
        const legacy = oneSticker(message.stickers);
        if (primary === undefined || legacy === undefined) return;
        const sticker = message.sticker_items === undefined ? legacy : primary;
        if (!sticker || (legacy && (legacy.id !== sticker.id || legacy.format !== sticker.format))) return;
        try {
            const current = place();
            if (current.currentUserId !== account || current.channelId !== channel) return;
            const guild = current.guildId ?? context.guildId ?? message.guild_id ?? null;
            if ((guild !== null && !isSnowflake(guild)) || (context.guildId != null && context.guildId !== guild)
                || (message.guild_id != null && message.guild_id !== guild)) return;
            return { ...sticker, account, channel, guild, message: messageId };
        } catch { }
    }

    const removeAction = ui.addMessageAction({
        label: "Copier le lien du sticker",
        visible(context) {
            visibleSelection = select(context);
            return visibleSelection !== undefined;
        },
        onPress(context) {
            const shown = visibleSelection;
            visibleSelection = undefined;
            const current = shown && select(context);
            if (!shown || !current || shown.account !== current.account || shown.channel !== current.channel
                || shown.guild !== current.guild || shown.message !== current.message || shown.id !== current.id || shown.format !== current.format) return;
            try { copy(stickerUrl(current.id, current.format)); }
            catch { return ui.toast?.("Impossible de copier le lien du sticker."); }
            ui.toast?.("Lien du sticker copié.");
        }
    });
    host.onAccountSwitch(account => {
        lastAccount = isSnowflake(account) ? account : null;
        visibleSelection = undefined;
    });
    host.onUnload(() => {
        active = false;
        visibleSelection = undefined;
        removeAction?.();
    });
    return () => { visibleSelection = undefined; };
}
