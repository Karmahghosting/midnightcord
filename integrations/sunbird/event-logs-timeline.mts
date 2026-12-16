/* Midnightcord unified EventLogs view for the Sunbird desktop integration. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { encodeSunbirdText } from "./cloud-crypto.mts";
import { isSnowflake } from "./portable-settings.mjs";

const title = "Journal des événements";
const categories = {
    mentions: "Mentions",
    members: "Arrivées et départs",
    moderation: "Modération du serveur",
    relationships: "Relations Discord",
    timeouts: "Exclusions temporaires",
    voice: "Appel vocal",
    messages: "Messages"
};
type Category = keyof typeof categories;
type MessageKind = "edit" | "delete";
const categoryFilters = { ...categories, edit: "Messages modifiés", delete: "Messages supprimés" };
type CategoryFilter = keyof typeof categoryFilters;
type Summary = { at: number; title: string; detail?: string; messageKind?: MessageKind; };
type TimelineRow = Summary & { unread?(): boolean; markRead?(): void; };
type ReadState<Entry> = { unread(entry: Entry): boolean; markRead(entry: Entry): void; };
type SnapshotOptions<Entry> = { guildId?: string | null; readState?: ReadState<Entry>; };
type Snapshot = {
    category: Category;
    guildId?: string;
    rows: readonly TimelineRow[];
    current(): boolean;
    verify(): Promise<boolean>;
};
export type EventTimelineSource = (accountId: string) => Promise<Snapshot | undefined>;

export async function makeEventTimelineSnapshot<Entry>(
    category: Category,
    entries: readonly Entry[],
    project: (entry: Entry) => Summary,
    currentSource: () => boolean,
    contains: (entry: Entry) => boolean,
    authorize: (entries: readonly Entry[]) => Promise<readonly Entry[] | undefined>,
    options: SnapshotOptions<Entry> = {}
): Promise<Snapshot | undefined> {
    const { guildId, readState } = options;
    if (guildId != null && !isSnowflake(guildId)) return;
    const currentEntries = (list: readonly Entry[]) => currentSource() && list.every(contains);
    if (!entries.length || !currentEntries(entries)) return;
    const available = await authorize(entries);
    if (!available?.length || !currentEntries(available)) return;
    return {
        category,
        ...(guildId != null && { guildId }),
        rows: available.map(entry => ({
            ...project(entry),
            ...(readState && {
                unread: () => currentEntries([entry]) && readState.unread(entry),
                markRead() { if (currentEntries([entry])) readState.markRead(entry); }
            })
        })),
        current: () => currentEntries(available),
        async verify() {
            if (!currentEntries(available)) return false;
            const verified = await authorize(available);
            return verified?.length === available.length
                && verified.every((entry, index) => entry === available[index]) && currentEntries(available);
        }
    };
}

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Scope = { accountId: string; guildId: string | null; channelId: string | null; };
type Button = { label: string; onPress(): void; };
type Header = { accountId?: string; remove?(): void; };
type Section = { type: "text"; title?: string; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(value: string): void; };
type Page = { revoke(): void; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
interface Host {
    settings: { define(schema: {
        eventLogsTimelineOpen: { type: "button"; title: string; onPress(): void; };
        eventLogsTimelineHeader?: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly eventLogsTimelineHeader?: boolean; }; };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): Place;
        addHeaderButton?(options: { label: string; icon: string; onPress(context?: Place): void; }): () => void;
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        toast?(text: string): void;
    };
}

type Period = { start: number; end: number; label: string; };
type ViewOptions = { category?: CategoryFilter; page: number; query: string; period?: Period; dateInput?: boolean; unreadOnly?: boolean; serverOnly?: boolean; };
type View = ViewOptions & { scope: Scope; snapshots: Snapshot[]; opened?: Page; busy?: boolean; };
const pageSize = 6;
const maxQueryLength = 128;
const maxExportBytes = 128 * 1024;
const exportTitle = "Exporter les événements filtrés";
const categoryTitle = "Filtrer par catégorie";
const serverTitle = "Filtrer par serveur";
const activeServerLabel = "Serveur affiché";
const periodTitle = "Filtrer par date";
const dateInputLabel = "Date ou période en UTC";
const markReadTitle = "Marquer les événements affichés comme lus";
const maxCalendarDays = 7;
const maxPeriodLength = 22;
const dayMs = 86_400_000;
const unsafeText = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;
const initial: ViewOptions = { page: 0, query: "" };

function searchKey(value: string) {
    return value.normalize("NFKC").toLowerCase();
}

function parsePeriod(value: string): Period | undefined {
    const match = /^(\d{4}-\d{2}-\d{2})(?:\.\.(\d{4}-\d{2}-\d{2}))?(?![\s\S])/u.exec(value);
    if (!match) return;
    const startText = match[1];
    const endText = match[2] ?? startText;
    const parseDay = (day: string) => {
        if (day.startsWith("0000-")) return;
        const date = new Date(day + "T00:00:00Z");
        if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day) return date.getTime();
    };
    const start = parseDay(startText), last = parseDay(endText);
    if (start !== undefined && last !== undefined && start <= last) return { start, end: last + dayMs, label: value };
}

function exportField(value: string | undefined) {
    return value?.replace(/[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/gu, " ") ?? "";
}

export function registerEventLogsTimeline(host: Host, sources: readonly EventTimelineSource[]) {
    const { ui } = host;
    if (!sources.length || !host.onAccountSwitch || !host.onUnload || !host.sleep || !ui.currentPlace
        || ui.supportsRevocablePageOnClose !== true || !ui.openRevocablePage || !ui.showSheet) return;
    const place = ui.currentPlace.bind(ui);
    const addHeader = ui.addHeaderButton?.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const ask = ui.showSheet.bind(ui);
    const offer = ui.offerFileDownload?.bind(ui);
    const sleep = host.sleep.bind(host);
    let account: string | null | undefined;
    let active = true;
    let view: View | undefined;
    let pending: object | undefined;
    let header: Header | undefined;
    let exportInFlight = false;

    function selected(): Scope | undefined {
        if (!active) return;
        try {
            const { currentUserId, channelId = null, guildId = null } = place();
            if (!isSnowflake(currentUserId) || (account !== undefined && account !== currentUserId)
                || (channelId !== null && !isSnowflake(channelId)) || (guildId !== null && !isSnowflake(guildId))) return;
            return { accountId: currentUserId, channelId, guildId };
        } catch { }
    }

    function sameScope(scope: Scope) {
        const current = selected();
        return current?.accountId === scope.accountId && current.channelId === scope.channelId && current.guildId === scope.guildId;
    }

    function close() {
        const opened = view?.opened;
        view = undefined;
        pending = undefined;
        try { opened?.revoke(); } catch { }
    }

    function removeHeader() {
        const previous = header;
        header = undefined;
        try { previous?.remove?.(); } catch { }
    }

    function refreshHeader() {
        if (!addHeader) return;
        if (!active || account === null || settings.eventLogsTimelineHeader !== true) return removeHeader();
        if (header) return;
        const mounted: Header = header = { accountId: account ?? selected()?.accountId };
        try {
            const remove = addHeader({ label: title, icon: "res://ic_mana_code", onPress(context) {
                if (header !== mounted || settings.eventLogsTimelineHeader !== true) return;
                const scope = selected();
                if (!scope?.channelId || (mounted.accountId !== undefined && mounted.accountId !== scope.accountId)
                    || (context?.currentUserId != null && context.currentUserId !== scope.accountId)
                    || (context?.channelId != null && context.channelId !== scope.channelId)) return;
                mounted.accountId = scope.accountId;
                close();
                void collect(scope, initial, undefined, mounted);
            } });
            if (header === mounted) mounted.remove = remove;
            else remove();
        } catch { if (header === mounted) header = undefined; }
    }

    function current(expected: View) {
        return view === expected && sameScope(expected.scope) && expected.snapshots.every(snapshot => snapshot.current());
    }

    async function verify(expected: View, snapshots: readonly Snapshot[]) {
        if (!current(expected)) return false;
        const results = await Promise.allSettled(snapshots.map(snapshot => snapshot.verify()));
        return results.every(result => result.status === "fulfilled" && result.value) && current(expected);
    }

    async function watch(expected: View) {
        try {
            // Revalidate the cache only while this page is open, including private call recipients.
            while (current(expected)) {
                for (let tick = 0; tick < 5 && current(expected); tick++) await sleep(1_000);
                if (!await verify(expected, expected.snapshots)) break;
            }
        } finally {
            if (view === expected) close();
        }
    }

    async function collect(scope: Scope, options: ViewOptions, previous?: View, fromHeader?: Header) {
        if (previous && !current(previous)) return;
        const ticket = pending = {};
        const stillSelected = () => pending === ticket && sameScope(scope) && (!previous || current(previous))
            && (!fromHeader || header === fromHeader);
        const results = await Promise.allSettled(sources.map(async source => source(scope.accountId)));
        if (!stillSelected()) return;
        pending = undefined;
        const snapshots = results.flatMap(result => {
            if (result.status !== "fulfilled" || !result.value?.current()) return [];
            const snapshot = result.value;
            const matchingServer = snapshot.guildId !== undefined && snapshot.guildId === scope.guildId;
            if (options.serverOnly) return matchingServer ? [snapshot] : [];
            return scope.guildId === null || snapshot.guildId === undefined || matchingServer ? [snapshot] : [];
        });
        render({ ...options, scope, snapshots });
    }

    function browse() {
        const scope = selected();
        if (!scope) return ui.toast?.("Ouvre le journal depuis ton compte Discord.");
        close();
        void collect(scope, initial);
    }

    function render(expected: View) {
        close();
        view = expected;
        const key = searchKey(expected.query);
        const all = expected.snapshots.flatMap(snapshot => snapshot.rows.map(summary => ({ ...summary, snapshot })));
        const { guildId } = expected.scope;
        const hasServerEvents = guildId !== null && expected.snapshots.some(snapshot => snapshot.guildId === guildId);
        const unread = all.filter(row => row.unread?.()).length;
        const filter = expected.category;
        const messageKind = filter === "edit" || filter === "delete" ? filter : undefined;
        const category = messageKind ? "messages" : filter;
        const searched = all.filter(row => (!category || category === row.snapshot.category)
            && (!messageKind || row.messageKind === messageKind)
            && (!expected.unreadOnly || row.unread?.())
            && (!key || [row.title, row.detail, categories[row.snapshot.category]].some(value => value && searchKey(value).includes(key))))
            .sort((left, right) => right.at - left.at);
        const period = expected.period;
        const rows = period ? searched.filter(row => row.at >= period.start && row.at < period.end) : searched;
        const last = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
        const position = Math.min(expected.page, last);
        const displayed = rows.slice(position * pageSize, (position + 1) * pageSize);
        const unseen = displayed.filter(row => row.unread?.() && row.markRead);
        const sections: Section[] = displayed.map(row => ({
            type: "text", title: row.title,
            text: [categories[row.snapshot.category], row.detail, new Date(row.at).toISOString(), row.unread?.() && "Non lu"].filter(Boolean).join(" · ")
        }));
        if (!sections.length) sections.push({
            type: "text",
            text: expected.query || expected.category || period || expected.unreadOnly || expected.serverOnly ? "Aucun événement pour ce filtre."
                : "Aucun événement confirmé. Démarre les journaux souhaités dans les réglages Midnightcord."
        });
        if (ui.supportsRevocablePageInput === true) sections.push({
            type: "input", label: "Rechercher un événement", initial: expected.query, maxLength: maxQueryLength,
            onSubmit(value) {
                if (!current(expected)) return;
                if (typeof value !== "string" || value.length > maxQueryLength || unsafeText.test(value)) {
                    return ui.toast?.("Saisis une recherche sur une seule ligne.");
                }
                goto({ page: 0, query: value.trim() });
            }
        });
        if (ui.supportsRevocablePageInput === true && expected.dateInput) sections.push({
            type: "input", label: dateInputLabel, initial: period?.label ?? "", maxLength: maxPeriodLength,
            onSubmit(value) {
                if (!current(expected)) return;
                if (typeof value !== "string" || value.length > maxPeriodLength || unsafeText.test(value)) {
                    return ui.toast?.("Saisis AAAA-MM-JJ ou AAAA-MM-JJ..AAAA-MM-JJ.");
                }
                const query = value.trim();
                const range = parsePeriod(query);
                if (query && !range) return ui.toast?.("Saisis une date ou une période UTC valide. Les deux dates sont incluses.");
                goto({ page: 0, period: range });
            }
        });
        if (unread) sections.push({ type: "text", text: unread === 1 ? "1 événement non lu" : `${unread} événements non lus` });
        const goto = (options: Partial<ViewOptions>) => {
            if (expected.busy) return;
            const { scope, category, query, unreadOnly, dateInput, serverOnly } = expected;
            void collect(scope, { category, query, period, unreadOnly, dateInput, serverOnly, page: position, ...options }, expected);
        };
        async function pick(title: string, text: string, options: string[]) {
            if (!current(expected) || expected.busy || pending) return;
            expected.busy = true;
            try {
                const index = await ask({ title, text, options });
                if (current(expected) && Number.isInteger(index) && index >= 0 && index < options.length) return index;
            } catch { }
            finally { expected.busy = false; }
        }
        async function filterCategory() {
            const categoriesList = Object.keys(categoryFilters) as CategoryFilter[];
            const index = await pick(categoryTitle, "Choisis les événements à afficher.",
                ["Toutes les catégories", ...categoriesList.map(category => categoryFilters[category])]);
            if (index !== undefined) goto({ category: categoriesList[index - 1], page: 0 });
        }
        async function filterServer() {
            const options = hasServerEvents ? ["Tous les événements", activeServerLabel] : ["Tous les événements"];
            const index = await pick(serverTitle, "Affiche tous les événements disponibles ou seulement ceux du serveur affiché.", options);
            if (index !== undefined) goto({ serverOnly: index === 1, page: 0 });
        }
        async function calendar() {
            const days = [...new Set(searched.map(row => new Date(row.at).toISOString().slice(0, 10)))].slice(0, maxCalendarDays);
            const options = ["Toutes les dates", ...days];
            if (ui.supportsRevocablePageInput === true) options.push("Saisir une date ou une période…");
            const guidance = ui.supportsRevocablePageInput === true
                ? "Choisis une date UTC ou saisis deux dates incluses séparées par « .. »." : "Choisis une date UTC.";
            const index = await pick(periodTitle, guidance, options);
            if (index === undefined) return;
            if (index > days.length) return goto({ dateInput: true });
            goto({ dateInput: false, page: 0, period: index ? parsePeriod(days[index - 1]) : undefined });
        }
        async function markDisplayed() {
            if (!current(expected) || expected.busy || pending || !unseen.length) return;
            expected.busy = true;
            try {
                if (!await verify(expected, [...new Set(unseen.map(row => row.snapshot))])) return;
                for (const row of unseen) if (row.unread?.()) row.markRead?.();
            } finally { expected.busy = false; }
            goto({ page: expected.unreadOnly ? 0 : position });
        }
        async function save() {
            if (!offer || expected.busy || exportInFlight || pending || !rows.length || !current(expected)) return;
            const contributing = [...new Set(rows.map(row => row.snapshot))];
            expected.busy = true;
            exportInFlight = true;
            let bytes: Uint8Array | undefined;
            try {
                if (!await verify(expected, contributing)) return;
                const choice = await ask({
                    title: exportTitle, text: "Enregistrer les heures, les événements et les détails affichés pour ce filtre dans un fichier texte local ?",
                    options: ["Continuer vers l’enregistrement", "Annuler"]
                });
                if (choice !== 0 || !await verify(expected, contributing)) return;
                if (expected.unreadOnly && rows.some(row => !row.unread?.())) {
                    return ui.toast?.("Des événements ont été marqués comme lus. Actualise le filtre avant de l’exporter.");
                }
                const lines = rows.map(row => [new Date(row.at).toISOString(), categories[row.snapshot.category],
                    exportField(row.title), exportField(row.detail)].join("\t"));
                bytes = encodeSunbirdText(lines.join("\r\n") + "\r\n", maxExportBytes);
                if (!bytes) {
                    if (current(expected)) ui.toast?.("Impossible de préparer le journal à exporter.");
                    return;
                }
                const saving = offer({ filename: "midnightcord_evenements.txt", data: bytes });
                // The native API copies the bytes before it opens the file dialog.
                bytes.fill(0);
                const result = await saving;
                if (!current(expected)) return;
                if (result === "saved") ui.toast?.("Journal des événements exporté.");
                else if (result === "exists") ui.toast?.("Ce fichier existe déjà. Choisis un autre nom.");
                else if (result !== "cancelled") ui.toast?.("Impossible d’enregistrer le journal avec le sélecteur Sunbird.");
            } catch {
                if (current(expected)) ui.toast?.("Impossible d’exporter le journal des événements.");
            } finally {
                bytes?.fill(0);
                exportInFlight = false;
                expected.busy = false;
            }
        }
        const buttons: Button[] = [
            { label: "Actualiser", onPress() { goto({}); } },
            { label: filter ? categoryTitle + " · " + categoryFilters[filter] : categoryTitle,
                onPress() { void filterCategory(); } },
            ...(hasServerEvents || expected.serverOnly ? [{
                label: expected.serverOnly ? serverTitle + " · " + activeServerLabel : serverTitle,
                onPress() { void filterServer(); }
            }] : []),
            { label: period ? periodTitle + " · " + period.label : periodTitle, onPress() { void calendar(); } }
        ];
        if (unread || expected.unreadOnly) buttons.push({
            label: expected.unreadOnly ? "Afficher tous les événements" : "Non lus uniquement",
            onPress() { goto({ unreadOnly: !expected.unreadOnly, page: 0 }); }
        });
        if (unseen.length) buttons.push({ label: markReadTitle, onPress() { void markDisplayed(); } });
        if (expected.query) buttons.push({ label: "Effacer la recherche", onPress() { goto({ page: 0, query: "" }); } });
        if (position > 0) buttons.push({ label: "Plus récents", onPress() { goto({ page: position - 1 }); } });
        if (position < last) buttons.push({ label: "Plus anciens", onPress() { goto({ page: position + 1 }); } });
        if (offer && rows.length) buttons.push({ label: exportTitle, onPress() { void save(); } });
        sections.push({ type: "buttons", buttons });
        try {
            const opened = open({ title, sections, onClose() {
                if (view === expected) {
                    view = undefined;
                    pending = undefined;
                }
            } });
            if (current(expected)) {
                expected.opened = opened;
                void watch(expected).catch(() => { });
            } else {
                if (view === expected) close();
                opened.revoke();
            }
        } catch { if (view === expected) close(); }
    }

    const settings = host.settings.define({
        eventLogsTimelineOpen: { type: "button", title: "Ouvrir le journal des événements", onPress: browse },
        ...(addHeader && {
            eventLogsTimelineHeader: {
                type: "switch", title: "Afficher le journal des événements dans l’en-tête du salon", default: false, onChange: refreshHeader
            }
        })
    });
    host.onAccountSwitch(next => {
        account = isSnowflake(next) ? next : null;
        close();
        removeHeader();
        refreshHeader();
    });
    host.onUnload(() => { active = false; close(); removeHeader(); });
    refreshHeader();
    return {
        title, description: "Réunit les événements confirmés par tes journaux actifs dans l’ordre chronologique.",
        refresh: refreshHeader,
        buttons: [{ label: "Ouvrir le journal des événements", onPress: browse }]
    };
}
