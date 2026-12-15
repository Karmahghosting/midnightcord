/* SPDX-License-Identifier: GPL-3.0-or-later */

import type { GifInput, GifPage, TeamDetail } from "../../src/midnightcordplugins/gifTeams/types.js";
import { checksumSunbirdBytes } from "./cloud-crypto.mjs";
import { isCloudAccountId } from "./cloud-remembered.mjs";
import { normalizeSunbirdGifRows } from "./gif-folder-import.mjs";
import { SunbirdGifTeamsError } from "./gif-teams-client.mjs";
import { maxSunbirdNativeFavoriteRows, readSunbirdNativeGifRows, type SunbirdNativeGifReader } from "./gif-teams-native-favorites.mjs";
import { getReceivedGifMembers } from "./gif-teams-received.mjs";

type AddFavoriteResult = "added" | "already-present" | "unsupported";

export interface SunbirdGifFavoritesHost {
    // The host checks this account at dispatch, even if its own asynchronous work changes focus.
    addForForeground(accountId: string, gif: GifInput): Promise<AddFavoriteResult>;
}

interface Storage {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
}

type Receipt = "reserved" | "added" | "seen";
type Reservation = { id: string; previous?: Exclude<Receipt, "reserved">; };
const maxReceipts = 5_000;
// Matches the account membership bound enforced by the Teams service.
const maxTeams = 10;
const maxTeamSize = 25_000;
const pageSize = 12;
const nextPageDelay = 5_000;
const pollDelay = 60_000;
const maxReadBackoff = 5 * pollDelay;
const maxUnconfirmedWrites = 3;
const writeUnconfirmed = "Impossible de confirmer l’ajout des GIF aux favoris Discord.";
const writeRecovery = "Un ajout de GIF reste à vérifier. Les autres ajouts reprendront après vérification de vos favoris Discord.";
const unavailable = "Cette version de Sunbird ne peut pas ajouter les GIF aux favoris Discord.";

function identity(value: unknown, length: number): value is string {
    return typeof value === "string" && value.length === length && !/[^A-Za-z0-9_-]/u.test(value);
}

function digest(url: string) {
    // The URL normalizer accepts only ASCII. Persist just the digest and its receipt state.
    return checksumSunbirdBytes(Uint8Array.from(url, character => character.charCodeAt(0)));
}

class ImportLedgerError extends Error { }
class UnconfirmedNativeFavorite extends Error { }

