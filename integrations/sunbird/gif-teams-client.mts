/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { GifInput, GifPage, Invite, TeamDetail, TeamSummary, TeamsResponse } from "../../src/midnightcordplugins/gifTeams/types.js";
import { decodeSunbirdCloudText } from "./cloud-crypto.mjs";
import { maxSunbirdGifSelectionLength, normalizeSunbirdGifRows } from "./gif-folder-import.mjs";

const endpoint = "https://api.midnightcord.fr/v1/cloud/gif-teams";
const maxTeams = 10;
const maxMembers = 25;
const maxMemberGifs = 1_000;
const maxTeamGifs = maxMembers * maxMemberGifs;
const maxPageSize = 100;
const maxResponseLength = 1_048_576;
const maxSharingResponseLength = 3 * maxResponseLength;
const maxSelectionBytes = 256 * 1024;
const previewHosts = new Set(["media.tenor.com", "c.tenor.com", "giphy.com", "cdn.discordapp.com", "media.discordapp.net", "i.imgur.com", "gif.fxtwitter.com"]);

type HostFetch = (url: string, init: { method: "GET" | "POST" | "PUT" | "DELETE"; headers: Record<string, string>; body?: string; }) => Promise<{
    status: number;
    ok: boolean;
    text(): string;
}>;

interface PageOptions {
    offset?: number;
    limit?: number;
    memberId?: string;
}

export interface SunbirdOwnGifSharing {
    readonly teamId: string;
    readonly mode: "auto" | "manual" | "off";
    readonly revision: number;
    readonly gifs: readonly Readonly<GifInput>[];
    readonly skipped: number;
}

const errorMessages = {
    credential_required: "Associez votre espace Teams GIF pour continuer.",
    credential_changed: "L’identité Teams GIF a changé. Relancez la demande.",
    invalid_request: "Cette team ou cette page de GIF n’est pas valide.",
    unauthorized: "Cette identité Teams GIF n’est plus autorisée.",
    not_found: "Cette team ou ce membre n’est plus accessible.",
    rate_limited: "Trop de demandes. Patientez avant de réessayer.",
    membership_required: "Associez un code autorisant la création et l’ajout aux teams.",
    membership_conflict: "Cette action n’a pas pu aboutir. Vérifiez la liste des teams et les places disponibles.",
    invitations_required: "Associez un code autorisant la gestion des invitations.",
    invitation_forbidden: "Seul le propriétaire de la team peut gérer ses invitations.",
    sharing_required: "Associez un code autorisant le partage de GIF.",
    sharing_conflict: "Votre partage a changé sur un autre appareil. Ouvrez à nouveau le partage avant de le modifier.",
    management_required: "Associez un code autorisant la gestion des teams.",
    management_forbidden: "Votre rôle actuel dans la team ne permet pas cette action.",
    unavailable: "Le service Teams GIF est momentanément indisponible.",
    invalid_response: "Le service Teams GIF a renvoyé une réponse invalide."
};

export function readSunbirdGifTeamsText(value: unknown, maxLength: number) {
    const cleaned = typeof value === "string" ? value.trim().normalize("NFC") : "";
    if (!cleaned || cleaned.length > maxLength || /[\u0000-\u001f\u007f]/.test(cleaned)) throw new SunbirdGifTeamsError("invalid_request");
    return cleaned;
}

export function readSunbirdGifTeamInvitation(code: unknown) {
    const match = typeof code === "string" && /^mgt1\.([A-Za-z0-9_-]{22})\.[A-Za-z0-9_-]{43}$/.exec(code);
    if (!match || match[0] !== code) throw new SunbirdGifTeamsError("invalid_request");
    return { code: match[0], teamId: match[1] };
}

export class SunbirdGifTeamsError extends Error {
    constructor(public readonly code: keyof typeof errorMessages) {
        super(errorMessages[code]);
        this.name = "SunbirdGifTeamsError";
    }
}

