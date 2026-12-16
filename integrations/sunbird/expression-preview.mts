/* Expression preview from the Midnightcord ExpressionCloner workflow. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { readCachedExpressionMessage } from "./expression-preview-cache.mts";
import {
    type GuildEmojiAuthority, type GuildEmojiDiscord, type GuildEmojiFormat, type GuildEmojiScope,
    readGuildEmojiAuthority, validEmojiName,
} from "./expression-preview-clone.mts";
import { expressionFilename, guildEmojiFileLimit, type ExpressionMedia, validExpressionFile, validGuildEmojiImage } from "./expression-preview-media.mts";
import { type MessageLogStores, nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";
import { customEmojiMarkdown, visibleCustomEmojis } from "./visible-expression-markup.mts";

type Place = { currentUserId: string | null; channelId: string | null; guildId?: string | null; };
type Message = {
    id?: unknown; channel_id?: unknown; guild_id?: unknown; flags?: number; type?: unknown;
    content?: unknown; reactions?: unknown; sticker_items?: unknown; stickers?: unknown;
    deleted?: unknown; deleted_at?: unknown; redacted?: unknown; ephemeral?: unknown;
};
type Context = { messageId: string; channelId: string | null; currentUserId: string | null; message?: Message; };
type Expression = { id: string; name: string; kind: "emoji" | "sticker"; format: string; media: ExpressionMedia; url: string; markdown?: string; };
type Selection = { messageId: string; place: Place; items: readonly Expression[]; expiresAt: number; };
type CloneScope = GuildEmojiScope & { channelId: string; };
type MessageChange = { id?: unknown; ids?: unknown; channel_id?: unknown; };
type Button = { label: string; primary?: true; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "image"; url: string; width: number; height: number; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type FileResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";

interface Host {
    stores?: MessageLogStores;
    discord?: GuildEmojiDiscord;
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    settings: { define(schema: {
        expressionPreviewEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly expressionPreviewEnabled: boolean; }; };
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(ctx: Context): boolean; onPress(ctx: Context): void; }): (() => void) | void;
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        supportsPageImages?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): Page;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<FileResult>;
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
const emojiFileLimit = 256 * 1024;
const stickerFileLimit = 512 * 1024;
const cloneTitle = "Cloner un émoji";
const cloneUnavailable = "Impossible de vérifier le droit de créer des expressions dans ce serveur.";
const cloneUnconfirmed = "Discord n’a pas confirmé la création. Vérifie les émojis du serveur avant de réessayer.";
const cloneRefusals = {
    invalid: "Discord refuse le nom ou l’image de cet émoji.",
    permission: "Discord refuse la création d’expressions avec tes droits actuels.",
    "rate-limited": "Discord limite la création d’émojis. Réessaie plus tard.",
    unavailable: "Discord a refusé la création de cet émoji.",
    stale: "Le compte ou le salon actif a changé.",
    busy: "Une autre création d’émoji est en cours.",
};

function record(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function emoji(id: unknown, name: unknown, animated: unknown): Expression | undefined {
    if (!isSnowflake(id) || !validEmojiName(name)
        || (animated !== undefined && typeof animated !== "boolean")) return;
    return {
        id, name, kind: "emoji", format: animated ? "WebP animé" : "WebP",
        media: animated ? "animated-webp" : "webp",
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
        media: type === 4 ? "gif" : type === 2 ? "apng" : "png",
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

function assetUrl(item: Expression) {
    if (item.kind !== "emoji") return item.url;
    return `https://cdn.discordapp.com/emojis/${item.id}.webp?size=128${item.media === "animated-webp" ? "&animated=true" : ""}`;
}

export function registerExpressionPreview(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const openUrl = typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    const canTrackClose = ui.supportsRevocablePageOnClose === true;
    const cache = canTrackClose && typeof stores?.sql === "function" ? stores : undefined;
    const canPreviewImage = cache !== undefined && ui.supportsPageImages === true;
    const fetch = cache && typeof host.fetchBytes === "function" ? host.fetchBytes.bind(host) : undefined;
    const save = fetch && typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const clone = fetch && ui.supportsRevocablePageInput === true && typeof host.discord?.getForForeground === "function"
        && typeof host.discord.createGuildEmojiForForeground === "function" ? {
            fetch,
            read: host.discord.getForForeground.bind(host.discord),
            create: host.discord.createGuildEmojiForForeground.bind(host.discord)
        } : undefined;
    const sleep = host.sleep.bind(host);
    let account: string | null | undefined;
    let active = true;
    let current: Selection | undefined;
    let shown: Page | undefined;
    let view: object | undefined;
    let mediaPending = false;
    let clonePending = false;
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
            || message.deleted || message.deleted_at != null || message.redacted || message.ephemeral) return;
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

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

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

    async function matchesLatest(selection: Selection, picked: Expression, currentView: () => boolean) {
        const { currentUserId: accountId, channelId, guildId = null } = selection.place;
        if (!currentView() || !cache || !accountId || !channelId) return false;
        const raw = await readCachedExpressionMessage(cache, { accountId, channelId, guildId }, selection.messageId);
        if (!currentView()) return false;
        const message = record(raw);
        if (!message) return false;
        const decoded = getSelection({ messageId: selection.messageId, channelId, currentUserId: accountId, message });
        return decoded?.items.some(item => item.id === picked.id && item.media === picked.media && item.kind === picked.kind
            && item.name === picked.name && item.url === picked.url) === true;
    }

    async function useMedia(selection: Selection, ticket: object, page: number, picked: Expression, action: "preview" | "save") {
        const currentView = () => ticket === view && valid(selection);
        if (mediaPending || !currentView()) return;

        mediaPending = true;
        let bytes: Uint8Array | undefined;
        try {
            if (!await matchesLatest(selection, picked, currentView)) {
                if (currentView()) notice("Cette expression n’est plus disponible dans le message affiché.");
                return;
            }
            if (!currentView()) return;
            if (action === "preview") {
                display(selection, page, picked, true);
                return;
            }
            if (!fetch || !save) return;

            const maxBytes = picked.kind === "emoji" ? emojiFileLimit : stickerFileLimit;
            const response = await fetch(assetUrl(picked), { maxBytes });
            if (response.body instanceof Uint8Array) bytes = response.body;
            if (!currentView()) return;
            if (response.status !== 200 || !bytes || !validExpressionFile(bytes, picked.media, maxBytes)) {
                notice("Le fichier de cette expression est indisponible ou son format est inattendu.");
                return;
            }
            if (!await matchesLatest(selection, picked, currentView)) {
                if (currentView()) notice("Cette expression n’est plus disponible dans le message affiché.");
                return;
            }
            if (!currentView()) return;
            const result = await save({ filename: expressionFilename(picked.kind, picked.name, picked.id, picked.media), data: bytes });
            if (!currentView() || result === "cancelled") return;
            if (result === "saved") notice("Expression enregistrée.");
            else if (result === "exists") notice("Ce fichier existe déjà.");
            else notice("Impossible d’enregistrer l’expression avec le sélecteur Sunbird.");
        } catch {
            if (currentView()) notice("Action indisponible pour cette expression.");
        } finally {
            bytes?.fill(0);
            mediaPending = false;
        }
    }

    function present(selection: Selection, heading: string, build: (ticket: object) => Section[]) {
        if (!valid(selection)) return false;
        closePage();
        const ticket = view = {};
        try {
            const opened = open({ title: heading, sections: build(ticket),
                ...(canTrackClose && { onClose() { if (view === ticket) invalidate(); } }) });
            if (ticket === view && valid(selection)) {
                shown = opened;
                return true;
            }
            opened.revoke();
        } catch { }
        return false;
    }

    function viewButton(selection: Selection, ticket: object, label: string, press: () => void, primary?: true): Button {
        return { label, ...(primary && { primary }), onPress() {
            if (ticket !== view || !valid(selection)) return;
            try { press(); } catch { notice("Action indisponible pour cette expression."); }
        } };
    }

    async function beginClone(selection: Selection, ticket: object, page: number, picked: Expression) {
        const { currentUserId: accountId, guildId, channelId } = selection.place;
        const currentView = () => ticket === view && valid(selection);
        if (!clone || clonePending || picked.kind !== "emoji" || !accountId || !guildId || !channelId || !currentView()) return;
        const scope = { accountId, guildId, channelId };
        clonePending = true;
        try {
            if (!await matchesLatest(selection, picked, currentView)) {
                if (currentView()) notice("Cet émoji n’est plus disponible dans le message affiché.");
                return;
            }
            const authority = await readGuildEmojiAuthority(clone.read, scope, currentView);
            if (!currentView()) return;
            if (!authority) return notice(cloneUnavailable);
            showClone(selection, page, picked, scope, authority, picked.name);
        } catch {
            if (currentView()) notice(cloneUnavailable);
        } finally {
            clonePending = false;
        }
    }

    function showClone(selection: Selection, page: number, picked: Expression, scope: CloneScope, authority: GuildEmojiAuthority,
        name: string, confirmedName = false) {
        const opened = present(selection, confirmedName ? "Confirmer la création de l’émoji" : cloneTitle, ticket => {
            const button = (label: string, press: () => void, primary?: true) => viewButton(selection, ticket, label, press, primary);
            const destination: Section = {
                type: "text", title: "Serveur de destination", text: `${authority.guildName}\nIdentifiant ${scope.guildId}`
            };
            const back = button("Retour à l’émoji", () => display(selection, page, picked));
            if (confirmedName) return [
                destination,
                { type: "text", title: `:${name}:`, text: "Cet émoji sera ajouté aux expressions du serveur." },
                { type: "buttons", buttons: [
                    button("Ajouter l’émoji", () => { void createClone(selection, ticket, picked, scope, authority, name); }, true),
                    button("Modifier le nom", () => showClone(selection, page, picked, scope, authority, name)),
                    back
                ] }
            ];
            return [
                destination,
                { type: "input", label: "Nom de l’émoji", initial: name, maxLength: 32, onSubmit(text) {
                    if (ticket !== view || !valid(selection)) return;
                    if (!validEmojiName(text)) return notice("Utilise 2 à 32 lettres sans accent, chiffres ou tirets bas.");
                    showClone(selection, page, picked, scope, authority, text, true);
                } },
                { type: "buttons", buttons: [back] }
            ];
        });
        if (!opened && valid(selection)) {
            display(selection, page, picked);
            notice("La confirmation native de cet émoji est indisponible.");
        }
    }

    async function createClone(selection: Selection, ticket: object, picked: Expression, scope: CloneScope,
        authority: GuildEmojiAuthority, name: string) {
        const currentView = () => ticket === view && valid(selection);
        if (!clone || clonePending || picked.kind !== "emoji" || !validEmojiName(name) || !currentView()) return;
        clonePending = true;
        let bytes: Uint8Array | undefined;
        let dispatched = false;
        try {
            if (!await matchesLatest(selection, picked, currentView)) {
                if (currentView()) notice("Cet émoji n’est plus disponible dans le message affiché.");
                return;
            }
            if (!currentView()) return;
            const format: GuildEmojiFormat = picked.media === "animated-webp" ? "gif" : "png";
            const response = await clone.fetch(`https://cdn.discordapp.com/emojis/${picked.id}.${format}?size=128`, { maxBytes: guildEmojiFileLimit });
            if (response.body instanceof Uint8Array) bytes = response.body;
            if (!currentView()) return;
            if (response.status !== 200 || !bytes || !validGuildEmojiImage(bytes, format)) {
                return notice("L’image Discord de cet émoji est indisponible ou dépasse les limites de création.");
            }
            const latest = await readGuildEmojiAuthority(clone.read, scope, currentView);
            if (!currentView()) return;
            if (!latest || latest.guildName !== authority.guildName || latest.proof !== authority.proof) {
                invalidate();
                return notice("Le serveur ou tes droits ont changé. Rouvre le message pour vérifier la destination.");
            }
            if (!await matchesLatest(selection, picked, currentView)) {
                if (currentView()) notice("Cet émoji n’est plus disponible dans le message affiché.");
                return;
            }
            if (!currentView()) return;
            dispatched = true;
            const result = await clone.create(scope.accountId, scope.guildId, scope.channelId, name, { format, bytes });
            if (!currentView()) return;
            invalidate();
            if (result?.status === "created" && isSnowflake(result.emoji?.id) && result.emoji.id !== picked.id
                && result.emoji.name === name && result.emoji.animated === (format === "gif")) notice("Émoji ajouté au serveur.");
            else if (result?.status === "refused") {
                notice(Object.hasOwn(cloneRefusals, result.reason) ? cloneRefusals[result.reason] : cloneRefusals.unavailable);
            }
            else notice(cloneUnconfirmed);
        } catch {
            if (currentView()) {
                if (dispatched) invalidate();
                notice(dispatched ? cloneUnconfirmed : "Impossible de préparer cet émoji.");
            }
        } finally {
            bytes?.fill(0);
            clonePending = false;
        }
    }

    function display(selection: Selection, page: number, picked?: Expression, showImage = false) {
        const opened = present(selection, title, ticket => {
            const sections: Section[] = [];
            const button = (label: string, press: () => void) => viewButton(selection, ticket, label, press);
            const label = (item: Expression) => item.kind === "emoji" ? `:${item.name}:` : item.name;
            if (picked) {
                sections.push({ type: "text", title: label(picked), text: `${picked.kind === "emoji" ? "Émoji" : "Sticker"} · ${picked.format}\nIdentifiant ${picked.id}` });
                if (showImage) sections.push({ type: "image", url: assetUrl(picked), width: 144, height: 144 });
                const actions = [button("Copier le lien", () => copy(picked.url))];
                const markdown = picked.markdown;
                if (markdown) actions.push(button("Copier le code Markdown", () => copy(markdown)));
                if (canPreviewImage && !showImage) actions.push(button("Afficher l’aperçu ici", () => { void useMedia(selection, ticket, page, picked, "preview"); }));
                if (save) actions.push(button("Enregistrer le fichier", () => { void useMedia(selection, ticket, page, picked, "save"); }));
                if (clone && selection.place.guildId && picked.kind === "emoji") {
                    actions.push(button("Cloner dans ce serveur", () => { void beginClone(selection, ticket, page, picked); }));
                }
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
            return sections;
        });
        if (!opened && showImage && valid(selection)) {
            display(selection, page, picked);
            notice("L’aperçu natif de cette expression est indisponible.");
        }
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