export function createSunbirdNativeGifImportLedger(storage: Partial<Storage> | undefined) {
    if (typeof storage?.get !== "function" || typeof storage.set !== "function") return;
    const get = storage.get.bind(storage);
    const set = storage.set.bind(storage);
    const active = new Map<string, Reservation>();

    function key(accountId: string) {
        if (!isCloudAccountId(accountId)) throw new ImportLedgerError("Compte Discord indisponible.");
        return "midnightcord.gifTeams.nativeImports.v1." + accountId;
    }

    function read(accountId: string) {
        const raw = get(key(accountId));
        const entries = new Map<string, Receipt>();
        if (raw === undefined || raw === null) return entries;
        if (typeof raw !== "object" || !("version" in raw) || raw.version !== 1 || !("entries" in raw)
            || !Array.isArray(raw.entries) || raw.entries.length > maxReceipts) {
            throw new ImportLedgerError("L’historique local des GIF reçus est invalide.");
        }
        for (const pair of raw.entries) {
            if (!Array.isArray(pair) || pair.length !== 2 || !identity(pair[0], 43) || entries.has(pair[0])
                || (pair[1] !== "reserved" && pair[1] !== "added" && pair[1] !== "seen")) {
                throw new ImportLedgerError("L’historique local des GIF reçus est invalide.");
            }
            entries.set(pair[0], pair[1]);
        }
        return entries;
    }

    function write(accountId: string, entries: Map<string, Receipt>, ids: readonly string[]) {
        set(key(accountId), { version: 1, entries: [...entries] });
        const saved = read(accountId);
        if (ids.some(id => saved.get(id) !== entries.get(id))) throw new ImportLedgerError("Impossible de protéger l’historique local des GIF reçus.");
    }

    return {
        filterAutomatic(accountId: string, gifs: readonly GifInput[]) {
            const entries = read(accountId);
            if (!entries.size) return gifs.slice();
            return gifs.filter(gif => {
                const status = entries.get(digest(gif.url));
                return status !== "reserved" && status !== "added";
            });
        },
        reserve(accountId: string, url: string, manual = false): Reservation | undefined {
            const id = digest(url);
            const entries = read(accountId);
            const previous = entries.get(id);
            const activeKey = accountId + ":" + id;
            if (active.has(activeKey) || previous === "reserved" || (previous && !manual)) return;
            if (!previous && entries.size >= maxReceipts) throw new ImportLedgerError("L’historique local des GIF reçus a atteint sa limite.");
            entries.set(id, "reserved");
            const reservation = { id, previous };
            active.set(activeKey, reservation);
            try { write(accountId, entries, [id]); }
            catch (error) {
                active.delete(activeKey);
                throw error;
            }
            return reservation;
        },
        confirm(accountId: string, reservation: Reservation, result: AddFavoriteResult) {
            const { id, previous } = reservation;
            if (active.get(accountId + ":" + id) !== reservation) return;
            const entries = read(accountId);
            if (entries.get(id) !== "reserved") return;
            const status = result === "added" || previous === "added" ? "added" : result === "already-present" ? "seen" : previous;
            if (status) entries.set(id, status);
            else entries.delete(id);
            write(accountId, entries, [id]);
        },
        release(accountId: string, reservation: Reservation) {
            const activeKey = accountId + ":" + reservation.id;
            if (active.get(activeKey) === reservation) active.delete(activeKey);
        },
        pending(accountId: string, gifs: readonly GifInput[]) {
            const entries = read(accountId);
            return new Set(gifs.filter(gif => {
                const id = digest(gif.url);
                return entries.get(id) === "reserved" && !active.has(accountId + ":" + id);
            }).map(gif => gif.url));
        },
        confirmObserved(accountId: string, urls: ReadonlySet<string>) {
            const entries = read(accountId);
            const changed: string[] = [];
            for (const url of urls) {
                const id = digest(url);
                if (entries.get(id) !== "reserved" || active.has(accountId + ":" + id)) continue;
                entries.set(id, "added");
                changed.push(id);
            }
            if (changed.length) write(accountId, entries, changed);
        }
    };
}

export interface SunbirdNativeGifImportSelection {
    accountId: string;
    teamId: string;
    viewerId: string;
}

interface GifImportCursor {
    offset: number;
    total?: number;
}

type ImportRecovery = { writes: number; readFailures: number; needsRead: boolean; };
export type PausedSunbirdGifImport = SunbirdNativeGifImportSelection & GifImportCursor & {
    remembered?: true; recovery?: ImportRecovery;
};

export interface SunbirdNativeGifImportSession extends SunbirdNativeGifImportSelection {
    remembered?: true;
    valid(): boolean;
    maySettleReceipt?(): boolean;
    getTeam(): Promise<TeamDetail>;
    getPage(offset: number, limit: number): Promise<GifPage>;
}

interface ImportOptions {
    writer?: Partial<SunbirdGifFavoritesHost>;
    reader?: SunbirdNativeGifReader;
    ledger?: ReturnType<typeof createSunbirdNativeGifImportLedger>;
    currentAccount(): string | null | undefined;
    sleep?(delay: number): Promise<void>;
    now?(): number;
    report?(message: string): void;
    onAdded?(count: number): void;
}

interface Job extends SunbirdNativeGifImportSession, GifImportCursor {
    dueAt: number;
    readFailures: number;
    recovery?: ImportRecovery;
}

