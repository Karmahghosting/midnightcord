/* Midnightcord retained MessageLoggerEnhanced history library. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import type { MessageLogPlace } from "./message-log-cache-scope.mts";
import type { createMessageLogArchive, MessageLogEraseTarget, MessageLogSnapshot } from "./message-logger-archive.mts";
import { sameMessageLogAuthorNames, type MessageLogLocation } from "./message-logger-library-cache.mts";
import { messageLoggerLabel } from "./message-logger-locale.mts";
import {
    filterMessageLoggerEntries, messageLoggerDestination, messageLoggerHistoryOptions, messageLoggerHistoryPage, messageLoggerMaxQueryLength,
    messageLoggerQueryUsesAuthorName, messageLoggerSearchableAuthor, normalizeMessageLoggerQuery,
    type MessageLoggerDestination, type MessageLoggerHistoryFilter, type MessageLoggerPageOptions, type MessageLogEntry, type MessageLogSection
} from "./message-logger-page.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Archive = ReturnType<typeof createMessageLogArchive>;
type Place = Omit<MessageLogPlace, "channelId"> & { channelId: string | null; };
type Section = MessageLogSection
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type Copy = { snapshot: MessageLogSnapshot; entries: readonly MessageLogEntry[]; location: MessageLogLocation; authorIds?: readonly string[]; };
type View = { place: Place; copies: readonly Copy[]; page?: Page; selectionRevision: number; };
type Scope = { kind: "guild" | "author"; id: string; };
type Selection = { page: number; filter: MessageLoggerHistoryFilter; newest: boolean; grouped?: boolean; scope?: Scope; };
type LibraryMatch = { entry: MessageLogEntry; copy: Copy; };
type Versions = { copy: Copy; messageId: string; origin: Selection; page: number; };
type ReviewedSavedCopy = {
    snapshot: MessageLogSnapshot;
    isDisplayed(): boolean;
    authorize(): Promise<boolean>;
};
export type SavedMessageExport = ReviewedSavedCopy & { messageId: string; };
export type SavedMessageVersion = ReviewedSavedCopy & { entry: MessageLogEntry; };
export type SavedMessageErase = {
    accountId: string;
    targets: readonly MessageLogEraseTarget[];
    isDisplayed(): boolean;
    authorize(): Promise<boolean>;
    reload(): void;
};
interface Host {
    archive: Archive;
    place(): Place | undefined;
    ownsCache(accountId: string): Promise<boolean>;
    channelLocation(scope: MessageLogPlace, place: Place, authorIds?: readonly string[]): Promise<MessageLogLocation | undefined>;
    exportMessage?(request: SavedMessageExport): void;
    copyVersion?(request: SavedMessageVersion): void;
    openVersion?(request: SavedMessageVersion, destination: MessageLoggerDestination): void;
    eraseDisplayed?(request: SavedMessageErase): void;
    open(options: { title: string; sections: Section[]; onClose(): void; }): Page;
    dismissHistoryPage(): void;
    displayOptions(): MessageLoggerPageOptions & { newest: boolean; };
    sleep(milliseconds: number): Promise<void>;
    toast(message: string): void;
}

export const messageLoggerLibraryTitle = "Bibliothèque des journaux enregistrés";
const filters = { all: "all", edit: "edits", delete: "deletions", ghost: "deletedMentions" } as const;
const searchOptions = { namedLocations: true, namedAuthors: true };

function sameLocation(saved: MessageLogLocation, live: MessageLogLocation | undefined): live is MessageLogLocation {
    return live !== undefined && saved.label === live.label && saved.channelName === live.channelName && saved.guildName === live.guildName;
}

function sameCopyLocation(copy: Copy, live: MessageLogLocation | undefined) {
    return sameLocation(copy.location, live) && sameMessageLogAuthorNames(copy.location.authorNames, live.authorNames);
}

function includesAllVersions(copy: Copy, messageId: string, scope?: Scope) {
    return scope?.kind !== "author"
        || copy.snapshot.entries.every(entry => entry.messageId !== messageId || messageLoggerSearchableAuthor(entry) === scope.id);
}

function groupMessages(matches: LibraryMatch[]) {
    const seen = new Map<Copy, Set<string>>();
    return matches.filter(({ copy, entry }) => {
        let messages = seen.get(copy);
        if (!messages) seen.set(copy, messages = new Set());
        if (messages.has(entry.messageId)) return false;
        messages.add(entry.messageId);
        return true;
    });
}

export function createMessageLoggerLibrary(host: Host, now = Date.now) {
    const { archive } = host;
    let pending: object | undefined;
    let displayed: View | undefined;

    function sameContext(from: Place) {
        const to = host.place();
        return from.accountId === to?.accountId && from.channelId === to.channelId && from.guildId === to.guildId;
    }

    function close() {
        const page = displayed?.page;
        displayed = undefined;
        pending = undefined;
        try { page?.revoke(); } catch { }
    }

    function current(expected: View) {
        const time = now();
        return displayed === expected && sameContext(expected.place)
            && expected.copies.every(({ snapshot }) => time >= snapshot.savedAt && time < snapshot.expiresAt);
    }

    async function watch(expected: View) {
        try {
            // Validate the bounded stored copies only while their library view is open.
            while (current(expected)) {
                for (let tick = 0; tick < 5 && current(expected); tick++) await host.sleep(1_000);
                if (!current(expected)) break;
                const witnesses = await Promise.all(expected.copies.map(({ snapshot, authorIds }) =>
                    host.channelLocation(snapshot.scope, expected.place, authorIds)));
                if (!current(expected) || expected.copies.some((copy, index) =>
                    !sameCopyLocation(copy, witnesses[index]) || !archive.matchesStored(copy.snapshot, now()))) break;
            }
        } catch { }
        finally { if (displayed === expected) close(); }
    }

    async function read(place: Place, selection: Selection, previous?: View) {
        if (previous && !current(previous)) return;
        if (previous) previous.selectionRevision++;
        const ticket = pending = {};
        const stillSelected = () => pending === ticket && sameContext(place) && (!previous || current(previous));
        const verified = async () => {
            if (!stillSelected()) return false;
            const owned = await host.ownsCache(place.accountId);
            if (!stillSelected()) return false;
            if (owned) return true;
            close();
            host.toast("Impossible de vérifier le compte des journaux enregistrés.");
            return false;
        };
        try {
            if (!await verified()) return;
            const scopes = archive.listScopes(place.accountId);
            if (!scopes) {
                if (stillSelected()) host.toast("Impossible de vérifier les copies locales du compte.");
                return;
            }
            const target = selection.scope;
            const inScope = target?.kind === "guild" ? scopes.filter(scope => scope.guildId === target.id) : scopes;
            const includeAuthors = messageLoggerQueryUsesAuthorName(selection.filter.query ?? "", searchOptions);
            const available = await Promise.all(inScope.map(async (scope): Promise<Copy | undefined> => {
                const location = await host.channelLocation(scope, place);
                if (!location || !stillSelected()) return;
                const snapshot = archive.open(scope, now(), { pruneAccount: target === undefined });
                if (!snapshot || !archive.matchesStored(snapshot, now())) return;
                const entries = target?.kind === "author"
                    ? snapshot.entries.filter(entry => messageLoggerSearchableAuthor(entry) === target.id) : snapshot.entries;
                if (target?.kind === "author" && !entries.length) return;
                if (!includeAuthors || scope.guildId === null) return { location, snapshot, entries };
                const authorIds = [...new Set(entries.map(messageLoggerSearchableAuthor).filter(id => id !== undefined))];
                if (!authorIds.length) return { location, snapshot, entries };
                const named = await host.channelLocation(scope, place, authorIds);
                if (sameLocation(location, named) && stillSelected()) return { location: named, snapshot, entries, authorIds };
            }));
            if (!await verified()) return;
            const copies = available.flatMap(copy => copy && archive.matchesStored(copy.snapshot, now()) ? [copy] : []);
            render(place, copies, selection);
        } catch {
            if (stillSelected()) host.toast("Impossible d’ouvrir les copies du journal.");
        } finally { if (pending === ticket) pending = undefined; }
    }

    function render(place: Place, copies: readonly Copy[], selection: Selection) {
        const options = host.displayOptions();
        const language = options.language ?? "fr";
        const scope = selection.scope;
        const matches = copies.flatMap(copy =>
            (filterMessageLoggerEntries(copy.entries, selection.filter,
                { ...copy.snapshot.scope, ...copy.location }, searchOptions) ?? [])
                .map(entry => ({ entry, copy })));
        matches.sort((left, right) => selection.newest ? right.entry.timestamp - left.entry.timestamp
            : left.entry.timestamp - right.entry.timestamp);
        const listed = selection.grouped ? groupMessages(matches) : matches;
        const title = scope ? messageLoggerLabel(language, scope.kind === "author" ? "authorArchives" : "serverArchives")
            : messageLoggerLibraryTitle;
        present(place, copies, title, expected => {
            const change = (next: Partial<Selection>) => { if (current(expected)) void read(place, { ...selection, ...next }, expected); };
            const entries = listed.map(({ entry, copy }) => ({ ...entry, channelLabel: copy.location.label }));
            const visible = new Map<Copy, Set<string>>();
            let canErase = true;
            const rendered = messageLoggerHistoryPage(entries, selection.page, page => change({ page }), {
                ...options,
                messageActions(index) {
                    const { entry, copy } = listed[index];
                    if (host.eraseDisplayed && canErase && includesAllVersions(copy, entry.messageId, scope)) {
                        let messages = visible.get(copy);
                        if (!messages) visible.set(copy, messages = new Set());
                        messages.add(entry.messageId);
                    } else canErase = false;
                    if (!selection.grouped) return versionButtons(expected, copy, entry, language);
                    const count = copy.entries.filter(item => item.messageId === entry.messageId).length;
                    return [{
                        label: messageLoggerLabel(language, "messageVersions") + " · " + count,
                        onPress() { void inspect(expected, { copy, messageId: entry.messageId, origin: selection, page: 0 }); }
                    }];
                }
            });
            const sections: Section[] = listed.length ? rendered.sections : [{
                type: "text", text: copies.length ? messageLoggerLabel(language, "noMatches")
                    : scope ? messageLoggerLabel(language, scope.kind === "author" ? "noAuthorArchives" : "noServerArchives")
                        : "Aucune copie encore disponible dans les salons accessibles de ce compte."
            }];
            if (canErase && visible.size) sections.push({
                type: "buttons",
                buttons: [{
                    label: messageLoggerLabel(language, "eraseDisplayedSavedMessages"), danger: true,
                    onPress() {
                        const revision = expected.selectionRevision;
                        const isDisplayed = () => current(expected) && expected.selectionRevision === revision && pending === undefined;
                        if (!isDisplayed()) return;
                        const targets = [...visible].map(([copy, ids]) => ({ snapshot: copy.snapshot, messageIds: [...ids] }));
                        host.eraseDisplayed?.({
                            accountId: place.accountId, targets, isDisplayed,
                            authorize: () => verifyCopies(place, [...visible.keys()], isDisplayed),
                            reload() {
                                if (!isDisplayed()) return;
                                close();
                                void read(place, selection);
                            }
                        });
                    }
                }]
            });
            sections.push({ type: "text", text: messageLoggerLabel(language, "librarySearchHelp") }, {
                type: "input", label: messageLoggerLabel(language, "search"), initial: selection.filter.query ?? "",
                maxLength: messageLoggerMaxQueryLength,
                onSubmit(value) {
                    if (!current(expected)) return;
                    const query = normalizeMessageLoggerQuery(value, searchOptions);
                    if (query === undefined) return host.toast(messageLoggerLabel(language, "invalidSearch"));
                    change({ page: 0, filter: { ...selection.filter, query } });
                }
            }, {
                type: "buttons",
                buttons: messageLoggerHistoryOptions.map(({ value }) => ({
                    label: messageLoggerLabel(language, filters[value]),
                    onPress() { change({ page: 0, filter: { ...selection.filter, kind: value } }); }
                }))
            }, {
                type: "buttons", buttons: [
                    { label: messageLoggerLabel(language, "refresh"), onPress() { change({ page: 0 }); } },
                    {
                        label: messageLoggerLabel(language, selection.grouped ? "showEvents" : "groupMessages"),
                        onPress() { change({ page: 0, grouped: !selection.grouped }); }
                    },
                    {
                        label: messageLoggerLabel(language, selection.newest ? "oldestFirst" : "newestFirst"),
                        onPress() { change({ page: 0, newest: !selection.newest }); }
                    },
                    ...(selection.filter.query ? [{
                        label: messageLoggerLabel(language, "clearSearch"),
                        onPress() { change({ page: 0, filter: { kind: selection.filter.kind } }); }
                    }] : [])
                ]
            });
            return sections;
        });
    }

    async function verifyCopies(place: Place, copies: readonly Copy[], stillSelected: () => boolean) {
        if (!stillSelected()) return false;
        const locations = await Promise.all(copies.map(copy => host.channelLocation(copy.snapshot.scope, place, copy.authorIds)));
        if (!stillSelected() || copies.some((copy, index) => !sameCopyLocation(copy, locations[index]))) return false;
        if (!await host.ownsCache(place.accountId) || !stillSelected()) return false;
        const time = now();
        return copies.every(copy => archive.matchesStored(copy.snapshot, time));
    }

    function versionButtons(expected: View, copy: Copy, entry: MessageLogEntry, language: NonNullable<MessageLoggerPageOptions["language"]>) {
        const revision = expected.selectionRevision;
        const version = (label: "copyVersion" | MessageLoggerDestination, action: (request: SavedMessageVersion) => void) => ({
            label: messageLoggerLabel(language, label),
            onPress() {
                const isDisplayed = () => current(expected) && expected.selectionRevision === revision && pending === undefined;
                if (!isDisplayed()) return;
                action({
                    snapshot: copy.snapshot, entry, isDisplayed,
                    authorize: () => verifyCopies(expected.place, [copy], isDisplayed)
                });
            }
        });
        const buttons = [];
        if (host.copyVersion) buttons.push(version("copyVersion", request => host.copyVersion?.(request)));
        if (host.openVersion && !entry.imported) {
            const destination = messageLoggerDestination(entry, copy.snapshot.entries);
            buttons.push(version(destination, request => host.openVersion?.(request, destination)));
        }
        return buttons;
    }

    async function inspect(previous: View, versions: Versions) {
        if (!current(previous)) return;
        previous.selectionRevision++;
        const { copy, messageId, origin } = versions;
        const { place } = previous;
        const ticket = pending = {};
        const stillSelected = () => pending === ticket && current(previous);
        try {
            if (!await verifyCopies(place, [copy], stillSelected)) {
                if (stillSelected()) {
                    close();
                    host.toast("L’accès au salon ou la copie enregistrée a changé.");
                }
                return;
            }
            const options = host.displayOptions();
            const language = options.language ?? "fr";
            const entries = copy.entries.filter(entry => entry.messageId === messageId);
            if (!entries.length) return;
            entries.sort(origin.newest ? (left, right) => right.timestamp - left.timestamp : (left, right) => left.timestamp - right.timestamp);
            present(place, [copy], messageLoggerLabel(language, "messageVersions"), expected => {
                const details = messageLoggerHistoryPage(entries.map(entry => ({ ...entry, channelLabel: copy.location.label })), versions.page, page => {
                    void inspect(expected, { ...versions, page });
                }, {
                    ...options,
                    messageActions: index => versionButtons(expected, copy, entries[index], language)
                });
                return [...details.sections, {
                    type: "buttons", buttons: [
                        ...(host.exportMessage && includesAllVersions(copy, messageId, origin.scope) ? [{
                            label: messageLoggerLabel(language, "exportMessage"),
                            onPress() {
                                const isDisplayed = () => current(expected);
                                if (!isDisplayed()) return;
                                host.exportMessage?.({
                                    snapshot: copy.snapshot, messageId, isDisplayed,
                                    authorize: () => verifyCopies(place, [copy], isDisplayed)
                                });
                            }
                        }] : []),
                        {
                            label: messageLoggerLabel(language, "backToLibrary"),
                            onPress() { if (current(expected)) void read(place, origin, expected); }
                        }
                    ]
                }];
            });
        } catch {
            if (stillSelected()) host.toast("Impossible d’ouvrir les versions enregistrées de ce message.");
        } finally { if (pending === ticket) pending = undefined; }
    }

    function present(place: Place, copies: readonly Copy[], title: string, renderSections: (expected: View) => Section[]) {
        close();
        host.dismissHistoryPage();
        const expected: View = displayed = { place, copies, selectionRevision: 0 };
        if (!current(expected)) return close();
        try {
            const page = host.open({ title, sections: renderSections(expected), onClose() {
                if (displayed === expected) {
                    displayed = undefined;
                    pending = undefined;
                }
            } });
            if (current(expected)) {
                expected.page = page;
                void watch(expected);
            } else {
                if (displayed === expected) close();
                page.revoke();
            }
        } catch { if (displayed === expected) close(); }
    }

    function openSelection(place: Place, scope?: Scope) {
        close();
        void read(place, { page: 0, filter: { kind: "all" }, newest: host.displayOptions().newest, scope });
    }

    function browse() {
        const place = host.place();
        if (!place) return host.toast("Active le journal et ouvre les réglages depuis ton compte Discord.");
        openSelection(place);
    }

    function browseGuild(scope: MessageLogPlace) {
        if (scope.guildId !== null && sameContext(scope)) openSelection(scope, { kind: "guild", id: scope.guildId });
    }

    function browseAuthor(place: Place, authorId: string) {
        if (isSnowflake(authorId) && sameContext(place)) openSelection(place, { kind: "author", id: authorId });
    }

    return { browse, browseGuild, browseAuthor, close };
}