export function sunbirdGifTeamsAccess(credential: string | null | undefined) {
    return Number(/^mct([1-5])\.[A-Za-z0-9_-]{43}$/.exec(credential ?? "")?.[1] ?? 0);
}

function isId(value: unknown, length: number): value is string {
    return typeof value === "string" && value.length === length && !/[^A-Za-z0-9_-]/.test(value);
}

function isBoundedInteger(value: unknown, min: number, max: number): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function requireResponse(condition: unknown): asserts condition {
    if (!condition) throw new SunbirdGifTeamsError("invalid_response");
}

function object(value: unknown): Record<string, unknown> {
    requireResponse(value !== null && typeof value === "object" && !Array.isArray(value));
    return value as Record<string, unknown>;
}

function array(value: unknown, maxLength: number): unknown[] {
    requireResponse(Array.isArray(value) && value.length <= maxLength);
    return value;
}

function text(value: unknown, maxLength: number, minLength = 1): string {
    requireResponse(typeof value === "string" && value.length >= minLength && value.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(value));
    return value;
}

function id(value: unknown, length: number): string {
    requireResponse(isId(value, length));
    return value;
}

function integer(value: unknown, max: number, min = 0): number {
    requireResponse(isBoundedInteger(value, min, max));
    return value;
}

function memberState(value: Record<string, unknown>) {
    const { role, mode } = value;
    requireResponse(role === "owner" || role === "member");
    requireResponse(mode === "auto" || mode === "manual" || mode === "off");
    return { role, mode, updatedAt: text(value.updatedAt, 64) } as const;
}

function parseTeamSummary(raw: unknown): TeamSummary {
    const value = object(raw);
    return {
        ...memberState(value), id: id(value.id, 22), name: text(value.name, 64),
        memberCount: integer(value.memberCount, maxMembers, 1), gifCount: integer(value.gifCount, maxTeamGifs),
        sharingRevision: integer(value.sharingRevision, Number.MAX_SAFE_INTEGER)
    };
}

function parseTeams(raw: unknown): TeamsResponse {
    const value = object(raw);
    const limits = object(value.limits);
    return {
        viewerId: id(value.viewerId, 24), teams: array(value.teams, maxTeams).map(parseTeamSummary),
        limits: {
            maxTeams: integer(limits.maxTeams, maxTeams, 1), maxMembers: integer(limits.maxMembers, maxMembers, 1),
            maxGifs: integer(limits.maxGifs, maxMemberGifs, 1)
        }
    };
}

function parseTeamDetail(raw: unknown, teamId?: string): TeamDetail {
    const value = object(raw);
    const summary = parseTeamSummary(value);
    requireResponse(teamId === undefined || summary.id === teamId);
    const ownerId = id(value.ownerId, 24);
    const members = array(value.members, maxMembers).map(rawMember => {
        const member = object(rawMember);
        return { ...memberState(member), id: id(member.id, 24), displayName: text(member.displayName, 80), gifCount: integer(member.gifCount, maxMemberGifs) };
    });
    requireResponse(members.length === summary.memberCount && members.some(member => member.role === "owner" && member.id === ownerId));
    return { ...summary, ownerId, members };
}

function parseInvite(raw: unknown, teamId: string): Invite {
    const data = object(raw);
    const code = text(data.code, 71, 71);
    const expiresAt = text(data.expiresAt, 24, 24);
    const expiry = Date.parse(expiresAt);
    requireResponse(/^mgt1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(code)
        && code.split(".", 3)[1] === teamId
        && Number.isFinite(expiry) && expiry > Date.now() && new Date(expiry).toISOString() === expiresAt);
    return { code, expiresAt };
}

