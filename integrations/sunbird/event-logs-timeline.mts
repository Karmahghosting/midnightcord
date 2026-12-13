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
    voice: "Appel vocal"
};
type Category = keyof typeof categories;
type Summary = { at: number; title: string; detail?: string; };
type Snapshot = {
    category: Category;
    rows: readonly Summary[];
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
    authorize: (entries: readonly Entry[]) => Promise<readonly Entry[] | undefined>
): Promise<Snapshot | undefined> {
    const currentEntries = (list: readonly Entry[]) => currentSource() && list.every(contains);
    if (!entries.length || !currentEntries(entries)) return;
    const available = await authorize(entries);
    if (!available?.length || !currentEntries(available)) return;
    return {
        category,
        rows: available.map(project),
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
type Section = { type: "text"; title?: string; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(value: string): void; };
type Page = { revoke(): void; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
interface Host {
    settings: { define(schema: { eventLogsTimelineOpen: { type: "button"; title: string; onPress(): void; }; }): unknown; };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): Place;
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        toast?(text: string): void;
    };
}

type ViewOptions = { category?: Category; page: number; query: string; };
type View = ViewOptions & { scope: Scope; snapshots: Snapshot[]; opened?: Page; busy?: boolean; };
const pageSize = 6;
const maxQueryLength = 128;
const maxExportBytes = 128 * 1024;
const exportTitle = "Exporter les événements filtrés";
const categoryTitle = "Filtrer par catégorie";
const unsafeText = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;
const initial: ViewOptions = { page: 0, query: "" };

function searchKey(value: string) {
    return value.normalize("NFKC").toLowerCase();
}

function exportField(value: string | undefined) {
    return value?.replace(/[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/gu, " ") ?? "";
}

export function registerEventLogsTimeline(host: Host, sources: readonly EventTimelineSource[]) {
    const { ui } = host;
    if (!sources.length || !host.onAccountSwitch || !host.onUnload || !host.sleep || !ui.currentPlace
        || ui.supportsRevocablePageOnClose !== true || !ui.openRevocablePage || !ui.showSheet) return;
    const place = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const ask = ui.showSheet.bind(ui);
    const offer = ui.offerFileDownload?.bind(ui);
    const sleep = host.sleep.bind(host);
    let account: string | null | undefined;
    let active = true;
    let view: View | undefined;
    let pending: object | undefined;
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

    async function collect(scope: Scope, options: ViewOptions, previous?: View) {
        if (previous && !current(previous)) return;
        const ticket = pending = {};
        const stillSelected = () => pending === ticket && sameScope(scope) && (!previous || current(previous));
        const results = await Promise.allSettled(sources.map(async source => source(scope.accountId)));
        if (!stillSelected()) return;
        pending = undefined;
        const snapshots = results.flatMap(result => result.status === "fulfilled" && result.value?.current() ? [result.value] : []);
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
        const rows = expected.snapshots.flatMap(snapshot => snapshot.rows.map(summary => ({ ...summary, snapshot })))
            .filter(({ title, detail, snapshot }) => (!expected.category || expected.category === snapshot.category)
                && (!key || [title, detail, categories[snapshot.category]].some(value => value && searchKey(value).includes(key))))
            .sort((left, right) => right.at - left.at);
        const last = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
        const position = Math.min(expected.page, last);
        const sections: Section[] = rows.slice(position * pageSize, (position + 1) * pageSize).map(row => ({
            type: "text", title: row.title,
            text: [categories[row.snapshot.category], row.detail, new Date(row.at).toISOString()].filter(Boolean).join(" · ")
        }));
        if (!sections.length) sections.push({
            type: "text",
            text: expected.query || expected.category ? "Aucun événement pour ce filtre."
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
        const goto = (options: Partial<ViewOptions>) => {
            if (expected.busy) return;
            const { scope, category, query } = expected;
            void collect(scope, { category, query, page: position, ...options }, expected);
        };
        async function filter() {
            if (!current(expected) || expected.busy) return;
            const options = Object.keys(categories) as Category[];
            expected.busy = true;
            let index: number;
            try {
                index = await ask({
                    title: categoryTitle, text: "Choisis les événements à afficher.",
                    options: ["Toutes les catégories", ...options.map(category => categories[category])]
                });
            } catch { return; }
            finally { expected.busy = false; }
            if (!Number.isInteger(index) || index < 0 || index > options.length) return;
            goto({ category: options[index - 1], page: 0 });
        }
        async function save() {
            if (!offer || expected.busy || exportInFlight || !rows.length || !current(expected)) return;
            const contributing = [...new Set(rows.map(row => row.snapshot))];
            expected.busy = true;
            exportInFlight = true;
            let bytes: Uint8Array | undefined;
            try {
                if (!await verify(expected, contributing)) return;
                const choice = await ask({
                    title: exportTitle, text: "Enregistrer les heures, les événements et les noms affichés pour ce filtre dans un fichier texte local ?",
                    options: ["Continuer vers l’enregistrement", "Annuler"]
                });
                if (choice !== 0 || !await verify(expected, contributing)) return;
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
            { label: expected.category ? categoryTitle + " · " + categories[expected.category] : categoryTitle,
                onPress() { void filter(); } }
        ];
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

    host.settings.define({ eventLogsTimelineOpen: { type: "button", title: "Ouvrir le journal des événements", onPress: browse } });
    host.onAccountSwitch(next => { account = isSnowflake(next) ? next : null; close(); });
    host.onUnload(() => { active = false; close(); });
    return {
        title, description: "Réunit les événements confirmés par tes journaux actifs dans l’ordre chronologique.",
        buttons: [{ label: "Ouvrir le journal des événements", onPress: browse }]
    };
}
