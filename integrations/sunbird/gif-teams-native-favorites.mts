/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { GifInput } from "../../src/midnightcordplugins/gifTeams/types.js";
import { checksumSunbirdBytes } from "./cloud-crypto.mjs";
import { maxSunbirdGifSelectionLength, maxSunbirdGifShareItems, normalizeSunbirdGifRows } from "./gif-folder-import.mjs";
import { SunbirdGifTeamsError, type SunbirdOwnGifSharing } from "./gif-teams-client.mjs";

export interface SunbirdNativeGifReader {
    me(): Promise<{ id: string; } | null>;
    favoriteGifs(accountId: string): Promise<readonly unknown[] | null>;
}

export interface SunbirdGifReadHost {
    me?(): Promise<{ id: string; } | null>;
    favoriteGifs?(): Promise<readonly unknown[]>;
    foregroundUser?(): string | null;
    favoriteGifsForAccount?(accountId: string): Promise<readonly unknown[] | null>;
}

export function sunbirdNativeGifReader(discord: SunbirdGifReadHost | undefined): SunbirdNativeGifReader | undefined {
    if (typeof discord?.foregroundUser === "function") {
        if (typeof discord.favoriteGifsForAccount !== "function") return;
        const foregroundUser = discord.foregroundUser.bind(discord);
        return {
            async me() {
                const id = foregroundUser();
                return id ? { id } : null;
            },
            favoriteGifs: discord.favoriteGifsForAccount.bind(discord)
        };
    }
    if (typeof discord?.me === "function" && typeof discord.favoriteGifs === "function") {
        return { me: discord.me.bind(discord), favoriteGifs: discord.favoriteGifs.bind(discord) };
    }
}

interface Share {
    accountId: string;
    teamId: string;
    folderId?: string;
    displayName: string;
    revision: number;
    select?(favorites: readonly GifInput[]): GifInput[];
    onBeforeUpdate?(previous: { revision: number; digest: string; }, pendingDigest: string): boolean;
    onConfirmed?(publication: { revision: number; digest: string; }): boolean | void;
    onStopped?(): void;
    valid(): boolean;
}

interface Favorites {
    gifs: GifInput[];
    digest: string;
}

type AutomaticFilter = (accountId: string, gifs: readonly GifInput[]) => GifInput[];

interface Job extends Share {
    digest: string;
    capacityWarned?: boolean;
    journalWarned?: boolean;
    unconfirmed?: { digest: string; mode: SunbirdOwnGifSharing["mode"]; };
}

const pollInterval = 60_000;
export const maxSunbirdNativeFavoriteRows = 5_000;

export class SunbirdNativeGifError extends Error { }
class SunbirdNativeGifCapacityError extends SunbirdNativeGifError { }

export async function readSunbirdNativeGifRows(reader: SunbirdNativeGifReader, accountId: string, valid: () => boolean, maxRows: number) {
    if (!valid() || (await reader.me())?.id !== accountId || !valid()) return;
    let rows: readonly unknown[] | null;
    try { rows = await reader.favoriteGifs(accountId); }
    catch { throw new SunbirdNativeGifError("La lecture des favoris Discord a échoué. Le partage précédent est conservé."); }
    if (!valid() || (await reader.me())?.id !== accountId || !valid()) return;
    if (rows === null) return;
    if (!Array.isArray(rows)) throw new SunbirdNativeGifError("Discord n’a pas renvoyé la liste des favoris.");
    if (rows.length > maxRows) throw new SunbirdNativeGifError(`La liste dépasse la limite de ${maxRows} GIF.`);
    const result = normalizeSunbirdGifRows(rows);
    if (rows.length && !result.gifs.length) throw new SunbirdNativeGifError("La liste contient uniquement des liens non partageables.");
    return { ...result, rowCount: rows.length };
}

type NativeRows = NonNullable<Awaited<ReturnType<typeof readSunbirdNativeGifRows>>>;

function hashSelection(serialized: string) {
    // The normalized URLs and numeric metadata serialize to ASCII.
    return checksumSunbirdBytes(Uint8Array.from(serialized, letter => letter.charCodeAt(0)));
}

const emptySelectionDigest = hashSelection("[]");
const publicationConflict = "Publication automatique arrêtée. Votre partage a été modifié ailleurs.";
const publicationUnconfirmed = "Publication automatique arrêtée. Vérifiez le dernier partage dans la team.";

