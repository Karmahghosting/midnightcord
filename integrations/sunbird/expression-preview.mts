/* Expression preview from the Midnightcord ExpressionCloner workflow. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";
import { customEmojiMarkdown, visibleCustomEmojis } from "./visible-expression-markup.mts";

type Place = { currentUserId: string | null; channelId: string | null; guildId?: string | null; };
type Message = {
    id?: unknown; channel_id?: unknown; guild_id?: unknown; flags?: number; type?: unknown;
    content?: unknown; reactions?: unknown; sticker_items?: unknown; stickers?: unknown;
    deleted?: unknown; deleted_at?: unknown; redacted?: unknown;
};
type Context = { messageId: string; channelId: string | null; currentUserId: string | null; message?: Message; };
type Expression = { id: string; name: string; kind: "emoji" | "sticker"; format: string; url: string; markdown?: string; };
type Selection = { messageId: string; place: Place; items: readonly Expression[]; expiresAt: number; };
type MessageChange = { id?: unknown; ids?: unknown; channel_id?: unknown; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };

interface Host {
    settings: { define(schema: {
        expressionPreviewEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly expressionPreviewEnabled: boolean; }; };
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(ctx: Context): boolean; onPress(ctx: Context): void; }): (() => void) | void;
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
        copy?(text: string): void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    gateway?: Partial<Record<"messageUpdate" | "messageDelete" | "messageDeleteBulk", unknown>>;
    on?(signal: unknown, handler: (change: MessageChange, accepted?: boolean) => void): void;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Expressions du message";
const maximumItems = 24;
const maximumContent = 8_000;
const pageSize = 5;
const lifetimeMs = 30_000;

function record(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function emoji(id: unknown, name: unknown, animated: unknown): Expression | undefined {
    if (!isSnowflake(id) || typeof name !== "string" || !/^[A-Za-z0-9_]{2,32}(?![\s\S])/.test(name)
        || (animated !== undefined && typeof animated !== "boolean")) return;
    return {
        id, name, kind: "emoji", format: animated ? "WebP animé" : "WebP",
        markdown: customEmojiMarkdown({ id, name, animated: animated === true }),
        url: `https://cdn.discordapp.com/emojis/${id}.webp${animated ? "?animated=true" : ""}`
    };
}

function sticker(value: unknown): Expression | undefined {
    const item = record(value);
    if (!isSnowflake(item?.id)) return;
    const { id, name, format_type: type } = item;
    if (type !== 1 && type !== 2 && type !== 4) return;
    const label = typeof name === "string" && name.length <= 60
        && /^[\p{L}\p{M}\p{N} _'-]+(?![\s\S])/u.test(name.trim()) ? name.trim() : "Sticker";
    return {
        id, name: label, kind: "sticker", format: type === 4 ? "GIF" : type === 2 ? "APNG" : "PNG",
        url: type === 4 ? `https://media.discordapp.net/stickers/${id}.gif` : `https://cdn.discordapp.com/stickers/${id}.png`
    };
}

function itemsFrom(message: Message) {
    const items = new Map<string, Expression>();
    function add(item: Expression | undefined) {
        if (!item || items.size >= maximumItems) return;
        const key = item.kind + item.id;
        if (!items.has(key)) items.set(key, item);
    }

    const { content, reactions, sticker_items: compactStickers, stickers } = message;
    if (typeof content === "string" && content.length <= maximumContent) {
        for (const item of visibleCustomEmojis(content)) {
            add(emoji(item.id, item.name, item.animated));
            if (items.size >= maximumItems) break;
        }
    }

    if (Array.isArray(reactions)) {
        for (const reaction of reactions.slice(0, maximumItems)) {
            const item = record(record(reaction)?.emoji);
            if (item) add(emoji(item.id, item.name, item.animated));
        }
    }
    for (const list of [compactStickers, stickers]) {
        if (Array.isArray(list)) for (const item of list.slice(0, maximumItems)) add(sticker(item));
    }
    return [...items.values()];
}

function samePlace(before: Place, after: Place | undefined) {
    return before.currentUserId === after?.currentUserId && before.channelId === after?.channelId && before.guildId === after?.guildId;
}

export function registerExpressionPreview(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const openUrl = typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    const sleep = host.sleep.bind(host);
    let account: string | null | undefined;
    let active = true;
    let current: Selection | undefined;
    let shown: Page | undefined;
    let view: object | undefined;
    const settings = host.settings.define({
        expressionPreviewEnabled: { type: "switch", title: "Afficher les expressions dans le menu des messages", default: defaults.enabled === true, onChange: invalidate }
    });

    function selectedPlace() {
        if (!active || settings.expressionPreviewEnabled !== true) return;
        try {
            const place = getPlace();
            if (isSnowflake(place?.currentUserId) && isSnowflake(place.channelId)
                && (place.guildId == null || isSnowflake(place.guildId))
                && (account === undefined || account === place.currentUserId)) return { ...place, guildId: place.guildId ?? null };
        } catch { }
    }

    function getSelection(context: Context) {
        const { message, messageId, channelId, currentUserId } = context;
        const place = selectedPlace();
        if (!place || !isSnowflake(messageId) || message?.id !== messageId || channelId !== place.channelId
            || currentUserId !== place.currentUserId || message.channel_id !== place.channelId
            || (message.guild_id != null && message.guild_id !== place.guildId)
            || !hasVisibleMessageFlags(message.flags) || ((message.flags ?? 0) & nonVisibleLogMessageFlags)
            || (message.type !== undefined && message.type !== 0 && message.type !== 19)
            || message.deleted || message.deleted_at != null || message.redacted) return;
        const items = itemsFrom(message);
        if (items.length) return { messageId, place, items, expiresAt: Date.now() + lifetimeMs };
    }

    function closePage() {
        const previous = shown;
        shown = undefined;
        view = undefined;
        try { previous?.revoke(); } catch { }
    }

    function invalidate() {
        current = undefined;
        closePage();
    }

    function valid(selection: Selection) {
        if (selection !== current) return false;
        if (Date.now() >= selection.expiresAt || !samePlace(selection.place, selectedPlace())) {
            invalidate();
            return false;
        }
        return true;
    }

    async function watch(selection: Selection) {
        try {
            while (valid(selection)) await sleep(Math.min(1_000, Math.max(1, selection.expiresAt - Date.now())));
        } catch {
            if (selection === current) invalidate();
        }
    }

    function display(selection: Selection, page: number, picked?: Expression) {
        if (!valid(selection)) return;
        closePage();
        const ticket = view = {};
        const sections: Section[] = [];
        function button(label: string, press: () => void): Button {
            return { label, onPress() {
                if (ticket !== view || !valid(selection)) return;
                try { press(); } catch { ui.toast?.("Action indisponible pour cette expression."); }
            } };
        }
        const label = (item: Expression) => item.kind === "emoji" ? `:${item.name}:` : item.name;
        if (picked) {
            sections.push({ type: "text", title: label(picked), text: `${picked.kind === "emoji" ? "Émoji" : "Sticker"} · ${picked.format}\nIdentifiant ${picked.id}` });
            const actions = [button("Copier le lien", () => copy(picked.url))];
            const markdown = picked.markdown;
            if (markdown) actions.push(button("Copier le code Markdown", () => copy(markdown)));
            if (openUrl) actions.push(button("Aperçu dans le navigateur", () => openUrl(picked.url)));
            if (selection.items.length > 1) actions.push(button("Autres expressions", () => display(selection, page)));
            sections.push({ type: "buttons", buttons: actions });
        } else {
            const last = Math.ceil(selection.items.length / pageSize) - 1;
            const start = page * pageSize;
            const items = selection.items.slice(start, start + pageSize);
            if (last > 0) sections.push({ type: "text", text: `Page ${page + 1} sur ${last + 1}` });
            for (const item of items) {
                sections.push({ type: "buttons", buttons: [button(`${label(item)} · ${item.format}`, () => display(selection, page, item))] });
            }
            const navigation: Button[] = [];
            if (page > 0) navigation.push(button("Page précédente", () => display(selection, page - 1)));
            if (page < last) navigation.push(button("Page suivante", () => display(selection, page + 1)));
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
        }

        try {
            const opened = open({ title, sections });
            if (ticket === view && valid(selection)) shown = opened;
            else opened.revoke();
        } catch { }
    }

    const removeAction = ui.addMessageAction({
        label: title,
        visible: context => Boolean(getSelection(context)),
        onPress(context) {
            const selection = getSelection(context);
            if (!selection) return;
            invalidate();
            current = selection;
            display(selection, 0, selection.items.length === 1 ? selection.items[0] : undefined);
            void watch(selection);
        }
    });
    for (const signal of [host.gateway?.messageUpdate, host.gateway?.messageDelete, host.gateway?.messageDeleteBulk]) {
        if (signal == null) continue;
        try {
            host.on?.(signal, (change, accepted) => {
                if (accepted === false || !current || change?.channel_id !== current.place.channelId) return;
                if (change.id === current.messageId || (Array.isArray(change.ids) && change.ids.includes(current.messageId))) invalidate();
            });
        } catch { }
    }
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => {
        active = false;
        invalidate();
        removeAction?.();
    });

    return { title, description: "Consulte les émojis personnalisés et stickers visibles depuis le menu d’un message." };
}
