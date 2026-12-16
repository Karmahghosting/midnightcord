/*
 * Midnightcord port of the ShowMeYourName plugin's chat names.
 * Copyright (c) 2023 rini
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { logCacheDocument, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isAuthorNameSeparator, isAuthorNameTemplate, isSafeAuthorNameText, parseAuthorNameTemplate } from "./show-me-your-name-options.mjs";
import type { NameKind, NamePart } from "./show-me-your-name-options.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

type SettingKey = "showMeYourNameEnabled" | "showMeYourNameDiscriminators" | "showMeYourNameRemoveDuplicates";
type TextKey = "showMeYourNameIncludedNames" | "showMeYourNameNameSeparator";
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type TextSetting = { type: "text"; title: string; default: string; onChange(): void; };
type Settings = Readonly<Record<SettingKey, boolean> & Record<TextKey, string> & { showMeYourNameInChat?: boolean; }>;
type Names = Partial<Record<NameKind, string>> & { user: string; };
type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Page = { revoke(): void; };
type HeaderDecoration = { (): void; update?(userId?: string): void; };
type CachedAuthor = { id: unknown; username?: unknown; global_name?: unknown; discriminator?: unknown; bot?: unknown; };
type NameCache = { account: string; names: Map<string, Names | null>; queue: string[]; reading: boolean; };

interface MessageContext extends Place {
    messageId: string;
    message?: {
        id: string;
        channel_id?: string;
        guild_id?: string;
        flags?: number;
        webhook_id?: string | null;
        author?: { id: string; username?: string; global_name?: string | null; discriminator?: string; bot?: boolean; };
        member?: { nick?: string | null; };
    };
}

interface Host {
    platform?: string;
    stores?: MessageLogStores;
    sleep?(milliseconds: number): Promise<void>;
    settings: { define(schema: Record<SettingKey, Switch> & Record<TextKey, TextSetting> & { showMeYourNameInChat?: Switch; }): Settings; };
    ui: {
        addMessageHeaderDecoration?(options: { render(context: { userId: string; }): string | null; }): HeaderDecoration;
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): Promise<void>;
        }): (() => void) | void;
        currentPlace?(): Place;
        openRevocablePage?(options: { title: string; sections: { type: "text"; text: string; }[]; }): Page;
        showSheet?(sheet: { title: string; text: string; highlight: boolean; options: string[]; }): Promise<number>;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Noms de l’auteur";
const nameCacheLifetime = 60_000;
const maxCachedNames = 256;
const maxNameBatch = 32;

function name(value: unknown) {
    return isSafeAuthorNameText(value, 128) ? value.trim() || undefined : undefined;
}

function nameSeparator(value: unknown) {
    return isAuthorNameSeparator(value) ? value : " ";
}

function formatNames(parts: readonly NamePart[], values: Names, removeDuplicates: boolean, separator: string) {
    const entries = parts.flatMap(part => {
        const kind = part.names.find(item => values[item] !== undefined);
        return kind === undefined ? [] : [{ kind, value: values[kind]!, prefix: part.prefix, suffix: part.suffix }];
    });
    if (!entries.length) return { text: values.user, usesNickname: false };
    const unique = new Set(entries.map(entry => entry.value.toLowerCase()));
    const preferred = new Map<string, number>();
    for (const [index, entry] of entries.entries()) {
        const lower = entry.value.toLowerCase();
        if (!preferred.has(lower) || (entry.kind === "user" && unique.size > 1 && entries[preferred.get(lower)!].kind !== "user")) {
            preferred.set(lower, index);
        }
    }
    const chosen = removeDuplicates ? entries.filter((entry, index) => preferred.get(entry.value.toLowerCase()) === index) : entries;
    return { text: chosen.map(entry => entry.prefix + entry.value + entry.suffix).join(separator),
        usesNickname: chosen.some(entry => entry.kind === "nick") };
}

function authorNames(author: CachedAuthor, showDiscriminators: boolean): (Names & { username: string; }) | undefined {
    const username = name(author.username);
    if (!username) return;
    const { discriminator } = author;
    const tag = showDiscriminators && author.bot === true && typeof discriminator === "string"
        && discriminator.length === 4 && !/\D/.test(discriminator) && discriminator !== "0000" ? `#${discriminator}` : "";
    return { user: username + tag, username, display: name(author.global_name) };
}

function cachedAuthorsQuery(count: number) {
    const slots = Array.from({ length: count }, (_, index) => "?" + (index + 2)).join(", ");
    return `WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), authors AS (
    SELECT ${logCacheDocument} AS doc FROM users WHERE k IN (${slots})
        AND EXISTS (SELECT 1 FROM owner WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?1)
)
SELECT CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) AS id,
    CASE WHEN JSON_TYPE(doc, '$.username') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.username')) <= 128
        THEN JSON_EXTRACT(doc, '$.username') END AS username,
    CASE WHEN JSON_TYPE(doc, '$.global_name') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.global_name')) <= 128
        THEN JSON_EXTRACT(doc, '$.global_name') END AS global_name,
    CASE WHEN JSON_TYPE(doc, '$.discriminator') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.discriminator')) = 4
        THEN JSON_EXTRACT(doc, '$.discriminator') END AS discriminator,
    JSON_TYPE(doc, '$.bot') = 'true' AS bot
FROM authors WHERE doc IS NOT NULL LIMIT ${count}`;
}

export function registerShowMeYourName(host: Host, defaults: {
    enabled?: boolean;
    messages?: boolean;
    discriminators?: boolean;
    removeDuplicates?: boolean;
    includedNames?: string;
    nameSeparator?: string;
} = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.showSheet !== "function") return;
    const addHeader = host.platform === "windows" && typeof ui.addMessageHeaderDecoration === "function"
        && typeof ui.currentPlace === "function" && typeof host.stores?.sql === "function" && typeof host.sleep === "function"
        && typeof host.onUnload === "function" && typeof host.onAccountSwitch === "function"
        ? ui.addMessageHeaderDecoration.bind(ui) : undefined;
    const open = typeof ui.currentPlace === "function" && typeof ui.openRevocablePage === "function"
        && typeof host.onUnload === "function" && typeof host.onAccountSwitch === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    let active = true;
    let pending = false;
    let view = 0;
    let page: Page | undefined;
    let selectedAccount: string | null | undefined;
    let header: HeaderDecoration | undefined;
    let cache: NameCache | undefined;
    const includedNames = defaults.includedNames ?? "";
    const settings = host.settings.define({
        showMeYourNameEnabled: {
            type: "switch", title: addHeader ? "Activer les noms des auteurs" : "Ajouter les noms de l’auteur au menu des messages",
            default: defaults.enabled === true && defaults.messages !== false, onChange: refresh
        },
        ...(addHeader && {
            showMeYourNameInChat: {
                type: "switch" as const, title: "Afficher les noms dans les en-têtes de messages",
                default: false, onChange: refresh
            }
        }),
        showMeYourNameDiscriminators: {
            type: "switch", title: "Afficher le suffixe des bots", default: defaults.discriminators !== false, onChange: refresh
        },
        showMeYourNameRemoveDuplicates: {
            type: "switch", title: "Masquer les noms d’affichage identiques", default: defaults.removeDuplicates !== false, onChange: refresh
        },
        showMeYourNameIncludedNames: {
            type: "text", title: "Format des noms, par exemple {nick, display} (@{user})",
            default: isAuthorNameTemplate(includedNames) ? includedNames : "", onChange: refresh
        },
        showMeYourNameNameSeparator: {
            type: "text", title: "Séparateur entre les noms du format", default: nameSeparator(defaults.nameSeparator), onChange: refresh
        }
    });

    function close() {
        view++;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function headersEnabled() {
        return active && settings.showMeYourNameEnabled === true && settings.showMeYourNameInChat === true;
    }

    function foreground() {
        if (!headersEnabled()) return;
        try {
            const place = ui.currentPlace?.();
            if (isSnowflake(place?.currentUserId) && isSnowflake(place.channelId)
                && (selectedAccount === undefined || selectedAccount === place.currentUserId)) return place.currentUserId;
        } catch { }
    }

    function redraw(user?: string) {
        try {
            if (user === undefined) header?.update?.();
            else header?.update?.(user);
        } catch { }
    }

    function refreshHeader() {
        cache = undefined;
        if (headersEnabled()) {
            if (header) redraw();
            else {
                try { header = addHeader?.({ render: renderHeader }); } catch { }
            }
        } else {
            const previous = header;
            header = undefined;
            try { previous?.(); } catch { }
        }
    }

    function refresh() {
        close();
        refreshHeader();
    }

    function isCurrent(state: NameCache) {
        return cache === state && foreground() === state.account;
    }

    async function readNames(state: NameCache) {
        try {
            while (state.queue.length && isCurrent(state)) {
                const requested = state.queue.splice(0, maxNameBatch);
                let rows: CachedAuthor[] | undefined;
                try { rows = await host.stores?.sql<CachedAuthor>(cachedAuthorsQuery(requested.length),
                    state.account, ...requested.map(id => id.padStart(20, "0"))); } catch { }
                if (!isCurrent(state)) return;
                if (!Array.isArray(rows) || rows.length > requested.length) continue;
                for (const id of requested) {
                    const matches = rows.filter(row => row?.id === id);
                    if (matches.length !== 1) continue;
                    const row = matches[0];
                    const names = authorNames({ ...row, bot: row.bot === 1 }, settings.showMeYourNameDiscriminators === true);
                    if (!names) continue;
                    state.names.set(id, names);
                    redraw(id);
                }
            }
        } finally { state.reading = false; }
    }

    function startNameCache(account: string) {
        const previous = cache;
        const state: NameCache = { account, names: new Map(), queue: [], reading: false };
        cache = state;
        void Promise.resolve().then(async () => {
            if (!isCurrent(state)) return;
            if (previous) redraw();
            try { await host.sleep?.(nameCacheLifetime); } catch { return; }
            if (cache === state) refreshHeader();
        });
        return state;
    }

    function renderHeader({ userId }: { userId: string; }) {
        const account = foreground();
        if (!account || !isSnowflake(userId)) return null;
        const state = cache?.account === account ? cache : startNameCache(account);
        if (!state.names.has(userId) && state.names.size < maxCachedNames) {
            state.names.set(userId, null);
            state.queue.push(userId);
            if (!state.reading) {
                state.reading = true;
                void Promise.resolve().then(() => readNames(state)).catch(() => undefined);
            }
        }
        const names = state.names.get(userId);
        if (!names) return null;
        const removeDuplicates = settings.showMeYourNameRemoveDuplicates === true;
        const template = parseAuthorNameTemplate(settings.showMeYourNameIncludedNames);
        let text = `(@${names.user})`;
        if (template) {
            if (!template.some(part => part.names.some(kind => names[kind] !== undefined))) return null;
            text = formatNames(template, names, removeDuplicates, nameSeparator(settings.showMeYourNameNameSeparator)).text;
        } else if (removeDuplicates && names.user.toLowerCase() === names.display?.toLowerCase()) return null;
        return text && isSafeAuthorNameText(text, 192) ? text : null;
    }

    function nickname({ currentUserId, channelId, guildId, message }: MessageContext) {
        if (!open || !isSnowflake(currentUserId) || !isSnowflake(channelId) || message?.channel_id !== channelId
            || !isSnowflake(message.guild_id) || (guildId != null && guildId !== message.guild_id)) return;
        try {
            const current = ui.currentPlace?.();
            if (current?.currentUserId !== currentUserId || current.channelId !== channelId
                || (current.guildId != null && current.guildId !== message.guild_id)) return;
            return name(message.member?.nick);
        } catch { }
    }

    function names(context: MessageContext) {
        const { messageId, message } = context;
        if (!active || settings.showMeYourNameEnabled !== true || !isSnowflake(messageId)
            || message?.id !== messageId || message.webhook_id != null || !hasVisibleMessageFlags(message.flags)) return;
        const { author } = message;
        if (!author || !isSnowflake(author.id)) return;
        const authorLabels = authorNames(author, settings.showMeYourNameDiscriminators === true);
        if (!authorLabels) return;
        const { user, username, display } = authorLabels;
        const nick = nickname(context);
        const removeDuplicates = settings.showMeYourNameRemoveDuplicates === true;
        const template = parseAuthorNameTemplate(settings.showMeYourNameIncludedNames);
        if (template) return formatNames(template, { ...authorLabels, nick }, removeDuplicates,
            nameSeparator(settings.showMeYourNameNameSeparator));

        const showDisplay = display !== undefined && (!removeDuplicates || display.toLowerCase() !== username.toLowerCase());
        const showNick = nick !== undefined && (!removeDuplicates || (nick.toLowerCase() !== username.toLowerCase()
            && nick.toLowerCase() !== display?.toLowerCase()));
        return { text: `Nom d’utilisateur · @${user}` + (showDisplay ? `\nNom d’affichage · ${display}` : "")
            + (showNick ? `\nSurnom sur le serveur · ${nick}` : ""), usesNickname: showNick };
    }

    const removeAction = ui.addMessageAction({
        label: "Afficher les noms de l’auteur",
        visible: context => names(context) !== undefined,
        async onPress(context) {
            if (pending) return;
            close();
            const info = names(context);
            if (!info) return;
            if (info.usesNickname && open) {
                const ticket = view;
                const current = () => active && settings.showMeYourNameEnabled === true && view === ticket && nickname(context) !== undefined;
                if (!current()) return;
                try {
                    const shown = open({ title, sections: [{ type: "text", text: info.text }] });
                    if (current()) page = shown;
                    else shown.revoke();
                } catch { }
                return;
            }
            pending = true;
            try { await ui.showSheet?.({ title, text: info.text, highlight: false, options: ["Fermer"] }); }
            catch { }
            finally { pending = false; }
        }
    });
    host.onAccountSwitch?.(account => { selectedAccount = account; refresh(); });
    host.onUnload?.(() => { active = false; refresh(); removeAction?.(); });
    refreshHeader();

    return {
        title: "Noms des auteurs",
        description: addHeader ? "Affiche les noms publics dans les en-têtes et le surnom serveur dans le menu d’un message."
            : "Affiche les noms et le surnom serveur disponibles dans le menu d’un message.",
        refresh
    };
}
