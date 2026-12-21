/*
 * Midnightcord port of ShowMessageEmbeds by Suffocate.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & { messageId: string; message?: {
    id?: string; channel_id?: string; guild_id?: string | null; type?: number; flags?: number | null;
    content?: string; deleted?: boolean; deleted_at?: unknown; hidden?: boolean; redacted?: boolean;
    ephemeral?: boolean; webhook_id?: string | null; embed_links?: string[];
    embeds?: { url?: string; title?: string; description?: string; }[];
}; };
type Scope = { owner: string; channel: string; guild: string | null; id: string; };
type Card = { link: string; text: string; suppressedOnly: boolean; };
type Selection = { scope: Scope; cards: Card[]; };
type Change = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Page = { selection: Selection; handle?: { revoke(): void; }; };
type Accessory = { (): void; update?(id?: string): void; };

interface Host {
    settings: { define(schema: {
        showMessageEmbedsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly showMessageEmbedsEnabled: boolean; }; };
    discord?: { foregroundUser?(): string | null; };
    ui?: {
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(context: Context): boolean; onPress(context: Context): void; }): () => void;
        addMessageAccessory?(options: {
            placement: "content"; shouldHydrate(ctx: Context): boolean;
            render(ctx: Context): { text: string; } | null;
        }): Accessory;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): { revoke(): void; };
        toast?(text: string): void;
    };
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (event: Change) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const hiddenFlags = nonVisibleLogMessageFlags | (1 << 3) | (1 << 9) | (1 << 13) | (1 << 17);
const suppressed = 1 << 2;
const title = "Aperçus locaux des liens";
const address = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,30})(\/[^?#<>|\s\\]*)?$/i;

function safe(value: unknown, max: number) {
    if (typeof value !== "string" || value.length > max || /[\p{C}\u2028\u2029]|\|\||https?:|@everyone|@here/iu.test(value)
        || inspectSecretText(value).length) return;
    return value.trim().replace(/\s+/gu, " ") || undefined;
}

// Only derive facts literally present in public URL formats. Do not fetch
// documents, guess a page title or consult another message's private embeds.
function localCard(domain: string, path: string): string | undefined {
    if (domain === "github.com") {
        const match = /^\/([a-z0-9-]{1,39})\/([a-z0-9_.-]{1,100})(?:\/(issues|pull)\/([1-9]\d{0,9}))?\/?$/i.exec(path);
        if (!match || /^\.+$/.test(match[2])) return;
        const kind = match[3]?.toLowerCase();
        const suffix = kind === "issues" ? " · Ticket #" + match[4]
            : kind === "pull" ? " · Pull request #" + match[4] : "";
        return safe("GitHub · " + match[1] + "/" + match[2] + suffix, 180);
    }
    const language = /^([a-z]{2,3})\.wikipedia\.org$/.exec(domain)?.[1];
    if (language && path.startsWith("/wiki/")) {
        try {
            const name = safe(decodeURIComponent(path.slice(6)).replace(/_/g, " "), 120);
            if (name && !/[#?<>/\\:]/.test(name)) return "Wikipédia (" + language.toUpperCase() + ") · " + name;
        } catch { }
    }
}

function links(message: NonNullable<Context["message"]>) {
    const { content, flags } = message;
    if (message.deleted || message.hidden || message.redacted || message.ephemeral || message.deleted_at != null
        || message.webhook_id != null || (message.type !== undefined && message.type !== 0 && message.type !== 19)
        || (flags != null && (!Number.isInteger(flags) || flags < 0 || flags > 0xffffffff || (flags & hiddenFlags)))
        || typeof content !== "string" || content.length > 4000 || /[\p{Cf}\p{Surrogate}]|`|\|\|/u.test(content)) return [];
    const result = new Set<string>();
    for (const token of content.split(/\s+/u)) {
        const link = token.startsWith("<") && token.endsWith(">") ? token.slice(1, -1) : token;
        if (link.length <= 512 && address.test(link) && !/[\p{C}]/u.test(link) && !inspectSecretText(link).length) result.add(link);
        if (result.size >= 8) break;
    }
    return [...result];
}

function cardsFor(message: NonNullable<Context["message"]>) {
    const cards: Card[] = [];
    if (message.embeds != null && (!Array.isArray(message.embeds) || message.embeds.length > 10)) return cards;
    for (const link of links(message)) {
        const parts = address.exec(link);
        if (!parts) continue;
        const domain = parts[1].toLowerCase();
        const embed = message.embeds?.find(item => item?.url === link);
        if (embed && !((message.flags ?? 0) & suppressed)) continue;
        const name = safe(embed?.title, 120);
        const description = safe(embed?.description, 220);
        const text = name ? domain + " · " + name + (description ? "\n" + description : "") : localCard(domain, parts[2] ?? "");
        if (text) cards.push({ link, text, suppressedOnly: !!name });
    }
    return cards;
}

export function registerShowMessageEmbeds(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, discord, gateway } = host;
    if (typeof ui?.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof ui.addMessageAccessory !== "function" || ui.supportsRevocablePageOnClose !== true
        || typeof ui.openRevocablePage !== "function" || typeof discord?.foregroundUser !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.on !== "function" || gateway?.messageUpdate == null
        || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;
    const place = ui.currentPlace.bind(ui);
    const foreground = discord.foregroundUser.bind(discord);
    const open = ui.openRevocablePage.bind(ui);
    const previews = new Map<string, Selection>();
    let expected: string | null | undefined;
    let active = true;
    let offered: Selection | undefined;
    let page: Page | undefined;
    let accessory: Accessory | undefined;
    const settings = host.settings.define({
        showMessageEmbedsEnabled: {
            type: "switch", title: "Activer les aperçus locaux des liens", default: defaults.enabled === true, onChange: reset
        }
    });

    function close() {
        const previous = page;
        page = undefined;
        try { previous?.handle?.revoke(); } catch { }
    }
    function reset() { close(); offered = undefined; previews.clear(); accessory?.update?.(); }
    function current(scope: Scope) {
        if (!active || settings.showMessageEmbedsEnabled !== true || (expected !== undefined && expected !== scope.owner)) return false;
        try {
            const at = place();
            return at.currentUserId === scope.owner && foreground() === scope.owner
                && at.channelId === scope.channel && (at.guildId ?? null) === scope.guild;
        } catch { return false; }
    }

    function scopeOf(ctx: Context) {
        const { currentUserId: owner, channelId: channel, guildId: guild = null, messageId: id } = ctx;
        if (!isSnowflake(owner) || !isSnowflake(channel) || !isSnowflake(id) || (guild !== null && !isSnowflake(guild))) return;
        const scope = { owner, channel, guild, id };
        if (current(scope)) return scope;
    }
    function validRow(scope: Scope, ctx: Context) {
        const row = ctx.message;
        if (row?.id === scope.id && row.channel_id === scope.channel && (row.guild_id == null || row.guild_id === scope.guild)) return row;
    }
    function select(ctx: Context): Selection | undefined {
        const scope = scopeOf(ctx);
        const message = scope && validRow(scope, ctx);
        if (!scope || !message) return;
        const cards = cardsFor(message);
        if (cards.length) return { scope, cards };
    }

    function changed(event: Change) {
        const matches = (scope?: Scope) => scope && event?.channel_id === scope.channel
            && (event.guild_id == null || event.guild_id === scope.guild)
            && (event.id === scope.id || (Array.isArray(event.ids) && (event.ids.length > 100 || event.ids.includes(scope.id))));
        if (matches(offered?.scope)) offered = undefined;
        if (matches(page?.selection.scope)) close();
        for (const [id, entry] of previews) {
            if (matches(entry.scope)) {
                previews.delete(id);
                accessory?.update?.(id);
            }
        }
    }

    function show(selection: Selection) {
        close();
        const view: Page = page = { selection };
        const { id } = selection.scope;
        const sections: Section[] = [];
        for (const card of selection.cards) {
            const selected = previews.get(id)?.cards.some(value => value.link === card.link);
            sections.push({ type: "text", text: card.text });
            sections.push({ type: "buttons", buttons: [{
                label: selected ? "Retirer l’aperçu" : "Afficher sous le message",
                onPress() {
                    if (page !== view || !view.handle) return;
                    close();
                    if (!current(selection.scope)) return;
                    const cards = (previews.get(id)?.cards ?? []).filter(value => value.link !== card.link);
                    if (!selected) cards.push(card);
                    if (!cards.length) previews.delete(id);
                    else if (!previews.has(id) && previews.size >= 64) return ui?.toast?.("Limite de 64 messages atteinte. Retire un aperçu.");
                    else previews.set(id, { scope: selection.scope, cards });
                    accessory?.update?.(id);
                }
            }] });
        }
        try {
            const handle = open({ title, sections, onClose() { if (page === view) page = undefined; } });
            if (page === view && current(selection.scope)) view.handle = handle;
            else handle.revoke();
        } catch { if (page === view) close(); }
    }

    accessory = ui.addMessageAccessory({
        placement: "content",
        shouldHydrate(ctx) {
            const entry = previews.get(ctx.messageId);
            return !!entry && current(entry.scope) && !!scopeOf(ctx);
        },
        render(ctx) {
            const entry = previews.get(ctx.messageId);
            if (!entry || !current(entry.scope) || !scopeOf(ctx)) return null;
            const row = validRow(entry.scope, ctx);
            if (!row || (row.embed_links != null && !Array.isArray(row.embed_links))
                || (row.embeds != null && !Array.isArray(row.embeds))) return null;
            const hidden = !!((row.flags ?? 0) & suppressed);
            const shown = links(row).map(link => {
                const card = entry.cards.find(card => card.link === link);
                if (!card || (!hidden && (card.suppressedOnly || row.embed_links?.includes(link)
                    || row.embeds?.some(item => item?.url === link)))) return;
                return card.text;
            }).filter(Boolean);
            return shown.length ? { text: shown.join("\n") } : null;
        }
    });
    if (typeof accessory.update !== "function") { accessory(); return; }
    const remove = ui.addMessageAction({
        label: title,
        visible(ctx) { offered = select(ctx); return offered !== undefined; },
        onPress(ctx) {
            const before = offered;
            offered = undefined;
            const after = select(ctx);
            if (!before || !after || !current(before.scope) || before.scope.id !== after.scope.id
                || before.cards.length !== after.cards.length || before.cards.some((card, i) =>
                    card.link !== after.cards[i].link || card.text !== after.cards[i].text)) return;
            show(after);
        }
    });
    host.on(gateway.messageUpdate, changed);
    host.on(gateway.messageDelete, changed);
    host.on(gateway.messageDeleteBulk, changed);
    host.onAccountSwitch(id => { expected = id; reset(); });
    host.onUnload(() => { active = false; offered = undefined; previews.clear(); close(); accessory?.(); remove(); });
    return { title: "ShowMessageEmbeds", description: "Ajoute ou retire localement les aperçus disponibles, sans transmettre les liens." };
}
