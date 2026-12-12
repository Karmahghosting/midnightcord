/*
 * Account-scoped Teams GIF choices authenticated by the active Cloud session.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isCloudAccountId } from "./cloud-remembered.mjs";

const storagePrefix = "gifTeamsCloudConsent.v1.";
const publicationStoragePrefix = "gifTeamsPublicationConsent.v1.";
const maxPublicationReceipts = 10;

export const sunbirdGifTeamsScopes = [
    { scope: "read", prefix: "mct-link.", label: "Consulter mes teams et leurs GIF" },
    { scope: "membership", prefix: "mct-team.", label: "Aussi créer ou rejoindre des teams" },
    { scope: "invitations", prefix: "mct-host.", label: "Aussi gérer les invitations" },
    { scope: "sharing", prefix: "mct-gifs.", label: "Aussi modifier mes partages GIF" },
    { scope: "management", prefix: "mct-mgmt.", label: "Gérer les membres et les teams" }
] as const;

export type SunbirdGifTeamsScope = typeof sunbirdGifTeamsScopes[number];

export interface SunbirdGifTeamsCloudSession {
    readonly accountId?: string;
    authorization(): string | null;
    signConsent(scope: SunbirdGifTeamsScope["scope"]): string | null;
    signPublication?(record: SunbirdGifPublicationReceipt): string | null;
    persistent: boolean;
}

export interface SunbirdGifTeamsCloudAccess {
    get(accountId: string): SunbirdGifTeamsCloudSession | undefined;
    onSession(listener: (accountId: string) => void): () => void;
    onSessionEnd?(listener: (accountId: string) => void): () => void;
    onPublicationRevoked?(listener: (accountId: string) => void): () => void;
}

interface Receipt { scope: SunbirdGifTeamsScope["scope"]; proof: string; }

export interface SunbirdGifPublicationReceipt {
    teamId: string;
    folderId: string | null;
    scope: "sharing" | "management";
    revision: number;
    digest: string;
    pendingDigest?: string;
}

interface StoredPublication { record: SunbirdGifPublicationReceipt; proof: string; }

export interface SunbirdGifTeamsConsentStorage {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    delete(key: string): void;
}

function isProof(value: unknown): value is string {
    return typeof value === "string" && value.length === 43 && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

function equalProofs(first: string, second: string) {
    let difference = 0;
    for (let index = 0; index < first.length; index++) difference |= first.charCodeAt(index) ^ second.charCodeAt(index);
    return difference === 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTeamId(value: unknown): value is string {
    return typeof value === "string" && value.length === 22 && !/[^A-Za-z0-9_-]/.test(value);
}

function isFolderId(value: unknown): value is string {
    if (typeof value !== "string") return false;
    if (value.startsWith("l")) return isProof(value.slice(1));
    return /^f[1-9]\d{0,15}(?![\s\S])/.test(value) && Number.isSafeInteger(Number(value.slice(1)));
}

export function parseSunbirdGifPublicationReceipt(value: unknown): SunbirdGifPublicationReceipt | undefined {
    const fields = ["teamId", "folderId", "scope", "revision", "digest"];
    if (!isRecord(value) || !fields.every(field => Object.hasOwn(value, field))) return;
    const pending = Object.hasOwn(value, "pendingDigest");
    if (Object.keys(value).length !== fields.length + Number(pending)) return;
    const { teamId, folderId, scope, revision, digest, pendingDigest } = value;
    if (!isTeamId(teamId) || (folderId !== null && !isFolderId(folderId)) || (scope !== "sharing" && scope !== "management")
        || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 || !isProof(digest)) return;
    if (pending) {
        if (revision >= Number.MAX_SAFE_INTEGER || !isProof(pendingDigest) || pendingDigest === digest) return;
        return { teamId, folderId, scope, revision, digest, pendingDigest };
    }
    return { teamId, folderId, scope, revision, digest };
}

function publicationSigner(accountId: string, cloud: SunbirdGifTeamsCloudSession) {
    if (!isCloudAccountId(accountId) || cloud.accountId !== accountId || !cloud.persistent || typeof cloud.signPublication !== "function") return;
    return cloud.signPublication.bind(cloud);
}

type PublicationSigner = NonNullable<ReturnType<typeof publicationSigner>>;

function verifiedPublications(stored: unknown, sign: PublicationSigner) {
    if (!Array.isArray(stored) || stored.length > maxPublicationReceipts) return [];
    const verified: StoredPublication[] = [];
    const duplicateTeams = new Set<string>();
    const teams = new Set<string>();
    for (const value of stored) {
        if (!isRecord(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, "record")
            || !Object.hasOwn(value, "proof") || !isProof(value.proof)) continue;
        const record = parseSunbirdGifPublicationReceipt(value.record);
        if (!record) continue;
        const expected = sign(record);
        if (!isProof(expected) || !equalProofs(expected, value.proof)) continue;
        if (teams.has(record.teamId)) duplicateTeams.add(record.teamId);
        teams.add(record.teamId);
        verified.push({ record, proof: value.proof });
    }
    return verified.filter(({ record }) => !duplicateTeams.has(record.teamId));
}

function validPublicationTransition(previous: SunbirdGifPublicationReceipt, next: SunbirdGifPublicationReceipt) {
    if (previous.teamId !== next.teamId || previous.folderId !== next.folderId || previous.scope !== next.scope) return false;
    if (previous.pendingDigest) {
        return next.pendingDigest === undefined && ((next.revision === previous.revision && next.digest === previous.digest)
            || (next.revision === previous.revision + 1 && next.digest === previous.pendingDigest));
    }
    return next.pendingDigest !== undefined && next.revision === previous.revision && next.digest === previous.digest;
}

export function sameSunbirdGifPublication(first: SunbirdGifPublicationReceipt, second: SunbirdGifPublicationReceipt) {
    return first.teamId === second.teamId && first.folderId === second.folderId && first.scope === second.scope
        && first.revision === second.revision && first.digest === second.digest && first.pendingDigest === second.pendingDigest;
}

export function createSunbirdGifPublicationConsent(storage: Partial<SunbirdGifTeamsConsentStorage> | undefined) {
    if (typeof storage?.get !== "function" || typeof storage.set !== "function" || typeof storage.delete !== "function") return;
    const get = storage.get.bind(storage);
    const set = storage.set.bind(storage);
    const remove = storage.delete.bind(storage);
    return {
        readAll(accountId: string, cloud: SunbirdGifTeamsCloudSession): SunbirdGifPublicationReceipt[] {
            const sign = publicationSigner(accountId, cloud);
            return sign ? verifiedPublications(get(publicationStoragePrefix + accountId), sign).map(({ record }) => record) : [];
        },
        remember(accountId: string, cloud: SunbirdGifTeamsCloudSession, receipt: SunbirdGifPublicationReceipt) {
            const sign = publicationSigner(accountId, cloud);
            const record = parseSunbirdGifPublicationReceipt(receipt);
            if (!sign || !record || record.pendingDigest) return false;
            const key = publicationStoragePrefix + accountId;
            const stored = get(key);
            if (stored !== undefined && (!Array.isArray(stored) || stored.length > maxPublicationReceipts)) return false;
            const entries = verifiedPublications(stored, sign);
            const previous = entries.find(entry => entry.record.teamId === record.teamId);
            if (previous ? previous.record.pendingDigest || previous.record.revision > record.revision : entries.length >= maxPublicationReceipts) return false;
            const proof = sign(record);
            if (!isProof(proof)) return false;
            if (previous && equalProofs(previous.proof, proof)) return true;
            set(key, [...entries.filter(entry => entry.record.teamId !== record.teamId), { record, proof }]);
            return true;
        },
        replace(accountId: string, cloud: SunbirdGifTeamsCloudSession, expected: SunbirdGifPublicationReceipt, replacement: SunbirdGifPublicationReceipt | null) {
            const sign = publicationSigner(accountId, cloud);
            const previous = parseSunbirdGifPublicationReceipt(expected);
            const next = replacement === null ? undefined : parseSunbirdGifPublicationReceipt(replacement);
            if (!sign || !previous || (replacement !== null && (!next || !validPublicationTransition(previous, next)))) return false;
            const previousProof = sign(previous);
            const nextProof = next && sign(next);
            if (!isProof(previousProof) || (next && (!isProof(nextProof) || equalProofs(previousProof, nextProof)))) return false;
            const key = publicationStoragePrefix + accountId;
            const entries = verifiedPublications(get(key), sign);
            const current = entries.find(entry => entry.record.teamId === previous.teamId);
            if (current && next && isProof(nextProof) && equalProofs(current.proof, nextProof)
                && sameSunbirdGifPublication(current.record, next)) return true;
            if (!current || !equalProofs(current.proof, previousProof) || !sameSunbirdGifPublication(current.record, previous)) return false;
            const remaining = entries.filter(entry => entry.record.teamId !== previous.teamId);
            if (next && isProof(nextProof)) remaining.push({ record: next, proof: nextProof });
            if (remaining.length) set(key, remaining);
            else remove(key);
            const confirmed = verifiedPublications(get(key), sign).find(entry => entry.record.teamId === previous.teamId);
            return next && isProof(nextProof)
                ? Boolean(confirmed && equalProofs(confirmed.proof, nextProof) && sameSunbirdGifPublication(confirmed.record, next))
                : !confirmed;
        },
        forget(accountId: string, teamId?: string) {
            if (!isCloudAccountId(accountId) || (teamId !== undefined && !isTeamId(teamId))) return;
            const key = publicationStoragePrefix + accountId;
            const stored = get(key);
            if (teamId === undefined) {
                if (stored !== undefined) remove(key);
                return;
            }
            if (!Array.isArray(stored) || stored.length > maxPublicationReceipts) return;
            const remaining = stored.filter(entry => !isRecord(entry) || !isRecord(entry.record) || entry.record.teamId !== teamId);
            if (remaining.length === stored.length) return;
            if (remaining.length) set(key, remaining);
            else remove(key);
        }
    };
}

export function createSunbirdGifTeamsConsent(storage: Partial<SunbirdGifTeamsConsentStorage> | undefined) {
    if (typeof storage?.get !== "function" || typeof storage.set !== "function" || typeof storage.delete !== "function") return;
    const get = storage.get.bind(storage);
    const set = storage.set.bind(storage);
    const remove = storage.delete.bind(storage);
    return {
        read(accountId: string, cloud: SunbirdGifTeamsCloudSession) {
            if (!cloud.persistent || !isCloudAccountId(accountId)) return;
            const value = get(storagePrefix + accountId);
            if (!value || typeof value !== "object" || !("scope" in value) || !("proof" in value) || !isProof(value.proof)) return;
            const scope = sunbirdGifTeamsScopes.find(choice => choice.scope === value.scope);
            if (!scope) return;
            const proof = cloud.signConsent(scope.scope);
            return isProof(proof) && equalProofs(proof, value.proof) ? scope : undefined;
        },
        remember(accountId: string, cloud: SunbirdGifTeamsCloudSession, scope: SunbirdGifTeamsScope) {
            if (!cloud.persistent || !isCloudAccountId(accountId)) return false;
            const proof = cloud.signConsent(scope.scope);
            if (!isProof(proof)) return false;
            set(storagePrefix + accountId, { scope: scope.scope, proof });
            return true;
        },
        forget(accountId: string) {
            if (isCloudAccountId(accountId) && get(storagePrefix + accountId) !== undefined) remove(storagePrefix + accountId);
        }
    };
}