function gifUrl(value: unknown, preview: boolean): string {
    const url = text(value, 2048, preview ? 0 : 1);
    if (preview && !url) return url;
    // The host sandbox does not provide browser URL APIs. This accepts the server's normalized HTTPS URL shape.
    const hostname = /^https:\/\/([a-z0-9.-]+)(?=[/?]|$)/.exec(url)?.[1].replace(/\.$/, "");
    requireResponse(hostname && /\.[a-z][a-z0-9-]*$/.test(hostname) && !/[\s\\#]/.test(url));
    requireResponse(!/(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion|home\.arpa)$/.test(hostname));
    if (preview) requireResponse(previewHosts.has(hostname) || hostname.endsWith(".giphy.com"));
    return url;
}

export function readSunbirdGifSelection(file: unknown) {
    const data = file && typeof file === "object" && "data" in file ? file.data : undefined;
    if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength > maxSelectionBytes) {
        throw new SunbirdGifTeamsError("invalid_request");
    }
    try {
        const rows = decodeSunbirdCloudText(data).replace(/^\uFEFF/, "").split(/\r\n|\n|\r/)
            .map(line => line.trim()).filter(Boolean).map(url => ({ url }));
        const { gifs, skipped } = normalizeSunbirdGifRows(rows);
        if (!gifs.length || skipped || gifs.length > maxMemberGifs) throw new SunbirdGifTeamsError("invalid_request");
        return gifs.map(gif => gif.url);
    } catch { throw new SunbirdGifTeamsError("invalid_request"); }
}

function sharingGifs(values: readonly (string | GifInput)[]): GifInput[] {
    const gifs = new Map<string, GifInput>();
    try {
        for (const value of values) {
            const input = typeof value === "string" ? { url: value, src: "", width: 0, height: 0 } : value;
            if (!input.url) continue;
            const url = gifUrl(input.url.split("#", 1)[0], false);
            if (gifs.has(url)) continue;
            const src = gifUrl(input.src.split("#", 1)[0], true);
            const width = integer(input.width, 16_384);
            const height = integer(input.height, 16_384);
            const format = input.format === 1 || input.format === 2 ? input.format : undefined;
            gifs.set(url, { url, src, width, height, format });
            if (gifs.size > maxMemberGifs) throw new Error();
        }
    } catch { throw new SunbirdGifTeamsError("invalid_request"); }
    if (!gifs.size) throw new SunbirdGifTeamsError("invalid_request");
    return [...gifs.values()];
}

function sharingSummary(raw: unknown) {
    const value = object(raw);
    const { mode } = value;
    requireResponse(mode === "auto" || mode === "manual" || mode === "off");
    const count = array(value.gifs, maxMemberGifs).length;
    requireResponse(mode !== "off" || count === 0);
    return { mode, count, revision: integer(value.revision, Number.MAX_SAFE_INTEGER) } as const;
}

function ownSharingSnapshot(raw: unknown, teamId: string): SunbirdOwnGifSharing {
    const { mode, count, revision } = sharingSummary(raw);
    const { gifs } = normalizeSunbirdGifRows(array(object(raw).gifs, maxMemberGifs));
    requireResponse(JSON.stringify(gifs).length <= maxSunbirdGifSelectionLength);
    return Object.freeze({
        teamId, mode, revision, gifs: Object.freeze(gifs.map(gif => Object.freeze(gif))), skipped: count - gifs.length
    });
}

function parsePage(raw: unknown, offset: number, limit: number, memberId?: string): GifPage {
    const value = object(raw);
    const total = integer(value.total, maxTeamGifs);
    requireResponse(value.offset === offset);
    const items = array(value.items, limit).map((rawItem): GifPage["items"][number] => {
        const item = object(rawItem);
        const owner = id(item.memberId, 24);
        requireResponse(memberId === undefined || owner === memberId);
        const { format } = item;
        requireResponse(format === 1 || format === 2);
        return {
            id: id(item.id, 43), memberId: owner, displayName: text(item.displayName, 80), title: text(item.title, 120, 0),
            url: gifUrl(item.url, false), src: gifUrl(item.src, true), width: integer(item.width, 16_384), height: integer(item.height, 16_384), format
        };
    });
    const nextOffset = offset + items.length < total ? offset + items.length : null;
    requireResponse(items.length <= Math.max(0, total - offset) && (nextOffset === null || items.length > 0) && value.nextOffset === nextOffset);
    return { items, total, offset, nextOffset };
}

export function createSunbirdGifTeamsClient(hostFetch: HostFetch, getCredential: () => string | null | undefined) {
    function currentCredential() {
        try {
            const value = getCredential();
            if (typeof value !== "string") return;
            const prefix = /^(?:mc1|mct[1-5])\./.exec(value)?.[0];
            if (prefix && isId(value.slice(prefix.length), 43)) return value;
        } catch { }
    }

    async function request(path: string, operation?: {
        body?: Record<string, unknown>; status: 200 | 201 | 204;
        scope?: "invitations" | "sharing" | "management"; method?: "GET" | "PUT" | "DELETE";
    }): Promise<unknown> {
        const credential = currentCredential();
        if (!credential) throw new SunbirdGifTeamsError("credential_required");
        const access = sunbirdGifTeamsAccess(credential);
        if (operation?.scope === "management" && access < 5) throw new SunbirdGifTeamsError("management_required");
        if (operation?.scope === "sharing" && access < 4) throw new SunbirdGifTeamsError("sharing_required");
        if (operation?.scope === "invitations" && access < 3) throw new SunbirdGifTeamsError("invitations_required");
        if (operation && access < 2) throw new SunbirdGifTeamsError("membership_required");

        let response: Awaited<ReturnType<HostFetch>>;
        try {
            response = await hostFetch(endpoint + path, {
                method: operation ? operation.method ?? "POST" : "GET",
                headers: {
                    Accept: "application/json", Authorization: "Bearer " + credential, "X-Midnightcord-Client": "gif-teams-v1",
                    ...(operation?.body && { "Content-Type": "application/json" })
                },
                ...(operation?.body && { body: JSON.stringify(operation.body) })
            });
        } catch {
            throw new SunbirdGifTeamsError("unavailable");
        }

        if (currentCredential() !== credential) throw new SunbirdGifTeamsError("credential_changed");
        if (response.status === 403 && operation?.scope === "invitations") throw new SunbirdGifTeamsError("invitation_forbidden");
        if (response.status === 403 && operation?.scope === "management") throw new SunbirdGifTeamsError("management_forbidden");
        if (response.status === 401 || response.status === 403) throw new SunbirdGifTeamsError("unauthorized");
        if (response.status === 404) throw new SunbirdGifTeamsError("not_found");
        if (response.status === 429) throw new SunbirdGifTeamsError("rate_limited");
        if (operation?.scope === "sharing" && response.status === 409) throw new SunbirdGifTeamsError("sharing_conflict");
        if (operation?.scope === "management" && response.status === 409) throw new SunbirdGifTeamsError("management_forbidden");
        if (operation && response.status === 409) throw new SunbirdGifTeamsError("membership_conflict");
        if (response.status !== (operation?.status ?? 200) || !response.ok) throw new SunbirdGifTeamsError("unavailable");
        if (response.status === 204) return;

        try {
            const body = response.text();
            requireResponse(typeof body === "string" && body.length <= (operation?.scope === "sharing" ? maxSharingResponseLength : maxResponseLength));
            return JSON.parse(body);
        } catch {
            throw new SunbirdGifTeamsError("invalid_response");
        }
    }

    function readSharing(teamId: string) {
        if (!isId(teamId, 22)) throw new SunbirdGifTeamsError("invalid_request");
        return request("/" + teamId + "/sharing", { scope: "sharing", method: "GET", status: 200 });
    }

    return {
        async listTeams() {
            return parseTeams(await request(""));
        },
        async getTeam(teamId: string) {
            if (!isId(teamId, 22)) throw new SunbirdGifTeamsError("invalid_request");
            return parseTeamDetail(await request("/" + teamId), teamId);
        },
        async getSharedGifs(teamId: string, { offset = 0, limit = 60, memberId }: PageOptions = {}) {
            if (!isId(teamId, 22) || !isBoundedInteger(offset, 0, maxTeamGifs) || !isBoundedInteger(limit, 1, maxPageSize)
                || (memberId !== undefined && !isId(memberId, 24))) throw new SunbirdGifTeamsError("invalid_request");
            const filter = memberId === undefined ? "" : `&member=${memberId}`;
            return parsePage(await request("/" + teamId + "/gifs?offset=" + offset + "&limit=" + limit + filter), offset, limit, memberId);
        },
        async createTeam(name: unknown, displayName: unknown) {
            const body = { name: readSunbirdGifTeamsText(name, 64), displayName: readSunbirdGifTeamsText(displayName, 80) };
            const team = parseTeamDetail(await request("", { body, status: 201 }));
            requireResponse(team.role === "owner");
            return team;
        },
        async joinTeam(code: unknown, displayName: unknown) {
            const invitation = readSunbirdGifTeamInvitation(code);
            const body = { code: invitation.code, displayName: readSunbirdGifTeamsText(displayName, 80) };
            return parseTeamDetail(await request("/join", { body, status: 200 }), invitation.teamId);
        },
        async createInvite(teamId: string) {
            if (!isId(teamId, 22)) throw new SunbirdGifTeamsError("invalid_request");
            const invite = await request("/" + teamId + "/invites", { scope: "invitations", status: 201 });
            return parseInvite(invite, teamId);
        },
        async revokeInvite(teamId: string) {
            if (!isId(teamId, 22)) throw new SunbirdGifTeamsError("invalid_request");
            await request("/" + teamId + "/invites", { scope: "invitations", method: "DELETE", status: 204 });
        },
        async getSharing(teamId: string) {
            return sharingSummary(await readSharing(teamId));
        },
        async getOwnSharing(teamId: string) {
            return ownSharingSnapshot(await readSharing(teamId), teamId);
        },
        async replaceSharing(teamId: string, selection: readonly (string | GifInput)[] | null, revision: number, displayName: string,
            sharingMode: "manual" | "auto" = "manual") {
            if (!isId(teamId, 22) || !isBoundedInteger(revision, 0, Number.MAX_SAFE_INTEGER - 1)) throw new SunbirdGifTeamsError("invalid_request");
            if (sharingMode !== "manual" && sharingMode !== "auto") throw new SunbirdGifTeamsError("invalid_request");
            const mode = selection === null ? "off" : sharingMode;
            const gifs = selection === null || (mode === "auto" && selection.length === 0) ? [] : sharingGifs(selection);
            const body = { mode, gifs, revision, displayName: readSunbirdGifTeamsText(displayName, 80) };
            const result = sharingSummary(await request("/" + teamId + "/sharing", { scope: "sharing", method: "PUT", body, status: 200 }));
            requireResponse(result.revision === revision + 1 && result.mode === mode && result.count <= gifs.length);
            return result;
        },
        async leaveTeam(teamId: string) {
            if (!isId(teamId, 22)) throw new SunbirdGifTeamsError("invalid_request");
            await request("/" + teamId + "/membership", { scope: "management", method: "DELETE", status: 204 });
        },
        async removeMember(teamId: string, memberId: string) {
            if (!isId(teamId, 22) || !isId(memberId, 24)) throw new SunbirdGifTeamsError("invalid_request");
            await request("/" + teamId + "/members/" + memberId, { scope: "management", method: "DELETE", status: 204 });
        },
        async deleteTeam(teamId: string) {
            if (!isId(teamId, 22)) throw new SunbirdGifTeamsError("invalid_request");
            await request("/" + teamId, { scope: "management", method: "DELETE", status: 204 });
        }
    };
}
