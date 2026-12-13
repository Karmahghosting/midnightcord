/*
 * Midnightcord port of ReplaceGoogleSearch by Moxxie and Ethan.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags, sameLogScope, type MessageLogPlace as Scope } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";
import { visibleExpressionSegments } from "./visible-expression-markup.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & { messageId: string; message?: {
    id: string; channel_id: string; guild_id?: string | null; content?: string; flags?: number; type?: number;
    deleted?: boolean; redacted?: boolean; deleted_at?: string | null;
}; };
type Button = { label: string; onPress(): void; };
type Section =
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "text"; text: string; }
    | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type Setting<T> = T & { title: string; onChange(): void; };
type SearchEngine = { label: string; prefix: string; };
type DefaultSettings = { enabled?: boolean; replacementEngine?: string; customEngineName?: string; customEngineURL?: string; };

interface Host {
    settings: {
        define(schema: {
            replaceGoogleSearchEnabled: Setting<{ type: "switch"; default: boolean; }>;
            replaceGoogleSearchEngine: Setting<{ type: "select"; default: string; options: { value: string; label: string; }[]; }>;
            replaceGoogleSearchCustomEngineName: Setting<{ type: "text"; default: string; maxLength: number; }>;
            replaceGoogleSearchCustomEngineUrl: Setting<{ type: "text"; default: string; maxLength: number; }>;
        }): {
            readonly replaceGoogleSearchEnabled: boolean;
            readonly replaceGoogleSearchEngine: string;
            readonly replaceGoogleSearchCustomEngineName: string;
            readonly replaceGoogleSearchCustomEngineUrl: string;
        };
    };
    ui: {
        addMessageAction?(options: { label: string; visible(context: Context): boolean; onPress(context: Context): void; }): () => void;
        currentPlace?(): Place;
        openUrl?(url: string): void;
        toast?(text: string): void;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const label = "Rechercher le texte sur le Web";
const maxMessage = 8_000;
const maxQuery = 256;
const maxName = 36;
const maxPrefix = 512;
const searchEngines = new Map([
    ["Google", "https://www.google.com/search?q="],
    ["DuckDuckGo", "https://duckduckgo.com/?q="],
    ["Brave", "https://search.brave.com/search?q="],
    ["Bing", "https://www.bing.com/search?q="],
    ["Yahoo", "https://search.yahoo.com/search?p="],
    ["Yandex", "https://yandex.com/search/?text="],
    ["GitHub", "https://github.com/search?q="],
    ["Reddit", "https://www.reddit.com/search?q="],
    ["Wikipedia", "https://wikipedia.org/w/index.php?search="],
    ["Startpage", "https://www.startpage.com/sp/search?query="]
]);
const unsafeCharacters = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF]/u;
const cloudCredential = /\b(?:mcc1-|(?:mc1|mca1|mcl[12]|mco1|mcq1|mct1|mct-link)\.)[A-Za-z0-9_-]{20,}/iu;
const domainLabel = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const customPrefixPattern = new RegExp(
    `^https://((?:${domainLabel}\\.)+[a-z]{2,63})(?::([0-9]{1,5}))?(?:/[A-Za-z0-9._~/-]*)?\\?(?:[A-Za-z0-9_-]+=[A-Za-z0-9._~%-]*&)*[A-Za-z0-9_-]+=$`, "i"
);

function customName(value: unknown) {
    if (typeof value !== "string" || value.length > maxName || unsafeCharacters.test(value)) return;
    return value.trim() || undefined;
}

function customPrefix(value: unknown) {
    if (typeof value !== "string" || value.length > maxPrefix || /%(?![\da-f]{2})/i.test(value)
        || inspectSecretText(value).length !== 0) return;
    const match = customPrefixPattern.exec(value);
    if (!match || match[0] !== value || match[1].length > 253 || (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65_535))) return;
    return value;
}

function containsSensitiveText(value: string) {
    const examined = value.normalize("NFKC").replace(/\p{Cf}/gu, "");
    return cloudCredential.test(examined) || inspectSecretText(examined).length !== 0;
}

function queryText(value: unknown) {
    if (typeof value !== "string" || value.length > maxQuery || unsafeCharacters.test(value) || !value.trim()
        || containsSensitiveText(value)) return;
    return value.trim();
}

function suggestedQuery(content: string) {
    if (!content || containsSensitiveText(content)) return "";
    const prose = [...visibleExpressionSegments(content)].join(" ").replace(/<(?:@!?|@&|#|a?:[a-z0-9_]+:|t:)\d{1,20}(?::[A-Za-z])?>/gi, " ")
        .replace(/\s+/gu, " ").trim();
    const shortened = prose.length > maxQuery ? prose.slice(0, maxQuery + 1).replace(/\s+\S*$/u, "") : prose;
    return queryText(shortened) ?? "";
}

export function registerReplaceGoogleSearch(host: Host, defaults: DefaultSettings = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.openUrl !== "function" || typeof ui.currentPlace !== "function"
        || ui.supportsRevocablePageOnClose !== true || ui.supportsRevocablePageInput !== true
        || typeof ui.openRevocablePage !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const openPage = ui.openRevocablePage.bind(ui);
    const openUrl = ui.openUrl.bind(ui);
    const currentPlace = ui.currentPlace.bind(ui);
    let active = true;
    let expectedAccount: string | null | undefined;
    let view: { page?: Page; } | undefined;
    let shown: { scope: Scope; messageId: string; } | undefined;

    function dismiss() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function invalidate() {
        shown = undefined;
        dismiss();
    }

    const settings = host.settings.define({
        replaceGoogleSearchEnabled: { type: "switch", title: label, default: defaults.enabled === true, onChange: invalidate },
        replaceGoogleSearchEngine: {
            type: "select", title: "Moteur de recherche du menu des messages",
            default: defaults.replacementEngine && (searchEngines.has(defaults.replacementEngine) || defaults.replacementEngine === "custom")
                ? defaults.replacementEngine : "off",
            options: [{ value: "off", label: "Choisir à chaque recherche" },
                ...[...searchEngines.keys()].map(engine => ({ value: engine, label: engine })), { value: "custom", label: "Moteur personnalisé" }],
            onChange: invalidate
        },
        replaceGoogleSearchCustomEngineName: {
            type: "text", title: "Nom du moteur du menu des messages", default: customName(defaults.customEngineName) ?? "",
            maxLength: maxName, onChange: invalidate
        },
        replaceGoogleSearchCustomEngineUrl: {
            type: "text", title: "Adresse HTTPS du moteur, terminée par le paramètre de recherche suivi de =",
            default: customPrefix(defaults.customEngineURL) ?? "", maxLength: maxPrefix, onChange: invalidate
        }
    });

    function notify(text: string) { try { ui.toast?.(text); } catch { } }
    function foreground(): Scope | undefined {
        if (!active || settings.replaceGoogleSearchEnabled !== true) return;
        try {
            const { currentUserId, channelId, guildId } = currentPlace();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && (guildId == null || isSnowflake(guildId))
                && (expectedAccount === undefined || currentUserId === expectedAccount)) {
                return { accountId: currentUserId, channelId, guildId: guildId ?? null };
            }
        } catch { }
    }

    function source(context: Context) {
        const message = context.message;
        if (!message || !isSnowflake(context.messageId) || message.id !== context.messageId || !isSnowflake(message.channel_id)
            || message.channel_id !== context.channelId
            || !hasVisibleMessageFlags(message.flags) || ((message.flags ?? 0) & nonVisibleLogMessageFlags)
            || (message.type !== undefined && message.type !== 0 && message.type !== 19)
            || message.deleted || message.redacted || message.deleted_at != null || typeof message.content !== "string"
            || message.content.length > maxMessage || !message.content.trim()) return;
        const scope = foreground();
        if (!scope || scope.channelId !== message.channel_id || scope.accountId !== context.currentUserId
            || (context.guildId != null && (!isSnowflake(context.guildId) || (scope.guildId != null && scope.guildId !== context.guildId)))
            || (message.guild_id != null && (!isSnowflake(message.guild_id)
                || (scope.guildId != null && scope.guildId !== message.guild_id)
                || (context.guildId != null && context.guildId !== message.guild_id)))) return;
        // Only a native message that carries a server identity supplies text to the initial query.
        return { scope, messageId: context.messageId, content: message.guild_id != null ? message.content : "" };
    }

    function currentScope(scope: Scope) {
        return sameLogScope(scope, foreground());
    }

    function show(scope: Scope, title: string, sections: (current: () => boolean) => Section[]) {
        dismiss();
        if (!currentScope(scope)) return;
        const entry: NonNullable<typeof view> = {};
        view = entry;
        function current() {
            if (view !== entry) return false;
            if (currentScope(scope)) return true;
            dismiss();
            return false;
        }
        try {
            const page = openPage({ title, sections: sections(current), onClose() { if (view === entry) view = undefined; } });
            if (current()) entry.page = page;
            else page.revoke();
        } catch {
            if (current()) { dismiss(); notify("Impossible d’afficher la recherche."); }
        }
    }

    function edit(scope: Scope, initial: string) {
        show(scope, label, current => [{
            type: "input", label: "Texte à rechercher", initial, maxLength: maxQuery,
            onSubmit(raw) {
                if (!current()) return;
                const query = queryText(raw);
                if (!query) return notify("Vérifie le texte de la recherche et retire les informations sensibles.");
                pickEngine(scope, query);
            }
        }]);
    }

    function pickEngine(scope: Scope, query: string) {
        const configured = settings.replaceGoogleSearchEngine;
        const name = customName(settings.replaceGoogleSearchCustomEngineName);
        const prefix = customPrefix(settings.replaceGoogleSearchCustomEngineUrl);
        const custom = name && prefix ? { label: name + " (personnalisé)", prefix } : undefined;
        const selected = searchEngines.get(configured);
        if (selected) return confirm(scope, query, { label: configured, prefix: selected });
        if (configured === "custom" && custom) return confirm(scope, query, custom);
        show(scope, "Choisir un moteur de recherche", current => {
            const buttons = [
                ...[...searchEngines].map(([label, prefix]) => ({
                    label, onPress() { if (current()) confirm(scope, query, { label, prefix }); }
                })),
                ...(custom ? [{ label: custom.label, onPress() { if (current()) confirm(scope, query, custom); } }] : [])
            ];
            const sections: Section[] = [];
            for (let index = 0; index < buttons.length; index += 2) {
                sections.push({ type: "buttons", buttons: buttons.slice(index, index + 2) });
            }
            return sections;
        });
    }

    function confirm(scope: Scope, query: string, engine: SearchEngine) {
        const destination = /^https:\/\/([^/?]+)/u.exec(engine.prefix)?.[1];
        if (!destination) return;
        show(scope, "Confirmer la recherche", current => [
            { type: "text", text: `Le navigateur enverra ce texte à ${engine.label} (${destination}).\n\n${query}` },
            { type: "buttons", buttons: [
                { label: "Ouvrir la recherche", onPress() {
                    if (!current()) return;
                    dismiss();
                    if (!currentScope(scope)) return;
                    try { openUrl(engine.prefix + encodeURIComponent(query)); }
                    catch { notify("Impossible d’ouvrir le moteur de recherche."); }
                } },
                { label: "Modifier le texte", onPress() { if (current()) edit(scope, query); } }
            ] }
        ]);
    }

    const remove = ui.addMessageAction({
        label,
        visible(context) {
            const selected = source(context);
            shown = selected && { scope: selected.scope, messageId: selected.messageId };
            return shown !== undefined;
        },
        onPress(context) {
            const previous = shown;
            shown = undefined;
            const selected = source(context);
            if (selected && previous?.messageId === selected.messageId && sameLogScope(previous.scope, selected.scope)) {
                edit(selected.scope, suggestedQuery(selected.content));
            }
        }
    });
    host.onAccountSwitch(id => { expectedAccount = isSnowflake(id) ? id : null; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); remove(); });
    return { title: "ReplaceGoogleSearch", description: "Recherche un extrait de message avec le moteur de ton choix." };
}
