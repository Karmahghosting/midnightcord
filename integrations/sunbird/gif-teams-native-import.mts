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
    // One result per submitted GIF, in the same order. Only automatic imports use this capability.
    addManyForForeground?(accountId: string, gifs: GifInput[]): Promise<readonly AddFavoriteResult[]>;
    cancelPendingForForeground?(accountId: string): void;
}

interface Storage {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
}

type Receipt = "reserved" | "added" | "seen";
type Reservation = { id: string; gif: GifInput; previous?: Exclude<Receipt, "reserved">; };
const maxReceipts = 5_000;
// Matches the account membership bound enforced by the Teams service.
const maxTeams = 10;
const maxTeamSize = 25_000;
const pageSize = 12;
const nextPageDelay = 5_000;
const automaticWriteDelay = 30_000;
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
        reserve(accountId: string, gifs: readonly GifInput[], limit: number, manual: boolean) {
            const entries = read(accountId);
            const batch: Reservation[] = [];
            let more = false;
            for (const gif of gifs) {
                const id = digest(gif.url);
                const previous = entries.get(id);
                if (active.has(accountId + ":" + id) || previous === "reserved" || (previous && !manual)) continue;
                if (batch.length === limit) { more = true; break; }
                if (!previous && entries.size >= maxReceipts) throw new ImportLedgerError("L’historique local des GIF reçus a atteint sa limite.");
                entries.set(id, "reserved");
                batch.push({ id, gif, previous });
            }
            if (batch.length) {
                // Reserve the entire request in one verified write before handing it to the SDK.
                for (const receipt of batch) active.set(accountId + ":" + receipt.id, receipt);
                try { write(accountId, entries, batch.map(receipt => receipt.id)); }
                catch (error) {
                    for (const receipt of batch) active.delete(accountId + ":" + receipt.id);
                    throw error;
                }
            }
            return { batch, more };
        },
        confirm(accountId: string, batch: readonly Reservation[], results: readonly (AddFavoriteResult | undefined)[]) {
            const entries = read(accountId);
            const changed: string[] = [];
            for (const [index, receipt] of batch.entries()) {
                const { id, previous } = receipt;
                const result = results[index];
                if (!result || active.get(accountId + ":" + id) !== receipt || entries.get(id) !== "reserved") continue;
                const status = result === "added" || previous === "added" ? "added" : result === "already-present" ? "seen" : previous;
                if (status) entries.set(id, status);
                else entries.delete(id);
                changed.push(id);
            }
            if (changed.length) write(accountId, entries, changed);
        },
        release(accountId: string, batch: readonly Reservation[]) {
            for (const receipt of batch) {
                const activeKey = accountId + ":" + receipt.id;
                if (active.get(activeKey) === receipt) active.delete(activeKey);
            }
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
    currentView?(): number;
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
type WriteStatus = AddFavoriteResult | "reserved" | "stale" | "unconfirmed";

export function createSunbirdNativeGifImport({ writer, reader, ledger, currentAccount, currentView, sleep, now = Date.now, report, onAdded }: ImportOptions) {
    if (typeof writer?.addForForeground !== "function" || !ledger || typeof sleep !== "function") return;
    const add = writer.addForForeground.bind(writer);
    const addMany = typeof writer.addManyForForeground === "function" ? writer.addManyForForeground.bind(writer) : undefined;
    const cancel = typeof writer.cancelPendingForForeground === "function" ? writer.cancelPendingForForeground.bind(writer) : undefined;
    const inFlight = new Set<{ scope: WriteScope; cancelled: boolean; }>();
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

    function cancelPending(scope?: WriteScope) {
        if (!cancel) return;
        const accounts = new Set<string>();
        for (const request of inFlight) {
            if (!request.cancelled && (!scope || request.scope === scope)) accounts.add(request.scope.accountId);
        }
        for (const accountId of accounts) {
            // The SDK invalidates pending writes for this plugin and account, even after a switch.
            for (const request of inFlight) if (request.scope.accountId === accountId) request.cancelled = true;
            try { cancel(accountId); } catch { }
        }
    }

    async function addFavorites(selected: WriteScope, gifs: readonly GifInput[], isCurrent: () => boolean, manual = false) {
        const outcome = (status: WriteStatus, added = 0, more = false) => ({ status, added, more });
        if (!isCurrent() || !gifs.length) return outcome("stale");
        const { accountId } = selected;
        const group = manual ? undefined : addMany;
        const { batch, more } = receipts.reserve(accountId, gifs, group ? pageSize : 1, manual);
        if (!batch.length) {
            if (!manual) return outcome("reserved");
            const observed = await reconcilePendingFavorites(accountId, gifs, isCurrent);
            if (!isCurrent()) return outcome("stale");
            return outcome(observed?.has(gifs[0].url) ? "already-present" : "reserved");
        }
        try {
            if (!isCurrent()) {
                // Nothing reached the native writer, so these receipts may be retried.
                receipts.confirm(accountId, batch, batch.map(() => "unsupported"));
                return outcome("stale");
            }
            const request = { scope: selected, cancelled: false };
            const submitted = batch.map(receipt => receipt.gif);
            let reply: unknown;
            inFlight.add(request);
            try { reply = group ? await group(accountId, submitted) : [await add(accountId, submitted[0])]; }
            catch { }
            finally {
                inFlight.delete(request);
                if (!manual) nextWorkerTurn = Math.max(nextWorkerTurn, now() + automaticWriteDelay);
            }
            const stillCurrent = isCurrent() && !request.cancelled;
            if (request.cancelled || (!stillCurrent && !maySettleReceipt(selected))) return outcome("stale");
            // A length mismatch makes the entire positional mapping uncertain. Never fall back to another write.
            const results = batch.map((_, index): AddFavoriteResult | undefined => {
                if (!Array.isArray(reply) || reply.length !== batch.length) return;
                const result = reply[index];
                if (result === "added" || result === "already-present" || result === "unsupported") return result;
            });
            receipts.confirm(accountId, batch, results);
            if (!stillCurrent || !isCurrent()) return outcome("stale");
            const added = results.filter(result => result === "added").length;
            if (results.includes(undefined)) {
                // Only positive evidence can settle uncertain receipts. One snapshot suffices for the whole page.
                const observed = await readFavorites(accountId, isCurrent);
                if (!isCurrent()) return outcome("stale");
                const urls = new Set(observed?.gifs.map(item => item.url));
                const recovered = batch.map((receipt, index) =>
                    !results[index] && urls.has(receipt.gif.url) ? "added" as const : undefined);
                receipts.confirm(accountId, batch, recovered);
                if (results.some((result, index) => !result && !recovered[index])) return outcome("unconfirmed", added);
            }
            if (results.every(result => result === "unsupported")) return outcome("unsupported");
            return outcome(added ? "added" : "already-present", added, more);
        } finally {
            receipts.release(accountId, batch);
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

    async function readPage(selected: Job, isCurrent: () => boolean) {
        const team = await selected.getTeam();
        if (!isCurrent()) return;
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
        if (isCurrent()) return { page, senders };
    }

    async function receivePage(selected: Job) {
        const view = currentView?.();
        const isCurrent = () => current(selected) && currentView?.() === view;
        let received;
        try {
            received = await readPage(selected, isCurrent);
        } catch (error) {
            if (!isCurrent()) return pollDelay;
            if (!(error instanceof SunbirdGifTeamsError) || (error.code !== "unavailable" && error.code !== "rate_limited")) throw error;
            if (error.code === "rate_limited") nextWorkerTurn = Math.max(nextWorkerTurn, now() + pollDelay);
            selected.readFailures = Math.min(selected.readFailures + 1, 4);
            if (selected.readFailures === 1) notify("La lecture des GIF reçus reprendra automatiquement.");
            return Math.min(pollDelay * 2 ** (selected.readFailures - 1), maxReadBackoff);
        }
        if (!received || !isCurrent()) return pollDelay;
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
        const candidates = gifs.filter(gif => gif.src && (!addMany || (gif.width > 0 && gif.height > 0)));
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
        const result = candidates.length ? await addFavorites(selected, candidates, isCurrent) : undefined;
        if (!isCurrent() || result?.status === "stale") return pollDelay;
        if (result?.added) {
            try { onAdded?.(result.added); } catch { }
        }
        if (result?.status === "unconfirmed") {
            if (!reader) throw new UnconfirmedNativeFavorite();
            const writes = (selected.recovery?.writes ?? 0) + 1;
            const cooldown = pollDelay * 2 ** (writes - 1);
            nextWorkerTurn = Math.max(nextWorkerTurn, now() + cooldown);
            if (writes >= maxUnconfirmedWrites) throw new UnconfirmedNativeFavorite();
            selected.recovery = { writes, readFailures: 0, needsRead: true };
            if (writes === 1) notify(writeRecovery);
            return cooldown;
        }
        if (result?.status === "added" || result?.status === "already-present") selected.recovery = undefined;
        if (result?.status === "unsupported" && !addMany) finish(selected, unavailable);
        // A legacy writer can submit only one GIF per turn. Revalidate this page before continuing.
        if (result?.more) return automaticWriteDelay;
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
        const selected = teamId === undefined ? undefined : jobs.get(teamId);
        if (teamId !== undefined && !selected) return;
        if (selected) jobs.delete(selected.teamId);
        else jobs.clear();
        cancelPending(selected);
        wake?.();
    }

    return {
        async addOne(selected: WriteScope, input: unknown) {
            if (!isCloudAccountId(selected.accountId) || !valid(selected)) return "stale";
            const [gif] = normalizeSunbirdGifRows([input]).gifs;
            if (!gif?.src) return "unsupported";
            const result = await addFavorites(selected, [gif], () => valid(selected), true);
            if (result.status === "unconfirmed") throw new UnconfirmedNativeFavorite();
            return result.status;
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
            // Let the consent handler open its confirmed view before capturing the page generation.
            void Promise.resolve().then(poll);
            return true;
        },
        cancelPending,
        stop,
        isEnabled(teamId?: string) {
            if (teamId === undefined) return [...jobs.values()].some(current);
            const selected = jobs.get(teamId);
            return Boolean(selected && current(selected));
        }
    };
}
