/* SPDX-License-Identifier: GPL-3.0-or-later */

import type { MidnightcordLanguage } from "./auto-translate-midnightcord.mts";
import type { MessageLogPlace } from "./message-log-cache-scope.mts";
import type { ConfirmedMention } from "./message-logger-cache.mts";
import { maximumMessageLoggerDiffText, messageLoggerTextDiff } from "./message-logger-diff.mts";
import { messageLoggerLabel } from "./message-logger-locale.mts";
import { messageLogMediaKinds, messageLogMediaMask, type MessageLogAttachment } from "./message-logger-media.mts";
import { isMessageLoggerPageSize, messageLoggerPageSizes } from "./message-logger-options.mjs";
import { isSnowflake } from "./portable-settings.mjs";

export type MessageLogEntry = {
    kind: "edit" | "delete";
    messageId: string;
    authorId?: string;
    timestamp: number;
    ghostPing?: ConfirmedMention;
    media?: number;
    attachments?: readonly MessageLogAttachment[];
    imported?: true;
    before: string;
    after?: string;
};

type Button = { label: string; danger?: boolean; onPress(): void; };
export type MessageLoggerDestination = "openOriginalMessage" | "openOriginalChannel";

export function messageLoggerDestination(entry: MessageLogEntry, entries: readonly MessageLogEntry[]): MessageLoggerDestination {
    return entry.kind === "delete" || entries.some(row => row.kind === "delete" && !row.imported && row.messageId === entry.messageId)
        ? "openOriginalChannel" : "openOriginalMessage";
}

type MessageLogTextSection = { type: "text"; title?: string; text: string; };
export type MessageLogSection = MessageLogTextSection | { type: "buttons"; buttons: Button[]; };
export const messageLoggerHistoryOptions = [
    { name: "Tout", value: "all" },
    { name: "Modifications", value: "edit" },
    { name: "Suppressions", value: "delete" },
    { name: "Mentions supprimées", value: "ghost" }
] as const;

type MessageLoggerHistoryKind = (typeof messageLoggerHistoryOptions)[number]["value"];
export type MessageLoggerHistoryFilter = { kind: MessageLoggerHistoryKind; query?: string; };

export function isMessageLoggerHistoryKind(value: unknown): value is MessageLoggerHistoryKind {
    return messageLoggerHistoryOptions.some(option => option.value === value);
}
type DisplayEntry = Omit<MessageLogEntry, "messageId"> & { messageId?: string; channelLabel?: string; };
type MessageLoggerDiffOptions = {
    showEditDiffs?: boolean; separatedDiffs?: boolean; disabledDiffs?: ReadonlySet<string>; language?: MidnightcordLanguage;
};
export type MessageLogAuthorName = { username?: string; displayName?: string; complete: boolean; };
type SearchScope = Pick<MessageLogPlace, "channelId" | "guildId"> & {
    channelName?: string; guildName?: string; authorNames?: ReadonlyMap<string, MessageLogAuthorName>;
};
type SearchOptions = { namedLocations?: boolean; namedAuthors?: boolean; };
type SearchPredicate = (entry: MessageLogEntry, scope?: SearchScope) => boolean | undefined;
export type MessageLoggerPageOptions = MessageLoggerDiffOptions & {
    pageSize?: number; eraseFrom?: "live"; scope?: SearchScope; search?: SearchOptions;
    originLabel?: string; originAuthors?: ReadonlyMap<string, MessageLogAuthorName>;
    exportSelection?(entries: readonly MessageLogEntry[]): void;
    messageActions?(index: number): Button[];
};
type HistoryPage = { title: string; sections: MessageLogSection[]; };

export const messageLoggerMaxQueryLength = 120;
export const messageLoggerRedactedText = "[texte sensible masqué]";
export const messageLoggerLiveExportTitle = "Exporter le filtre en texte";