type WriteScope = Pick<SunbirdNativeGifImportSession, "accountId" | "valid" | "maySettleReceipt">;

export function createSunbirdNativeGifImport({ writer, reader, ledger, currentAccount, sleep, now = Date.now, report, onAdded }: ImportOptions) {
    if (typeof writer?.addForForeground !== "function" || !ledger || typeof sleep !== "function") return;
    const add = writer.addForForeground.bind(writer);
    const delay = sleep;
    const receipts = ledger;
    const jobs = new Map<string, Job>();
    let running = false;
    let nextWorkerTurn = 0;
    let wake: (() => void) | undefined;

    function valid(selected: WriteScope) {
        try { return currentAccount() === selected.accountId && selected.valid() === true; }
        catch { return false; }
    }

    function current(selected: Job) { return jobs.get(selected.teamId) === selected && valid(selected); }

    function maySettleReceipt(selected: WriteScope) {
        try { return currentAccount() === selected.accountId && selected.maySettleReceipt?.() === true; }
        catch { return false; }
    }

    async function readFavorites(accountId: string, isCurrent: () => boolean) {
        if (!reader || !isCurrent()) return;
        try { return await readSunbirdNativeGifRows(reader, accountId, isCurrent, maxSunbirdNativeFavoriteRows); }
        catch { return; }
    }

    async function reconcilePendingFavorites(accountId: string, gifs: readonly GifInput[], isCurrent: () => boolean, forceRead = false) {
        if (!reader || (!gifs.length && !forceRead) || !isCurrent()) return;
        const pending = receipts.pending(accountId, gifs);
        if (!pending.size && !forceRead) return;
        const observed = await readFavorites(accountId, isCurrent);
        if (!observed || !isCurrent()) return;
        const confirmed = new Set(observed.gifs.map(gif => gif.url).filter(url => pending.has(url)));
        // Only positive evidence can settle a receipt. A missing GIF may have been manually removed.
        // Its origin is unknown, so a confirmed GIF stays excluded from automatic sharing.
        if (confirmed.size) receipts.confirmObserved(accountId, confirmed);
        return confirmed;
    }

    async function addFavorite(selected: WriteScope, gif: GifInput, isCurrent: () => boolean, manual = false) {
        if (!isCurrent()) return "stale";
        const { accountId } = selected;
        const receipt = receipts.reserve(accountId, gif.url, manual);
        if (!receipt) {
            if (!manual) return "reserved";
            const observed = await reconcilePendingFavorites(accountId, [gif], isCurrent);
            if (!isCurrent()) return "stale";
            return observed?.has(gif.url) ? "already-present" : "reserved";
        }
        try {
            if (!isCurrent()) {
                // Nothing reached the native writer, so this receipt may be retried.
                receipts.confirm(accountId, receipt, "unsupported");
                return "stale";
            }
            let result: unknown;
            try { result = await add(accountId, gif); }
            catch { }
            const stillCurrent = isCurrent();
            if (!stillCurrent && !maySettleReceipt(selected)) return "stale";
            if (result === "added" || result === "already-present" || result === "unsupported") {
                receipts.confirm(accountId, receipt, result);
                return stillCurrent ? result : "stale";
            }
            if (!stillCurrent) return "stale";
            // An ambiguous reply permits a readback only. Keep the reservation if presence cannot be verified.
            const observed = await readFavorites(accountId, isCurrent);
            if (!isCurrent()) return "stale";
            if (!observed?.gifs.some(item => item.url === gif.url)) throw new UnconfirmedNativeFavorite();
            // Presence is proven, but authorship of the favorite is unknown. Keep it out of automatic re-sharing.
            receipts.confirm(accountId, receipt, "added");
            return "already-present";
        } finally {
            receipts.release(accountId, receipt);
        }
    }

    function notify(message: string) {
        try { report?.(message); } catch { }
    }

    function finish(selected: Job, message?: string) {
        if (jobs.get(selected.teamId) !== selected) return;
        jobs.delete(selected.teamId);
        if (message && valid(selected)) notify(message);
    }

    function liveJobs() {
        const live: Job[] = [];
        for (const selected of jobs.values()) {
            if (current(selected)) live.push(selected);
            else finish(selected);
        }
        return live;
    }

    async function wait(milliseconds: number) {
        let resume: () => void = () => {};
        const interruption = new Promise<void>(resolve => { resume = resolve; });
        wake = resume;
        try { await Promise.race([delay(milliseconds), interruption]); }
        finally { if (wake === resume) wake = undefined; }
    }

    async function readPage(selected: Job) {
        const team = await selected.getTeam();
        if (!current(selected)) return;
        if (team.id !== selected.teamId || !team.members.some(member => member.id === selected.viewerId)) {
            finish(selected);
            return;
        }
        const senders = new Set(getReceivedGifMembers(team, selected.viewerId).map(member => member.id));
        if (!senders.size) {
            selected.offset = 0;
            selected.total = undefined;
            selected.readFailures = 0;
            return;
        }

        const page = await selected.getPage(selected.offset, pageSize);
        if (current(selected)) return { page, senders };
    }

    async function receivePage(selected: Job) {
        let received;
        try {
            received = await readPage(selected);
        } catch (error) {
            if (!current(selected)) return pollDelay;
            if (!(error instanceof SunbirdGifTeamsError) || (error.code !== "unavailable" && error.code !== "rate_limited")) throw error;
            if (error.code === "rate_limited") nextWorkerTurn = Math.max(nextWorkerTurn, now() + pollDelay);
            selected.readFailures = Math.min(selected.readFailures + 1, 4);
            if (selected.readFailures === 1) notify("La lecture des GIF reçus reprendra automatiquement.");
            return Math.min(pollDelay * 2 ** (selected.readFailures - 1), maxReadBackoff);
        }
        if (!received || !current(selected)) return pollDelay;
        const { offset, total, nextOffset, items } = received.page;
        if (offset !== selected.offset || !Number.isSafeInteger(total) || total < 0 || total > maxTeamSize
            || !Array.isArray(items) || items.length > pageSize || offset + items.length > total
            || nextOffset !== (offset + items.length < total ? offset + items.length : null)
            || (nextOffset !== null && nextOffset <= offset) || (selected.total !== undefined && selected.total !== total)) {
            selected.offset = 0;
            selected.total = undefined;
            return pollDelay;
        }
        selected.readFailures = 0;
        const { gifs } = normalizeSunbirdGifRows(items.filter(item => received.senders.has(item?.memberId)));
        const candidates = gifs.filter(gif => gif.src);
        const isCurrent = () => current(selected);
        const recovery = selected.recovery;
        const observed = await reconcilePendingFavorites(selected.accountId, candidates, isCurrent, recovery?.needsRead);
        if (!isCurrent()) return pollDelay;
        if (recovery?.needsRead) {
            if (!observed) {
                recovery.readFailures = Math.min(recovery.readFailures + 1, 3);
                return Math.min(pollDelay * 2 ** recovery.readFailures, maxReadBackoff);
            }
            recovery.needsRead = false;
        }
        let added = 0;
        let unsupported = false;
        try {
            for (const gif of candidates) {
                if (!isCurrent()) break;
                const result = await addFavorite(selected, gif, isCurrent);
                if (result === "stale") break;
                if (result === "unsupported") { unsupported = true; break; }
                if (result === "added") added++;
                if (result === "added" || result === "already-present") selected.recovery = undefined;
            }
        } catch (error) {
            if (!(error instanceof UnconfirmedNativeFavorite) || !reader) throw error;
            if (!isCurrent()) return pollDelay;
            const writes = (selected.recovery?.writes ?? 0) + 1;
            const cooldown = pollDelay * 2 ** (writes - 1);
            nextWorkerTurn = Math.max(nextWorkerTurn, now() + cooldown);
            if (writes >= maxUnconfirmedWrites) throw error;
            selected.recovery = { writes, readFailures: 0, needsRead: true };
            if (writes === 1) notify(writeRecovery);
            return cooldown;
        } finally {
            if (added && current(selected)) {
                try { onAdded?.(added); } catch { }
            }
        }
        if (unsupported) finish(selected, unavailable);
        selected.offset = nextOffset ?? 0;
        selected.total = nextOffset === null ? undefined : total;
        return nextOffset === null ? pollDelay : nextPageDelay;
    }

    async function poll() {
        if (running) return;
        running = true;
        try {
            while (jobs.size) {
                const eligible = liveJobs();
                if (!eligible.length) break;
                const time = now();
                const selected = eligible.find(candidate => candidate.dueAt <= time);
                const nextTeamTurn = selected ? time : Math.min(...eligible.map(candidate => candidate.dueAt));
                const nextTurn = Math.max(nextTeamTurn, nextWorkerTurn);
                if (nextTurn > time) {
                    await wait(nextTurn - time);
                    continue;
                }
                if (!selected) break;
                try {
                    const milliseconds = await receivePage(selected);
                    if (current(selected)) {
                        selected.dueAt = now() + milliseconds;
                        jobs.delete(selected.teamId);
                        jobs.set(selected.teamId, selected);
                    }
                } catch (error) {
                    finish(selected, error instanceof ImportLedgerError ? error.message : writeUnconfirmed);
                } finally {
                    // Across all teams, reuse the existing delay between bounded pages.
                    nextWorkerTurn = Math.max(nextWorkerTurn, now() + nextPageDelay);
                }
            }
        } catch {
            const shouldReport = liveJobs().length > 0;
            jobs.clear();
            if (shouldReport) notify("L’ajout automatique aux favoris Discord a été arrêté.");
        } finally { running = false; }
    }

    function stop(teamId?: string) {
        if (teamId !== undefined && !jobs.delete(teamId)) return;
        if (teamId === undefined) jobs.clear();
        wake?.();
    }

    return {
        async addOne(selected: WriteScope, input: unknown) {
            if (!isCloudAccountId(selected.accountId) || !valid(selected)) return "stale";
            const [gif] = normalizeSunbirdGifRows([input]).gifs;
            if (!gif?.src) return "unsupported";
            return addFavorite(selected, gif, () => valid(selected), true);
        },
        pause(): PausedSunbirdGifImport[] {
            const selections = [...jobs.values()].map(({ accountId, teamId, viewerId, offset, total, remembered, recovery }) => ({
                accountId, teamId, viewerId, offset, total, ...(remembered && { remembered }), ...(recovery && { recovery: { ...recovery } })
            }));
            stop();
            return selections;
        },
        start(session: SunbirdNativeGifImportSession, paused?: PausedSunbirdGifImport) {
            if (!isCloudAccountId(session.accountId) || !identity(session.teamId, 22) || !identity(session.viewerId, 24)
                || !valid(session)) return false;
            liveJobs();
            if (jobs.has(session.teamId) || jobs.size >= maxTeams) return false;
            const cursor = paused && paused.accountId === session.accountId && paused.teamId === session.teamId && paused.viewerId === session.viewerId
                ? { offset: paused.offset, total: paused.total, recovery: paused.recovery && { ...paused.recovery } } : { offset: 0 };
            jobs.set(session.teamId, { ...session, ...cursor, dueAt: now(), readFailures: 0 });
            wake?.();
            void poll();
            return true;
        },
        stop,
        isEnabled(teamId?: string) {
            if (teamId === undefined) return [...jobs.values()].some(current);
            const selected = jobs.get(teamId);
            return Boolean(selected && current(selected));
        }
    };
}
