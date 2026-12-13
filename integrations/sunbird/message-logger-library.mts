/* Midnightcord retained MessageLoggerEnhanced history library. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { type MessageLogPlace } from "./message-log-cache-scope.mts";
import type { createMessageLogArchive, MessageLogSnapshot } from "./message-logger-archive.mts";
import type { MessageLogLocation } from "./message-logger-library-cache.mts";
import { messageLoggerLabel } from "./message-logger-locale.mts";
import {
    filterMessageLoggerEntries, messageLoggerHistoryOptions, messageLoggerHistoryPage, messageLoggerMaxQueryLength,
    messageLoggerQueryUsesAuthorName, messageLoggerSearchableAuthor, normalizeMessageLoggerQuery,
    type MessageLoggerHistoryFilter, type MessageLoggerPageOptions, type MessageLogEntry, type MessageLogSection
} from "./message-logger-page.mts";

type Archive = ReturnType<typeof createMessageLogArchive>;
type Place = Omit<MessageLogPlace, "channelId"> & { channelId: string | null; };
type Section = MessageLogSection
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type Copy = { snapshot: MessageLogSnapshot; location: MessageLogLocation; authorIds?: readonly string[]; };
type View = { place: Place; copies: readonly Copy[]; page?: Page; };
type Selection = { page: number; filter: MessageLoggerHistoryFilter; newest: boolean; grouped?: boolean; };
type LibraryMatch = { entry: MessageLogEntry; copy: Copy; };
type Versions = { copy: Copy; messageId: string; origin: Selection; page: number; };
export type SavedMessageExport = {
    snapshot: MessageLogSnapshot;
    messageId: string;
    isDisplayed(): boolean;
    authorize(): Promise<boolean>;
};
interface Host {
    archive: Archive;
    place(): Place | undefined;
    ownsCache(accountId: string): Promise<boolean>;
    channelLocation(scope: MessageLogPlace, place: Place, authorIds?: readonly string[]): Promise<MessageLogLocation | undefined>;
    exportMessage?(request: SavedMessageExport): void;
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
    if (!sameLocation(copy.location, live)) return false;
    const savedNames = copy.location.authorNames;
    if (!savedNames) return live.authorNames === undefined;
    if (savedNames.size !== live.authorNames?.size) return false;
    for (const [id, name] of savedNames) {
        const current = live.authorNames.get(id);
        if (!current || current.username !== name.username || current.displayName !== name.displayName || current.complete !== name.complete) return false;
    }
    return true;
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
            const includeAuthors = messageLoggerQueryUsesAuthorName(selection.filter.query ?? "", searchOptions);
            const available = await Promise.all(scopes.map(async (scope): Promise<Copy | undefined> => {
                const location = await host.channelLocation(scope, place);
                if (!location || !stillSelected()) return;
                const snapshot = archive.open(scope, now());
                if (!snapshot || !archive.matchesStored(snapshot, now())) return;
                if (!includeAuthors || scope.guildId === null) return { location, snapshot };
                const authorIds = [...new Set(snapshot.entries.map(messageLoggerSearchableAuthor).filter(id => id !== undefined))];
                if (!authorIds.length) return { location, snapshot };
                const named = await host.channelLocation(scope, place, authorIds);
                if (sameLocation(location, named) && stillSelected()) return { location: named, snapshot, authorIds };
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
        const matches = copies.flatMap(copy =>
            (filterMessageLoggerEntries(copy.snapshot.entries, selection.filter,
                { ...copy.snapshot.scope, ...copy.location }, searchOptions) ?? [])
                .map(entry => ({ entry, copy })));
        matches.sort((left, right) => selection.newest ? right.entry.timestamp - left.entry.timestamp
            : left.entry.timestamp - right.entry.timestamp);
        const listed = selection.grouped ? groupMessages(matches) : matches;
        present(place, copies, messageLoggerLibraryTitle, expected => {
            const change = (next: Partial<Selection>) => { if (current(expected)) void read(place, { ...selection, ...next }, expected); };
            const entries = listed.map(({ entry, copy }) => ({ ...entry, channelLabel: copy.location.label }));
            const rendered = messageLoggerHistoryPage(entries, selection.page, page => change({ page }), {
                ...options,
                ...(selection.grouped && {
                    messageAction(index: number) {
                        const { entry, copy } = listed[index];
                        const count = copy.snapshot.entries.filter(item => item.messageId === entry.messageId).length;
                        return {
                            label: messageLoggerLabel(language, "messageVersions") + " · " + count,
                            onPress() { void inspect(expected, { copy, messageId: entry.messageId, origin: selection, page: 0 }); }
                        };
                    }
                })
            });
            const sections: Section[] = listed.length ? rendered.sections : [{
                type: "text", text: copies.length ? messageLoggerLabel(language, "noMatches")
                    : "Aucune copie encore disponible dans les salons accessibles de ce compte."
            }];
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

    async function verifyCopy(place: Place, copy: Copy, stillSelected: () => boolean) {
        if (!stillSelected()) return false;
        const location = await host.channelLocation(copy.snapshot.scope, place, copy.authorIds);
        if (!sameCopyLocation(copy, location) || !stillSelected()) return false;
        return await host.ownsCache(place.accountId) && stillSelected() && archive.matchesStored(copy.snapshot, now());
    }

    async function inspect(previous: View, versions: Versions) {
        if (!current(previous)) return;
        const { copy, messageId, origin } = versions;
        const { place } = previous;
        const ticket = pending = {};
        const stillSelected = () => pending === ticket && current(previous);
        try {
            if (!await verifyCopy(place, copy, stillSelected)) {
                if (stillSelected()) {
                    close();
                    host.toast("L’accès au salon ou la copie enregistrée a changé.");
                }
                return;
            }
            const options = host.displayOptions();
            const language = options.language ?? "fr";
            const entries = copy.snapshot.entries.filter(entry => entry.messageId === messageId)
                .map(entry => ({ ...entry, channelLabel: copy.location.label }));
            if (!entries.length) return;
            entries.sort(origin.newest ? (left, right) => right.timestamp - left.timestamp : (left, right) => left.timestamp - right.timestamp);
            present(place, [copy], messageLoggerLabel(language, "messageVersions"), expected => {
                const details = messageLoggerHistoryPage(entries, versions.page, page => {
                    void inspect(expected, { ...versions, page });
                }, options);
                return [...details.sections, {
                    type: "buttons", buttons: [
                        ...(host.exportMessage ? [{
                            label: messageLoggerLabel(language, "exportMessage"),
                            onPress() {
                                const isDisplayed = () => current(expected);
                                if (!isDisplayed()) return;
                                host.exportMessage?.({
                                    snapshot: copy.snapshot, messageId, isDisplayed,
                                    authorize: () => verifyCopy(place, copy, isDisplayed)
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
        const expected: View = displayed = { place, copies };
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

    function browse() {
        const place = host.place();
        if (!place) return host.toast("Active le journal et ouvre les réglages depuis ton compte Discord.");
        close();
        void read(place, { page: 0, filter: { kind: "all" }, newest: host.displayOptions().newest });
    }

    return { browse, close };
}