const maximumPreview = maximumMessageLoggerDiffText;
const maximumInlineVersions = 4;
const maximumInlineLength = 1_800;
const maximumMarkers = 64;
const existingMarkers = /\[[+-]|[+-]\]/u;
const attachmentLabels = { file: "attachmentFile", image: "attachmentImage", video: "attachmentVideo", audio: "attachmentAudio" } as const;
const webLink = /(?:^|[\s([<])(?:https?:\/\/|www\.)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?(?=$|[/?#\s)>\]]|[.,!;:](?:$|\s))/i;

function preview(text: string, limit = maximumPreview, language: MidnightcordLanguage = "fr") {
    if (!text.length) return messageLoggerLabel(language, "noText");
    if (text.length <= limit) return text;
    let end = limit - 1;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    return text.slice(0, end) + "…";
}

function dateLabel(timestamp: number, language: MidnightcordLanguage = "fr") {
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) return messageLoggerLabel(language, "unavailableDate");
    if (language !== "fr") return date.toISOString().replace("T", " ").slice(0, -5) + " UTC";
    const two = (value: number) => String(value).padStart(2, "0");
    return `${two(date.getUTCDate())}/${two(date.getUTCMonth() + 1)}/${date.getUTCFullYear()} à `
        + `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} UTC`;
}

function diffSections(entry: DisplayEntry, options: MessageLoggerDiffOptions): MessageLogTextSection[] | undefined {
    if (options.showEditDiffs !== true || entry.kind !== "edit" || entry.after === undefined || entry.before === entry.after
        || (entry.messageId !== undefined && options.disabledDiffs?.has(entry.messageId))
        || entry.before === messageLoggerRedactedText || entry.after === messageLoggerRedactedText
        || existingMarkers.test(entry.before) || existingMarkers.test(entry.after)) return;
    const parts = messageLoggerTextDiff(entry.before, entry.after);
    if (!parts || parts.length > maximumMarkers) return;
    const language = options.language ?? "fr";
    const marked = (part: typeof parts[number]) => {
        if (part.kind === "removed") return `[-${part.text}-]`;
        if (part.kind === "added") return `[+${part.text}+]`;
        return part.text;
    };
    if (options.separatedDiffs === true) {
        const original = parts.filter(part => part.kind !== "added").map(marked).join("");
        const updated = parts.filter(part => part.kind !== "removed").map(marked).join("");
        if (original.length > maximumPreview || updated.length > maximumPreview) return;
        return [
            { type: "text", title: messageLoggerLabel(language, "removedDiff"), text: preview(original, maximumPreview, language) },
            { type: "text", title: messageLoggerLabel(language, "addedDiff"), text: preview(updated, maximumPreview, language) }
        ];
    }
    const text = parts.map(marked).join("");
    if (text.length <= maximumPreview) return [{ type: "text", title: messageLoggerLabel(language, "inlineDiff"), text }];
}

function messageSections(entry: DisplayEntry, options: MessageLoggerDiffOptions, originLabel?: string): MessageLogTextSection[] {
    const language = options.language ?? "fr";
    const edit = entry.kind === "edit";
    const label = edit ? "edited" : entry.ghostPing === "direct" ? "directMentionDeleted"
        : entry.ghostPing === "general" ? "generalMentionDeleted" : "deleted";
    const sections: MessageLogTextSection[] = [{
        type: "text", title: messageLoggerLabel(language, label),
        text: [entry.channelLabel ?? originLabel, dateLabel(entry.timestamp, language), entry.imported && messageLoggerLabel(language, "imported")].filter(Boolean).join(" · ")
    }];
    const differences = diffSections(entry, options);
    if (differences) sections.push(...differences);
    else {
        sections.push({ type: "text", title: messageLoggerLabel(language, edit ? "before" : "lastText"),
            text: preview(entry.before, maximumPreview, language) });
        if (edit) sections.push({ type: "text", title: messageLoggerLabel(language, "after"),
            text: entry.after === undefined ? messageLoggerLabel(language, "unavailableEdit") : preview(entry.after, maximumPreview, language) });
    }
    if (entry.attachments?.length) sections.push({
        type: "text", title: messageLoggerLabel(language, "attachments"),
        text: entry.attachments.map(({ kind, name, size }) => [
            name, messageLoggerLabel(language, attachmentLabels[kind]), size === undefined ? undefined : size + " B"
        ].filter(Boolean).join(" · ")).join("\n")
    });
    return sections;
}

export function messageLoggerLiveExportText(entries: readonly MessageLogEntry[], options: MessageLoggerDiffOptions) {
    return entries.map(entry => messageSections(entry, options).map(section =>
        section.title + "\r\n  " + section.text.replace(/\r\n?|\n/gu, "\r\n  ")
    ).join("\r\n")).join("\r\n\r\n") + "\r\n";
}

export function messageLoggerInlineHistory(entries: readonly MessageLogEntry[], options: MessageLoggerDiffOptions) {
    const visible = entries.slice(0, maximumInlineVersions).reverse().map(entry => {
        const diff = diffSections(entry, options);
        const text = diff?.map(section => section.title + "\n" + section.text).join("\n") ?? preview(entry.before, 360);
        return "Version précédente · " + dateLabel(entry.timestamp) + "\n" + preview(text, 360);
    });
    const remaining = entries.length - visible.length;
    if (remaining === 1) visible.unshift("Une autre version dans l’historique de ce message.");
    else if (remaining > 1) visible.unshift(remaining + " autres versions dans l’historique de ce message.");
    return visible.length ? preview(visible.join("\n\n"), maximumInlineLength) : undefined;
}

export function messageLoggerHistoryPage(
    entries: readonly DisplayEntry[],
    page: number,
    navigate: (nextPage: number) => void,
    options: MessageLoggerPageOptions = {},
    eraseMessage?: (messageId: string) => void,
    eraseDisplayed?: (messageIds: readonly string[]) => void
): HistoryPage {
    const language = options.language ?? "fr";
    const title = messageLoggerLabel(language, "history");
    if (!entries.length) return { title, sections: [{ type: "text", text: messageLoggerLabel(language, "empty") }] };
    const pageSize = isMessageLoggerPageSize(options.pageSize) ? options.pageSize : messageLoggerPageSizes[0];
    const lastPage = Math.ceil(entries.length / pageSize) - 1;
    const current = Math.min(lastPage, Math.max(0, Number.isFinite(page) ? Math.trunc(page) : 0));
    const start = current * pageSize;
    const sections: MessageLogSection[] = [];
    const displayedMessages = new Set<string>();

    if (lastPage > 0) sections.push({ type: "text", text: messageLoggerLabel(language, "page")
        .replace("{page}", String(current + 1)).replace("{total}", String(lastPage + 1)) });
    for (const [index, entry] of entries.slice(start, start + pageSize).entries()) {
        const authorId = options.originAuthors && messageLoggerSearchableAuthor(entry);
        const author = authorId ? options.originAuthors?.get(authorId) : undefined;
        const origin = [options.originLabel, author?.displayName ?? author?.username].filter(Boolean).join(" · ");
        sections.push(...messageSections(entry, options, origin || undefined));
        const messageActions = options.messageActions?.(start + index);
        if (messageActions?.length) sections.push({ type: "buttons", buttons: messageActions });
        const { messageId } = entry;
        if (eraseMessage && isSnowflake(messageId) && !displayedMessages.has(messageId)) {
            displayedMessages.add(messageId);
            sections.push({ type: "buttons", buttons: [{
                label: options.eraseFrom === "live" ? "Effacer cet historique du journal actif" : "Effacer ce message de la copie",
                danger: true, onPress() { eraseMessage(messageId); }
            }] });
        }
    }

    if (eraseDisplayed && displayedMessages.size > 1) {
        const messageIds = [...displayedMessages];
        sections.push({ type: "buttons", buttons: [{
            label: options.eraseFrom === "live" ? "Effacer les historiques affichés du journal actif" : "Effacer les messages affichés",
            danger: true, onPress() { eraseDisplayed(messageIds); }
        }] });
    }
    const buttons: Button[] = [];
    if (current > 0) buttons.push({ label: messageLoggerLabel(language, "previousPage"), onPress() { navigate(current - 1); } });
    if (current < lastPage) buttons.push({ label: messageLoggerLabel(language, "nextPage"), onPress() { navigate(current + 1); } });
    if (buttons.length) sections.push({ type: "buttons", buttons });
    return { title, sections };
}

function foldText(value: string) {
    return value.normalize("NFC").toLowerCase().normalize("NFC");
}

export function normalizeMessageLoggerQuery(value: unknown, options?: SearchOptions): string | undefined {
    return parseSearch(value, options)?.query;
}

export function messageLoggerQueryUsesAuthorName(value: unknown, options: SearchOptions) {
    return messageLoggerQueryNames(value, options)?.authorNames === true;
}

export function messageLoggerQueryNames(value: unknown, options: SearchOptions) {
    return parseSearch(value, options)?.names;
}

export function messageLoggerSearchableAuthor(entry: Pick<MessageLogEntry, "authorId" | "before" | "after" | "imported">) {
    if (!entry.imported && isSnowflake(entry.authorId)
        && entry.before !== messageLoggerRedactedText && entry.after !== messageLoggerRedactedText) return entry.authorId;
}

function parseSearch(input: unknown, options: SearchOptions = {}) {
    if (typeof input !== "string" || input.length > messageLoggerMaxQueryLength
        || /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(input)) return;
    const query = foldText(input.trim());
    if (query.length > messageLoggerMaxQueryLength) return;
    const filters: SearchPredicate[] = [];
    const words: string[] = [];
    const names = { authorNames: false, channelName: false, guildName: false };
    for (const word of query.split(/\s+/u)) {
        const operator = /^(!*)(from|user|message|in|channel|guild|server|before|after|around|near|during|has):(.*)$/u.exec(word);
        if (!operator) { words.push(word); continue; }
        const [, prefix, field, value] = operator;
        if (prefix.length > 1) return;
        const byAuthorName = (field === "from" || field === "user") && !isSnowflake(value) && options.namedAuthors === true;
        const predicate = searchPredicate(field, value, options.namedLocations === true, byAuthorName);
        if (!predicate) return;
        names.authorNames ||= byAuthorName;
        if (options.namedLocations && !isSnowflake(value)) {
            if (field === "in" || field === "channel") names.channelName = true;
            if (field === "guild" || field === "server") names.guildName = true;
        }
        const desired = prefix !== "!";
        // An unknown value matches neither the positive nor the negative operator.
        filters.push((entry, scope) => predicate(entry, scope) === desired);
    }
    return { query, text: filters.length ? words.join(" ") : query, filters, names };
}

function searchPredicate(field: string, value: string, namedLocations: boolean, byAuthorName: boolean): SearchPredicate | undefined {
    if (field === "has") {
        if (value === "link") return hasRetainedLink;
        if (!Object.hasOwn(messageLogMediaKinds, value)) return;
        const bit = messageLogMediaKinds[value as keyof typeof messageLogMediaKinds];
        return entry => {
            const mask = messageLogMediaMask(entry.media);
            if (mask === 0) return false;
            if (mask !== undefined && (mask & bit) !== 0) return true;
        };
    }
    const sameId = (id: unknown) => isSnowflake(id) ? id === value : undefined;
    const matchesLocation = (name: string | undefined) => name === undefined ? undefined : foldText(name).includes(value);
    const hasName = value.length > 0;
    const byName = namedLocations && hasName;
    switch (field) {
        case "from":
        case "user":
            if (isSnowflake(value)) return entry => sameId(entry.authorId);
            if (byAuthorName && hasName) return (entry, scope) => {
                const author = messageLoggerSearchableAuthor(entry);
                const name = author && scope?.authorNames?.get(author);
                if (!name) return;
                if ([name.username, name.displayName].some(part => part && foldText(part).includes(value))) return true;
                if (name.complete) return false;
            };
            return;
        case "message":
            return isSnowflake(value) ? entry => sameId(entry.messageId) : undefined;
        case "in":
        case "channel":
            return isSnowflake(value) ? (_entry, scope) => sameId(scope?.channelId)
                : byName ? (_entry, scope) => matchesLocation(scope?.channelName) : undefined;
        case "guild":
        case "server":
            return isSnowflake(value) ? (_entry, scope) => scope?.guildId === null ? false : sameId(scope?.guildId)
                : byName ? (_entry, scope) => matchesLocation(scope?.guildName) : undefined;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return;
    const date = new Date(value + "T00:00:00Z");
    const timestamp = date.getTime();
    if (!Number.isFinite(timestamp) || date.toISOString().slice(0, 10) !== value) return;
    return entry => {
        if (!Number.isFinite(entry.timestamp)) return;
        if (field === "before") return entry.timestamp < timestamp;
        if (field === "after") return entry.timestamp >= timestamp;
        return Math.abs(entry.timestamp - timestamp) < 86_400_000;
    };
}

function retainedLink(text: string | undefined) {
    if (text !== undefined && text !== messageLoggerRedactedText) return webLink.test(text);
}

function hasRetainedLink(entry: MessageLogEntry) {
    const before = retainedLink(entry.before);
    if (entry.kind === "delete") return before;
    const after = retainedLink(entry.after);
    if (before === true || after === true) return true;
    if (before === false && after === false) return false;
}

function matchesRetainedText(text: string | undefined, query: string) {
    return text !== undefined && text !== messageLoggerRedactedText && foldText(text).includes(query);
}

export function filterMessageLoggerEntries(
    entries: readonly MessageLogEntry[],
    filter: MessageLoggerHistoryFilter,
    scope?: SearchScope,
    options?: SearchOptions
) {
    const { kind } = filter;
    const search = parseSearch(filter.query === undefined ? "" : filter.query, options);
    if (!search || !isMessageLoggerHistoryKind(kind)) return;
    if (kind === "all" && !search.query) return entries;
    const { filters, text } = search;
    return entries.filter(entry => (kind === "all" || entry.kind === kind
        || (kind === "ghost" && entry.kind === "delete" && (entry.ghostPing === "direct" || entry.ghostPing === "general")))
        && filters.every(matchesFilter => matchesFilter(entry, scope))
        && (!text || matchesRetainedText(entry.before, text) || (entry.kind === "edit" && matchesRetainedText(entry.after, text))
            || entry.attachments?.some(attachment => matchesRetainedText(attachment.name, text))));
}

export function filteredMessageLoggerHistoryPage(
    entries: readonly MessageLogEntry[],
    filter: MessageLoggerHistoryFilter,
    page: number,
    navigate: (nextPage: number) => void,
    options: MessageLoggerPageOptions & { versionActions?(entry: MessageLogEntry): Button[]; } = {},
    eraseMessage?: (messageId: string) => void,
    eraseDisplayed?: (messageIds: readonly string[]) => void
): HistoryPage {
    const language = options.language ?? "fr";
    const title = messageLoggerLabel(language, "history");
    const { kind } = filter;
    const matches = filterMessageLoggerEntries(entries, filter, options.scope, options.search);
    if (!matches) return { title, sections: [{ type: "text", text: messageLoggerLabel(language, "invalidFilter") }] };
    if (!matches.length && (kind !== "all" || filter.query?.trim())) {
        return { title, sections: [{ type: "text", text: messageLoggerLabel(language, "noMatches") }] };
    }
    const { versionActions, exportSelection } = options;
    const pageOptions = versionActions ? { ...options, messageActions: (index: number) => versionActions(matches[index]) } : options;
    const result = messageLoggerHistoryPage(matches, page, navigate, pageOptions, eraseMessage, eraseDisplayed);
    if (matches.length && exportSelection) result.sections.push({
        type: "buttons", buttons: [{ label: messageLoggerLiveExportTitle, onPress() { exportSelection(matches); } }]
    });
    return result;
}
