/*
 * Midnightcord port of the CopyStickerLinks message action.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

type StickerFormat = 1 | 2 | 3 | 4;
type Sticker = { id: string; format: StickerFormat; name?: string; };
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
    } | null;
};
type Selection = { stickers: Sticker[]; account: string; channel: string; guild: string | null; message: string; };
export type StickerMenuAction<Context> = {
    label: string;
    visible(context: Context): boolean;
    onPress?(context: Context): void;
    children?: { label: string; onPress(context: Context): void; }[];
};

interface Host {
    ui: {
        currentPlace?(): StickerPlace | null;
        addMessageAction?(action: StickerMenuAction<MessageContext>): (() => void) | void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(listener: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxStickers = 8;
const hiddenLabelCharacters = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

function readStickers(rows: unknown): Sticker[] | undefined {
    if (rows === undefined) return [];
    if (!Array.isArray(rows) || rows.length > maxStickers) return;
    const stickers: Sticker[] = [];
    for (const row of rows) {
        const item = row as { id?: unknown; format_type?: unknown; name?: unknown; } | null;
        const id = item?.id;
        const format = item?.format_type;
        if (!isSnowflake(id) || stickers.some(sticker => sticker.id === id)
            || (format !== 1 && format !== 2 && format !== 3 && format !== 4)) return;
        const name = typeof item?.name === "string" && item.name.length <= 80 ? item.name : undefined;
        stickers.push({ id, format, name });
    }
    return stickers;
}

function sameStickers(first: Sticker[], second: Sticker[]) {
    return first.length === second.length && first.every(({ id, format }, index) => {
        const other = second[index];
        return other.id === id && other.format === format;
    });
}

function sameSelection(first: Selection, second: Selection | undefined) {
    return second !== undefined && first.account === second.account && first.channel === second.channel
        && first.guild === second.guild && first.message === second.message && sameStickers(first.stickers, second.stickers);
}

export function stickerUrl(id: string, format: StickerFormat) {
    if (format === 4) return "https://media.discordapp.net/stickers/" + id + ".gif";
    return "https://cdn.discordapp.com/stickers/" + id + (format === 3 ? ".json" : ".png");
}

export function registerCopyStickerLink(host: Host, isEnabled: () => boolean, safeName: (name: unknown) => string | undefined) {
    const { ui } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function" || typeof ui.copy !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const copy = ui.copy.bind(ui);
    const addAction = ui.addMessageAction.bind(ui);
    const choose = typeof ui.choose === "function" ? ui.choose.bind(ui) : undefined;
    const open = typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    let active = true;
    let lastAccount: string | null | undefined;
    let revision = 0;
    const clearSelections: (() => void)[] = [];
    const removeActions: (() => void)[] = [];

    function select(context: MessageContext): Selection | undefined {
        if (!active || !isEnabled() || !context) return;
        const { currentUserId: account, channelId: channel, messageId, message } = context;
        if (!isSnowflake(account) || !isSnowflake(channel)
            || (lastAccount !== undefined && lastAccount !== account) || !isSnowflake(messageId)
            || message?.id !== messageId || message.channel_id !== channel
            || !hasVisibleMessageFlags(message.flags) || ((message.flags ?? 0) & nonVisibleLogMessageFlags)
            || (message.type !== undefined && message.type !== 0 && message.type !== 19)
            || message.deleted || message.redacted || message.deleted_at != null) return;

        try {
            const current = place();
            if (current?.currentUserId !== account || current.channelId !== channel) return;
            const guild = current.guildId ?? null;
            if ((guild !== null && !isSnowflake(guild)) || (context.guildId != null && context.guildId !== guild)
                || (message.guild_id != null && message.guild_id !== guild)) return;

            const primary = readStickers(message.sticker_items);
            const legacy = readStickers(message.stickers);
            if (!primary || !legacy) return;
            const stickers = message.sticker_items === undefined ? legacy : primary;
            if (!stickers.length) return;
            if (legacy.length && (stickers.length !== legacy.length || stickers.some(sticker =>
                !legacy.some(item => item.id === sticker.id && item.format === sticker.format)))) return;
            return { stickers, account, channel, guild, message: messageId };
        } catch { }
    }

    function reset() {
        revision++;
        clearSelections.forEach(clear => clear());
    }

    type Intent = "copy" | "open";
    function perform(intent: Intent, sticker: Sticker) {
        const url = stickerUrl(sticker.id, sticker.format);
        if (intent === "open") {
            try { open?.(url); }
            catch { ui.toast?.("Impossible d’ouvrir le lien du sticker."); }
            return;
        }
        try { copy(url); }
        catch { return ui.toast?.("Impossible de copier le lien du sticker."); }
        ui.toast?.("Lien du sticker copié.");
    }

    async function pick(selected: Selection, context: MessageContext, intent: Intent, openedIn: number) {
        if (!choose) return;
        try {
            const index = await choose({
                title: "Choisir un sticker",
                options: selected.stickers.map(({ name, id }) => {
                    const label = safeName(name)?.replace(hiddenLabelCharacters, "").trim();
                    return (label || "Sticker") + " · " + id;
                })
            });
            if (revision !== openedIn || !Number.isInteger(index) || index < 0
                || !sameSelection(selected, select(context))) return;
            const sticker = selected.stickers[index];
            if (sticker) perform(intent, sticker);
        } catch {
            if (revision === openedIn && sameSelection(selected, select(context))) ui.toast?.("Impossible de choisir un sticker.");
        }
    }

    function add(label: string, singleIntent?: Intent) {
        let shown: Selection | undefined;
        clearSelections.push(() => { shown = undefined; });
        function press(context: MessageContext, intent: Intent) {
            const displayed = shown;
            shown = undefined;
            if (!displayed || !sameSelection(displayed, select(context))) return;
            reset();
            if (singleIntent) perform(intent, displayed.stickers[0]);
            else void pick(displayed, context, intent, revision);
        }

        const remove = addAction({
            label,
            visible(context) {
                const selection = select(context);
                shown = selection && (singleIntent ? selection.stickers.length === 1 : selection.stickers.length > 1)
                    ? selection
                    : undefined;
                return shown !== undefined;
            },
            ...(singleIntent ? { onPress: (context: MessageContext) => press(context, singleIntent) } : {
                children: [
                    { label: "Copier le lien", onPress: (context: MessageContext) => press(context, "copy") },
                    ...(open ? [{ label: "Ouvrir le lien", onPress: (context: MessageContext) => press(context, "open") }] : [])
                ]
            })
        });
        if (remove) removeActions.push(remove);
    }

    add("Copier le lien du sticker", "copy");
    if (open) add("Ouvrir le lien du sticker", "open");
    if (choose) add("Liens des stickers");
    host.onAccountSwitch(account => {
        lastAccount = isSnowflake(account) ? account : null;
        reset();
    });
    host.onUnload(() => {
        active = false;
        reset();
        removeActions.forEach(remove => remove());
    });
    return reset;
}