function publicationMode(share: Share, digest: string): SunbirdOwnGifSharing["mode"] {
    if (!share.select) return "auto";
    return digest === emptySelectionDigest ? "off" : "manual";
}

function retryableSharingError(error: unknown) {
    return error instanceof SunbirdGifTeamsError
        && (error.code === "unavailable" || error.code === "invalid_response" || error.code === "rate_limited" || error.code === "credential_changed");
}

function prepareSelection(rows: NativeRows, share: Share, filterAutomatic?: AutomaticFilter): Favorites {
    const gifs = share.select ? share.select(rows.gifs) : filterAutomatic?.(share.accountId, rows.gifs) ?? rows.gifs;
    const count = share.select ? gifs.length : rows.rowCount - (rows.gifs.length - gifs.length);
    if (count > maxSunbirdGifShareItems) {
        throw new SunbirdNativeGifCapacityError("La sélection dépasse la limite de 1 000 GIF par team.");
    }
    const serialized = JSON.stringify(gifs);
    if (serialized.length > maxSunbirdGifSelectionLength) throw new SunbirdNativeGifCapacityError("La sélection dépasse la taille maximale d’un partage Teams GIF.");
    return { gifs, digest: hashSelection(serialized) };
}

export function createSunbirdNativeGifSharing(
    reader: SunbirdNativeGifReader,
    sleep: (delay: number) => Promise<void>,
    replace: (teamId: string, gifs: GifInput[], revision: number, displayName: string, mode: "manual" | "auto") => Promise<{ count: number; revision: number; }>,
    isBusy: () => boolean,
    report: (message: string) => void,
    filterAutomatic?: AutomaticFilter,
    readOwnSharing?: (teamId: string) => Promise<SunbirdOwnGifSharing>
) {
    const jobs = new Map<string, Job>();
    let running = false;
    let readFailed = false;

    function publish(share: Share, gifs: GifInput[]) {
        // Classic interprets auto as the full library. A folder always stays a selection on the server.
        return replace(share.teamId, gifs, share.revision, share.displayName, share.select ? "manual" : "auto");
    }

    function current(job: Job) {
        if (jobs.get(job.teamId) !== job) return false;
        if (job.valid()) return true;
        jobs.delete(job.teamId);
        return false;
    }

    function remember(job: Job, revision: number, digest: string) {
        if (job.onConfirmed?.({ revision, digest }) === false) return false;
        job.revision = revision;
        job.digest = digest;
        return true;
    }

    function finish(job: Job, message: string) {
        jobs.delete(job.teamId);
        job.onStopped?.();
        report(message);
    }

    async function reconcileUnconfirmed(job: Job) {
        const pending = job.unconfirmed;
        if (!pending || !readOwnSharing) return true;
        try {
            const snapshot = await readOwnSharing(job.teamId);
            if (isBusy() || !current(job)) return false;
            if (snapshot.teamId !== job.teamId || snapshot.skipped !== 0) {
                finish(job, publicationUnconfirmed);
                return false;
            }
            const digest = hashSelection(JSON.stringify(snapshot.gifs));
            if (snapshot.revision === job.revision + 1 && snapshot.mode === pending.mode && digest === pending.digest) {
                if (!remember(job, snapshot.revision, digest)) return false;
            } else if (snapshot.revision !== job.revision || snapshot.mode !== publicationMode(job, job.digest) || digest !== job.digest) {
                finish(job, publicationConflict);
                return false;
            } else if (job.onBeforeUpdate && !remember(job, snapshot.revision, digest)) {
                return false;
            }
            job.unconfirmed = undefined;
            return true;
        } catch (error) {
            if (!isBusy() && current(job) && !retryableSharingError(error)) finish(job, publicationUnconfirmed);
            return false;
        }
    }

    async function refresh() {
        if (isBusy()) return;
        const snapshot = [...jobs.values()].filter(current);
        if (!snapshot.length) return;
        const { accountId } = snapshot[0];
        const selected = snapshot.filter(job => job.accountId === accountId);
        const valid = () => !isBusy() && selected.some(current);
        const rowLimit = filterAutomatic || selected.some(job => job.select) ? maxSunbirdNativeFavoriteRows : maxSunbirdGifShareItems;
        let rows: NativeRows | undefined;
        try {
            rows = await readSunbirdNativeGifRows(reader, accountId, valid, rowLimit);
        } catch (error) {
            if (!readFailed && valid()) {
                readFailed = true;
                report(error instanceof SunbirdNativeGifError ? error.message : "Impossible de vérifier le compte Discord actif.");
            }
            return;
        }
        if (!rows) return;
        readFailed = false;
        for (const job of selected) {
            if (isBusy() || !current(job)) continue;
            if (job.unconfirmed && !await reconcileUnconfirmed(job)) continue;
            if (isBusy() || !current(job)) continue;
            let favorites: Favorites;
            try {
                favorites = prepareSelection(rows, job, filterAutomatic);
                job.capacityWarned = false;
            } catch (error) {
                if (error instanceof SunbirdNativeGifCapacityError) {
                    if (!job.capacityWarned) report(error.message);
                    job.capacityWarned = true;
                } else {
                    finish(job, error instanceof SunbirdNativeGifError ? error.message : "Publication automatique du dossier arrêtée.");
                }
                continue;
            }
            if (!current(job) || job.digest === favorites.digest) continue;
            const pending = { digest: favorites.digest, mode: publicationMode(job, favorites.digest) };
            try {
                if (job.onBeforeUpdate?.({ revision: job.revision, digest: job.digest }, pending.digest) === false) {
                    if (!job.journalWarned) report("Publication en pause. L’état de reprise de ce partage n’a pas pu être enregistré.");
                    job.journalWarned = true;
                    continue;
                }
                job.journalWarned = false;
                if (job.onBeforeUpdate) job.unconfirmed = pending;
                if (isBusy() || !current(job)) continue;
                const updated = await publish(job, favorites.gifs);
                if (!current(job)) continue;
                if (remember(job, updated.revision, favorites.digest)) job.unconfirmed = undefined;
            } catch (error) {
                if (!current(job)) continue;
                if (readOwnSharing && retryableSharingError(error)) {
                    job.unconfirmed = pending;
                    continue;
                }
                finish(job, error instanceof SunbirdGifTeamsError && error.code === "sharing_conflict"
                    ? publicationConflict : publicationUnconfirmed);
            }
        }
    }

    async function poll() {
        running = true;
        try {
            while (jobs.size) {
                await sleep(pollInterval);
                await refresh();
            }
        } catch {
            if (jobs.size) report("Publication automatique des favoris arrêtée.");
            jobs.clear();
        } finally {
            running = false;
        }
    }

    return {
        has(teamId: string) { return jobs.has(teamId); },
        stop(teamId: string) { jobs.delete(teamId); },
        folderTeams(accountId: string, folderId: string) {
            return [...jobs.values()].filter(job => job.accountId === accountId && job.folderId === folderId).map(job => job.teamId);
        },
        stopFolder(accountId: string, folderId: string) {
            for (const [teamId, job] of jobs) {
                if (job.accountId === accountId && job.folderId === folderId) jobs.delete(teamId);
            }
        },
        clear() {
            jobs.clear();
            readFailed = false;
        },
        restore(share: Share, digest: string, pendingDigest?: string) {
            if (!share.valid() || jobs.has(share.teamId)) return;
            if (pendingDigest && !readOwnSharing) return;
            const unconfirmed = pendingDigest ? { digest: pendingDigest, mode: publicationMode(share, pendingDigest) } : undefined;
            jobs.set(share.teamId, { ...share, digest, unconfirmed });
            if (!running) void poll();
        },
        async start(share: Share, valid: () => boolean) {
            const check = () => valid() && share.valid();
            const rows = await readSunbirdNativeGifRows(reader, share.accountId, check,
                share.select || filterAutomatic ? maxSunbirdNativeFavoriteRows : maxSunbirdGifShareItems);
            if (!rows || !check()) return;
            const favorites = prepareSelection(rows, share, filterAutomatic);
            if (share.select && !favorites.gifs.length) {
                throw new SunbirdNativeGifError("Ce dossier ne contient aucun favori Discord partageable.");
            }
            if (!check()) return;
            const updated = await publish(share, favorites.gifs);
            if (!share.valid()) return;
            const job = { ...share, digest: favorites.digest };
            if (!remember(job, updated.revision, favorites.digest)) return;
            jobs.set(share.teamId, job);
            if (!running) void poll();
            return updated.count;
        }
    };
}
