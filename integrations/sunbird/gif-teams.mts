/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { GifInput, GifPage, TeamDetail, TeamsResponse, TeamSummary } from "../../src/midnightcordplugins/gifTeams/types.js";
import { isCloudAccountId } from "./cloud-remembered.mjs";
import { resolveSunbirdCommandAccount, sunbirdAccountLocation } from "./command-account.mjs";
import {
    maxSunbirdGifFolderExportBytes, normalizeSunbirdGifRows, readSunbirdGifFolderExport, SunbirdGifFolderImportError,
    sunbirdGifPreview, type SunbirdGifPreview
} from "./gif-folder-import.mjs";
import { createSunbirdGifTeamsClient, readSunbirdGifSelection, readSunbirdGifTeamInvitation, readSunbirdGifTeamsText, sunbirdGifTeamsAccess, SunbirdGifTeamsError } from "./gif-teams-client.mjs";
import {
    createSunbirdGifImportConsent, createSunbirdGifPublicationConsent, createSunbirdGifTeamsConsent, sameSunbirdGifPublication, sunbirdGifTeamsScopes,
    type SunbirdGifImportReceipt, type SunbirdGifPublicationReceipt, type SunbirdGifTeamsCloudAccess, type SunbirdGifTeamsCloudSession,
    type SunbirdGifTeamsConsentStorage, type SunbirdGifTeamsScope
} from "./gif-teams-cloud.mjs";
import {
    createSunbirdNativeGifSharing, maxSunbirdNativeFavoriteRows, readSunbirdNativeGifRows, SunbirdNativeGifError,
    sunbirdNativeGifReader, type SunbirdGifReadHost
} from "./gif-teams-native-favorites.mjs";
import { registerSunbirdGifFolders, type SunbirdGifMenu } from "./gif-teams-native-folders.mjs";
import {
    createSunbirdNativeGifImport, createSunbirdNativeGifImportLedger, type PausedSunbirdGifImport, type SunbirdGifFavoritesHost, type SunbirdNativeGifImportSelection
} from "./gif-teams-native-import.mjs";
import { confirmedNativeGifSelection, createNativeGifSelection } from "./gif-teams-native-selection.mts";
import { getReceivedGifMembers } from "./gif-teams-received.mjs";
import { createGifOriginalMessage } from "./gif-teams-original-message.mts";
import type { MessageLogStores } from "./message-log-cache-scope.mts";
import { exportSunbirdReceivedGifLinks, SunbirdReceivedGifExportError, type SunbirdReceivedGifSave } from "./gif-teams-received-export.mts";
import { isSnowflake } from "./portable-settings.mjs";

const title = "Teams GIF";
const nativeSessionUrl = "https://api.midnightcord.fr/v1/cloud/gif-teams/native-session";
const pageSize = 12;
const thumbnailPageSize = 6;
const maxSessionMs = 20 * 60_000;
const restoreMembershipDelays = [0, 30_000, 60_000, 120_000] as const;
const resumeAssociationDelays = [30_000, 90_000] as const;
const maxGifSearchLength = 128;
const unsafeGifSearch = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;

interface Button {
    label: string;
    onPress(): void;
}

type InputSection = { type: "input"; label: string; maxLength: number; initial?: string; onSubmit(text: string): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; title?: string; buttons: Button[]; } | InputSection | SunbirdGifPreview;
interface Page { title: string; sections: Section[]; onClose?(): void; }
interface PageHandle { close(): void; revoke?(): void; }
interface DraftPlace { accountId: string; channelId: string; }
interface CommandContext { currentUserId?: string | null; channelId?: string | null; options?: Record<string, unknown>; reply(text: string): string; }
interface Host {
    fetch(url: string, init: { method: "GET" | "POST" | "PUT" | "DELETE"; headers: Record<string, string>; body?: string; }): Promise<{
        status: number;
        ok: boolean;
        text(): string;
    }>;
    sleep?(milliseconds: number): Promise<void>;
    discord?: SunbirdGifReadHost;
    stores?: MessageLogStores;
    gifFavorites?: SunbirdGifFavoritesHost;
    storage?: Partial<SunbirdGifTeamsConsentStorage>;
    commands?: {
        register?(command: {
            name: string;
            description: string;
            options: readonly (
                { name: string; description: string; type: "text"; required: boolean; minLength: number; maxLength: number; }
                | { name: string; description: string; type: "attachment"; required: true; }
            )[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): void;
    };
    onAccountSwitch(listener: (userId: string) => void): void;
    onUnload(cleanup: () => void): void;
    ui: SunbirdGifMenu & {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        openUrl?(url: string): void;
        insertComposerForForeground?(options: DraftPlace & { text: string; }): Promise<boolean>;
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        offerFileDownload?: SunbirdReceivedGifSave;
        openPage(page: Page): PageHandle;
        openRevocablePage?(page: Page): PageHandle & { revoke(): void; };
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        supportsPageImages?: true;
        choose?(sheet: { title: string; options: string[]; }): Promise<number>;
        showSheet?(sheet: { title: string; text: string; options: string[]; monospace?: boolean; }): Promise<number>;
        copy(text: string): void;
        toast(text: string): void;
    };
}

interface Session { token: string; expiresAt: number; }
interface SessionLink {
    cloud?: SunbirdGifTeamsCloudSession;
    resumeScope?: SunbirdGifTeamsScope;
    temporaryRecovery?: true;
}
interface BoundSession extends Session { accountId?: string; link: SessionLink; }
interface IssuedInvite { session: BoundSession; viewerId: string; code: string; expiresAt: number; }
interface RememberedPairing { accountId: string; reopenView?: number; wake?: () => void; }
interface PublicationAuthority {
    accountId: string;
    cloud: SunbirdGifTeamsCloudSession;
    scope: SunbirdGifPublicationReceipt["scope"];
}
interface MembershipRequest {
    action: "create" | "join";
    value: unknown;
    pseudo: unknown;
    account(): string | undefined;
    report(message: string): void;
    current?(): boolean;
    confirm?(): Promise<boolean>;
    refresh?(): void;
}

interface ShareSelection {
    gifs: readonly (string | GifInput)[];
    name?: string;
    skipped?: number;
}

interface GifBrowseOptions {
    memberId?: string;
    viewerId?: string;
    history?: readonly number[];
    exportCollection?(destination: GifCollectionDestination): void;
    team?: TeamDetail;
    thumbnails?: boolean;
    draft?: DraftPlace | null;
    quickInsert?: boolean;
}

type GifCollectionDestination = "clipboard" | "file" | "folder";

interface ReceivedGifSlot {
    teamId: string;
    viewerId: string;
    offset: number;
    memberId?: string;
    onConfirmed(): void;
}

function gifSearchKey(value: string) {
    return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

function gifMatchesSearch(gif: GifPage["items"][number], query: string) {
    return !query || [gif.title ?? "", gif.displayName, gif.url].some(value => gifSearchKey(value).includes(query));
}

interface NativeShareVerification {
    teamIsUnchanged(team: TeamDetail): boolean;
    favoritesAreUnchanged(): Promise<boolean | undefined>;
}

const staleSelection = "Le partage ou la team a changé. Rouvrez la sélection pour vérifier les nouveautés.";

function validPairingCode(code: unknown): code is string {
    return typeof code === "string" && code.length === 31 && /^mct-(?:link|team|host|gifs|mgmt)\.[A-Za-z0-9_-]{22}$/.test(code);
}

function futureExpiry(expiresAt: unknown) {
    if (typeof expiresAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(expiresAt)) return;
    const expiry = Date.parse(expiresAt);
    if (Number.isFinite(expiry) && expiry > Date.now() && new Date(expiry).toISOString() === expiresAt) return expiry;
}

function readNativeResponse(response: Awaited<ReturnType<Host["fetch"]>>) {
    if (response.status !== 200 || !response.ok) return;
    const body = response.text();
    if (typeof body !== "string" || body.length > 1024) return;
    const result: unknown = JSON.parse(body);
    if (result && typeof result === "object" && !Array.isArray(result)) return result as Record<string, unknown>;
}

function isFolderExport(file: unknown) {
    if (!file || typeof file !== "object") return false;
    return ("filename" in file && typeof file.filename === "string" && /\.json$/i.test(file.filename))
        || ("contentType" in file && file.contentType === "application/json");
}

function isJsonExport(bytes: Uint8Array) {
    const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    for (let index = start; index < bytes.length; index++) {
        const byte = bytes[index];
        if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d && byte !== 0x0a) return byte === 0x7b;
    }
    return false;
}

function readFileSharingDraft(file: unknown, json: boolean, report: (message: string) => void) {
    if (json) {
        try {
            const exported = readSunbirdGifFolderExport(file);
            if (exported.folders.length) return { exported };
            report("Cet export ne contient aucun dossier GIF.");
        } catch (error) {
            report(error instanceof SunbirdGifFolderImportError ? error.message : "Impossible de lire cet export GifCollections.");
        }
    } else {
        try { return { gifs: readSunbirdGifSelection(file) }; }
        catch { report("Choisissez un fichier texte contenant de 1 à 1 000 liens HTTPS publics, un par ligne."); }
    }
}

function buttonList(title: string, buttons: Button[]): Section[] {
    return buttons.map((button, index) => ({ type: "buttons", title: index === 0 ? title : undefined, buttons: [button] }));
}

async function redeem(host: Host, code: string): Promise<Session | null> {
    const response = await host.fetch(nativeSessionUrl + "/redeem", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", "X-Midnightcord-Client": "gif-teams-v1" },
        body: JSON.stringify({ code })
    });
    const data = readNativeResponse(response);
    if (!data) return null;
    const expectedAccess = sunbirdGifTeamsScopes.findIndex(({ prefix }) => code.startsWith(prefix)) + 1;
    const token = data.token;
    if (!expectedAccess || typeof token !== "string" || token.length !== 48 || sunbirdGifTeamsAccess(token) !== expectedAccess) return null;
    const expiry = futureExpiry(data.expiresAt);
    return expiry ? { token, expiresAt: Math.min(expiry, Date.now() + maxSessionMs) } : null;
}

class GifTeamsPairError extends Error { }
class GifTeamsNoMembership extends GifTeamsPairError { }
class GifTeamsIssueUnavailable extends GifTeamsPairError {
    constructor(message: string, readonly minimumDelay = 0) { super(message); }
}

function retryMembershipAfter(error: unknown) {
    if (!(error instanceof SunbirdGifTeamsError)) return;
    if (error.code === "unavailable") return 0;
    if (error.code === "rate_limited") return 60_000;
}

async function requestCloudSession(host: Host, cloud: SunbirdGifTeamsCloudSession, scope: SunbirdGifTeamsScope, current: () => boolean) {
    const authorization = cloud.authorization();
    if (!authorization) throw new GifTeamsPairError("La session Cloud a pris fin. Relancez l’association.");
    if (!/^mc1\.[A-Za-z0-9_-]{43}$/.test(authorization) || authorization.length !== 47) throw new Error();
    const suffix = scope.scope === "read" ? "" : "?scope=" + scope.scope;
    const unavailable = "L’association Teams GIF est momentanément indisponible.";
    let response: Awaited<ReturnType<Host["fetch"]>>;
    try {
        response = await host.fetch(nativeSessionUrl + suffix, {
            method: "POST",
            headers: { Accept: "application/json", Authorization: "Bearer " + authorization, "X-Midnightcord-Client": "gif-teams-v1" }
        });
    } catch { throw new GifTeamsIssueUnavailable(unavailable); }
    if (!current()) return;
    if (cloud.authorization() !== authorization) throw new GifTeamsPairError("La session Cloud a pris fin. Relancez l’association.");
    if (response.status === 404 && scope.scope === "read") {
        throw new GifTeamsNoMembership("Aucune team n’est associée à ce compte. Choisissez un accès permettant de créer ou rejoindre une team.");
    }
    if (response.status === 429) throw new GifTeamsIssueUnavailable("Trop de tentatives d’association. Patientez avant de réessayer.", 60_000);
    if (response.status >= 500 && response.status < 600) throw new GifTeamsIssueUnavailable(unavailable);
    const issued = readNativeResponse(response);
    if (!issued || !validPairingCode(issued.code) || !issued.code.startsWith(scope.prefix) || !futureExpiry(issued.expiresAt)) throw new Error();
    const next = await redeem(host, issued.code);
    if (!current()) return;
    if (cloud.authorization() !== authorization) throw new GifTeamsPairError("La session Cloud a pris fin. Relancez l’association.");
    if (!next) throw new Error();
    return next;
}

function verifyCloudTeamsList(host: Host, next: Session, current: () => boolean) {
    return createSunbirdGifTeamsClient((url, init) => host.fetch(url, init),
        () => current() && next.expiresAt > Date.now() ? next.token : undefined).listTeams();
}

export function registerGifTeams(host: Host, cloudAccess?: SunbirdGifTeamsCloudAccess, enableNativeGifSharing = false) {
    let active = true;
    let session: BoundSession | null = null;
    let pairing: object | null = null;
    let rememberedPairing: RememberedPairing | undefined;
    let renewing: { link: SessionLink; accountId: string; requestedView?: number; } | undefined;
    let activeAccount: string | undefined;
    let backpackAccount: string | undefined;
    let teamAction: object | null = null;
    let currentPage: PageHandle | null = null;
    let view = 0;
    let displayedView = 0;
    let sessionVersion = 0;
    const accountLocation = sunbirdAccountLocation(host);
    const hasAccountLocation = typeof accountLocation.currentPlace === "function";
    const usesForegroundUser = typeof host.discord?.foregroundUser === "function";
    const consent = cloudAccess && createSunbirdGifTeamsConsent(host.storage);
    const publicationConsent = cloudAccess && createSunbirdGifPublicationConsent(host.storage);
    const importConsent = cloudAccess && createSunbirdGifImportConsent(host.storage);
    let restoringPublications: BoundSession | undefined;
    let restoringImports: BoundSession | undefined;
    let restoredImports: BoundSession | undefined;
    let retryAfter = 0;
    const issuedInvites = new Map<string, IssuedInvite>();

    function retirePage(page: PageHandle | null) {
        try {
            if (typeof page?.revoke === "function") page.revoke();
            else page?.close();
        } catch { }
    }

    function closePage() {
        nativeGifSelection?.revoke();
        folderTools?.revokeManagement();
        const page = currentPage;
        currentPage = null;
        displayedView = 0;
        retirePage(page);
    }

    function expireSession(renew = false) {
        const pausedImports = renew ? nativeImport?.pause() ?? [] : [];
        session = null;
        issuedInvites.clear();
        restoringImports = undefined;
        restoredImports = undefined;
        if (!renew) {
            nativeImport?.stop();
            renewing = undefined;
            autoShare?.clear();
        }
        teamAction = null;
        sessionVersion++;
        view++;
        closePage();
        return pausedImports;
    }

    function cancelRememberedPairing() {
        const previous = rememberedPairing;
        rememberedPairing = undefined;
        if (pairing === previous) pairing = null;
        previous?.wake?.();
    }

    function clearSession() {
        pairing = null;
        cancelRememberedPairing();
        expireSession();
    }

    function endCloudBinding(accountId: string) {
        if ((session?.accountId === accountId && session.link.cloud)
            || renewing?.accountId === accountId || rememberedPairing?.accountId === accountId) {
            retryAfter = 0;
            clearSession();
        }
    }

    function getCredential() {
        if (usesForegroundUser && session?.accountId && currentAccount() !== session.accountId) {
            clearSession();
            return;
        }
        if (session && session.expiresAt <= Date.now()) {
            const previous = session;
            const renew = Boolean(previous.link.resumeScope && previous.accountId && !pairing);
            const pausedImports = expireSession(renew);
            if (renew && previous.accountId) void renewSession(previous.link, previous.accountId, pausedImports);
        }
        return session?.token;
    }

    async function watchExpiry(version: number, expiresAt: number) {
        if (typeof host.sleep !== "function") return;
        try { await host.sleep(Math.max(0, expiresAt - Date.now())); }
        catch { return; }
        if (active && sessionVersion === version) getCredential();
    }

    const client = createSunbirdGifTeamsClient((url, init) => host.fetch(url, init), getCredential);
    const reader = enableNativeGifSharing ? sunbirdNativeGifReader(host.discord) : undefined;
    const nativeGifSelection = reader && createNativeGifSelection(host.ui, toast);
    const insertComposer = host.ui.supportsRevocablePageOnClose === true && typeof host.ui.openRevocablePage === "function"
        && typeof host.ui.insertComposerForForeground === "function" ? host.ui.insertComposerForForeground.bind(host.ui) : undefined;
    const importLedger = enableNativeGifSharing ? createSunbirdNativeGifImportLedger(host.storage) : undefined;
    const nativeImport = hasAccountLocation && typeof host.ui.showSheet === "function"
        ? createSunbirdNativeGifImport({
            writer: host.gifFavorites, reader, ledger: importLedger,
            currentAccount, currentView: () => view, sleep: host.sleep?.bind(host), report: toast,
            onAdded: count => toast(count === 1 ? "1 GIF ajouté à vos favoris Discord." : `${count} GIF ajoutés à vos favoris Discord.`)
        })
        : undefined;
    const autoShare = reader && typeof host.sleep === "function"
        ? createSunbirdNativeGifSharing(
            reader,
            host.sleep.bind(host),
            (teamId, gifs, revision, name, mode) =>
                client.replaceSharing(teamId, mode === "manual" && !gifs.length ? null : gifs, revision, name, mode),
            () => {
                getCredential();
                return Boolean(teamAction || renewing);
            },
            toast,
            importLedger?.filterAutomatic,
            client.getOwnSharing
        )
        : undefined;
    const folderTools = reader && registerSunbirdGifFolders(host, reader,
        accountId => active && (activeAccount === undefined || activeAccount === accountId)
            && (!usesForegroundUser || currentAccount() === accountId),
        (autoShare || publicationConsent) ? {
            teams(accountId, folderId) {
                const live = autoShare?.folderTeams(accountId, folderId) ?? [];
                const remembered = publicationConsent?.folderTeams(accountId, folderId) ?? [];
                return [...new Set([...live, ...remembered])].sort();
            },
            stop(accountId, folderId) {
                if (currentAccount() !== accountId || (publicationConsent && !publicationConsent.forgetFolder(accountId, folderId))) return false;
                autoShare?.stopFolder(accountId, folderId);
                return true;
            }
        } : undefined);
    const importLocalFolder = folderTools?.importLocal;
    const importGifFolder = importLocalFolder && function (current = () => true) {
        if (!active || !current()) return;
        const accountId = currentAccount();
        if (!accountId) return toast("Compte Discord actif indisponible.");
        return importLocalFolder(accountId, current, toast);
    };

    host.onAccountSwitch(accountId => {
        activeAccount = accountId;
        backpackAccount = undefined;
        retryAfter = 0;
        clearSession();
    });
    host.onUnload(() => {
        active = false;
        clearSession();
    });

    function reply(context: CommandContext, message: string) {
        try { context.reply(message); } catch { }
    }

    function currentAccount(context: Pick<CommandContext, "currentUserId" | "channelId"> = {}) {
        const id = resolveSunbirdCommandAccount(accountLocation, context);
        if (isCloudAccountId(id) && (activeAccount === undefined || activeAccount === id)) return id;
    }

    function foregroundDraft(accountId?: string): DraftPlace | undefined {
        if (!insertComposer || !isSnowflake(accountId) || !active) return;
        try {
            const place = accountLocation.currentPlace?.();
            if (place?.currentUserId === accountId && isSnowflake(place.channelId)
                && (activeAccount === undefined || activeAccount === accountId)) return { accountId, channelId: place.channelId };
        } catch { }
    }

    function activeLink(link: SessionLink, accountId: string) {
        return active && (activeAccount === undefined || activeAccount === accountId)
            && (!usesForegroundUser || currentAccount() === accountId)
            && (!link.cloud || Boolean(link.cloud.authorization()))
            && (renewing?.link === link || (session?.link === link && session.expiresAt > Date.now()));
    }

    function nativeImportAccount(linked: BoundSession | null) {
        const accountId = linked?.accountId;
        if (!nativeImport || !linked || !accountId || linked !== session || linked.expiresAt <= Date.now()
            || currentAccount() !== accountId || linked.link.cloud?.accountId !== accountId) return;
        try { if (activeLink(linked.link, accountId)) return accountId; } catch { }
    }

    function startNativeImport(linked: BoundSession, selected: SunbirdNativeGifImportSelection, paused?: PausedSunbirdGifImport, remembered = false) {
        const { accountId, teamId } = selected;
        return nativeImport?.start({
            ...selected,
            ...(remembered && { remembered: true }),
            valid() {
                if (linked === session && linked.expiresAt <= Date.now()) getCredential();
                return nativeImportAccount(linked) === accountId;
            },
            maySettleReceipt: () => linked.link.cloud?.accountId === accountId && activeLink(linked.link, accountId),
            getTeam: () => client.getTeam(teamId),
            getPage: (offset, limit) => client.getSharedGifs(teamId, { offset, limit })
        }, paused) === true;
    }

    function importAuthority(linked: BoundSession, accountId: string) {
        const { cloud, resumeScope } = linked.link;
        if (importConsent && cloud?.persistent && cloud.accountId === accountId && typeof cloud.signGifImport === "function" && resumeScope) {
            return { accountId, cloud, scope: resumeScope.scope };
        }
    }

    function savedImports(linked: BoundSession, accountId: string): SunbirdGifImportReceipt[] {
        const authority = importAuthority(linked, accountId);
        if (!authority) return [];
        try {
            return importConsent?.readAll(accountId, authority.cloud).filter(receipt => receipt.scope === authority.scope) ?? [];
        } catch { return []; }
    }

    function forgetImport(accountId: string, teamId?: string) {
        try { importConsent?.forget(accountId, teamId); }
        catch { toast("La reprise de l’ajout aux favoris n’a pas pu être retirée de cet appareil."); }
    }

    async function restoreNativeImports(linked: BoundSession, accountId: string, pausedImports: readonly PausedSunbirdGifImport[] = []) {
        if (!nativeImport || nativeImportAccount(linked) !== accountId || restoringImports === linked || restoredImports === linked) return;
        restoringImports = linked;
        try {
            let minimumDelay = 0;
            for (const scheduled of restoreMembershipDelays) {
                const delay = Math.max(scheduled, minimumDelay);
                minimumDelay = 0;
                if (delay) {
                    if (!host.sleep || Date.now() + delay >= linked.expiresAt) return;
                    await host.sleep(delay);
                }
                if (nativeImportAccount(linked) !== accountId) return;
                const saved = savedImports(linked, accountId).filter(receipt => !nativeImport.isEnabled(receipt.teamId));
                if (!saved.length) return;
                let listing: Awaited<ReturnType<typeof client.listTeams>>;
                try { listing = await client.listTeams(); }
                catch (error) {
                    const retry = retryMembershipAfter(error);
                    if (nativeImportAccount(linked) !== accountId || retry === undefined) return;
                    minimumDelay = retry;
                    continue;
                }
                if (nativeImportAccount(linked) !== accountId) return;
                const { teams, viewerId } = listing;
                restoredImports = linked;
                const rechecked = savedImports(linked, accountId);
                for (const receipt of saved) {
                    if (nativeImportAccount(linked) !== accountId) return;
                    const { teamId } = receipt;
                    if (!rechecked.some(item => item.teamId === teamId && item.viewerId === receipt.viewerId && item.scope === receipt.scope)
                        || nativeImport.isEnabled(teamId)) continue;
                    if (viewerId !== receipt.viewerId || !teams.some(team => team.id === teamId)) {
                        forgetImport(accountId, teamId);
                        continue;
                    }
                    const paused = pausedImports.find(item => item.remembered && item.accountId === accountId && item.teamId === teamId && item.viewerId === viewerId);
                    startNativeImport(linked, { accountId, teamId, viewerId }, paused, true);
                }
                return;
            }
        } catch {
            // A timer failure leaves the signed choices for the next authorized session.
        } finally {
            if (restoringImports === linked) restoringImports = undefined;
        }
    }

    function publicationAuthority(link: SessionLink, accountId: string): PublicationAuthority | undefined {
        const { cloud, resumeScope } = link;
        const scope = resumeScope?.scope;
        if (publicationConsent && autoShare && cloud?.persistent && cloud.accountId === accountId
            && typeof cloud.signPublication === "function" && (scope === "sharing" || scope === "management")) {
            return { accountId, cloud, scope };
        }
    }

    function forgetPublication(accountId: string | undefined, teamId?: string) {
        if (!accountId || !publicationConsent) return true;
        try {
            publicationConsent.forget(accountId, teamId);
            return true;
        } catch {
            toast("La reprise automatique n’a pas pu être retirée de cet appareil.");
            return false;
        }
    }

    function savedPublications(authority: PublicationAuthority) {
        try {
            return publicationConsent?.readAll(authority.accountId, authority.cloud).filter(receipt => receipt.scope === authority.scope) ?? [];
        } catch { return []; }
    }

    function replacePublication(authority: PublicationAuthority, expected: SunbirdGifPublicationReceipt, next: SunbirdGifPublicationReceipt | null) {
        try { return publicationConsent?.replace(authority.accountId, authority.cloud, expected, next) === true; }
        catch { return false; }
    }

    function publicationCallbacks(authority: PublicationAuthority, teamId: string, folderId: string | null, restored?: SunbirdGifPublicationReceipt) {
        let saving = true;
        let last = restored;
        return {
            onBeforeUpdate(previous: Pick<SunbirdGifPublicationReceipt, "digest" | "revision">, pendingDigest: string) {
                if (!saving) return true;
                if (!last || last.pendingDigest || previous.revision !== last.revision || previous.digest !== last.digest) return false;
                const pending = { ...last, pendingDigest };
                if (!replacePublication(authority, last, pending)) return false;
                last = pending;
                return true;
            },
            onConfirmed(update: Pick<SunbirdGifPublicationReceipt, "digest" | "revision">) {
                if (!saving) return true;
                const next = { teamId, folderId, scope: authority.scope, ...update };
                if (last) {
                    if (!replacePublication(authority, last, next)) return false;
                    last = next;
                    return true;
                }
                try {
                    if (publicationConsent?.remember(authority.accountId, authority.cloud, next)) {
                        last = next;
                        return true;
                    }
                } catch { }
                saving = false;
                forgetPublication(authority.accountId, teamId);
                toast("Publication active pour cette session. La reprise n’a pas pu être enregistrée.");
                return true;
            },
            onStopped() {
                if (last) replacePublication(authority, last, null);
            }
        };
    }

    async function restorePublications(accountId: string, bound: BoundSession) {
        const { link } = bound;
        const authority = publicationAuthority(link, accountId);
        if (!authority || !reader || !autoShare || restoringPublications === bound) return;
        const linkIsCurrent = () => activeLink(link, accountId)
            && (!hasAccountLocation || currentAccount() === accountId);
        const valid = () => session === bound && linkIsCurrent();
        if (!valid()) return;
        restoringPublications = bound;
        const deferred = new Set<string>();
        const unchanged = (receipt: SunbirdGifPublicationReceipt) =>
            savedPublications(authority).some(current => sameSunbirdGifPublication(current, receipt));
        const matches = (entry: Pick<TeamDetail, "mode" | "sharingRevision">, receipt: SunbirdGifPublicationReceipt) =>
            (entry.sharingRevision === receipt.revision || Boolean(receipt.pendingDigest && entry.sharingRevision === receipt.revision + 1))
            && (receipt.folderId === null ? entry.mode === "auto" : entry.mode === "manual" || entry.mode === "off");
        try {
            let minimumDelay = 0;
            for (const scheduled of restoreMembershipDelays) {
                const delay = Math.max(scheduled, minimumDelay);
                minimumDelay = 0;
                if (delay) {
                    if (!host.sleep || Date.now() + delay >= bound.expiresAt) return;
                    await host.sleep(delay);
                }
                if (!valid()) return;
                const saved = savedPublications(authority).filter(({ teamId }) => !deferred.has(teamId) && !autoShare.has(teamId));
                if (!saved.length || (await reader.me())?.id !== accountId || !valid()) return;
                let listing: Awaited<ReturnType<typeof client.listTeams>>;
                try { listing = await client.listTeams(); }
                catch (error) {
                    const retry = retryMembershipAfter(error);
                    if (retry === undefined || !valid()) return;
                    minimumDelay = retry;
                    continue;
                }
                const { teams, viewerId } = listing;
                let retryNeeded = false;
                for (const receipt of saved) {
                    if (!valid()) return;
                    const { teamId, folderId, revision, digest, pendingDigest } = receipt;
                    if (!unchanged(receipt) || autoShare.has(teamId)) continue;
                    const summary = teams.find(team => team.id === teamId);
                    const source = folderId === null ? undefined : folderTools?.resumeAutomaticSharing(accountId, folderId);
                    if (!summary || !matches(summary, receipt) || (folderId !== null && !source)) {
                        replacePublication(authority, receipt, null);
                        continue;
                    }
                    let team: TeamDetail;
                    try { team = await client.getTeam(teamId); }
                    catch (error) {
                        if (!valid()) return;
                        if (error instanceof SunbirdGifTeamsError && error.code === "not_found") {
                            replacePublication(authority, receipt, null);
                            continue;
                        }
                        const retry = retryMembershipAfter(error);
                        if (retry === undefined) deferred.add(teamId);
                        else {
                            retryNeeded = true;
                            minimumDelay = retry;
                            if (minimumDelay > 0) break;
                        }
                        continue;
                    }
                    if (!valid()) return;
                    if (!unchanged(receipt) || autoShare.has(teamId)) continue;
                    const member = team.members.find(item => item.id === viewerId);
                    if (!member || !matches(team, receipt)) {
                        replacePublication(authority, receipt, null);
                        continue;
                    }
                    autoShare.restore({
                        accountId, teamId, folderId: source?.id, revision, displayName: member.displayName, select: source?.select,
                        valid: linkIsCurrent, ...publicationCallbacks(authority, teamId, folderId, receipt)
                    }, digest, pendingDigest);
                }
                if (!retryNeeded) return;
            }
        } catch {
            // A host failure leaves the signed receipts for the next authorized session.
        } finally {
            if (restoringPublications === bound) restoringPublications = undefined;
        }
    }

    function bindSession(next: Session, accountId: string | undefined, link: SessionLink = {}) {
        if (renewing?.link === link) pairing = null;
        else clearSession();
        session = { ...next, accountId, link };
        void watchExpiry(sessionVersion, next.expiresAt);
    }

    function stillViewing(expectedView: number | undefined) {
        return expectedView !== undefined && expectedView === displayedView && expectedView === view;
    }

    async function renewSession(link: SessionLink, accountId: string, pausedImports: readonly PausedSunbirdGifImport[]) {
        const renewal: NonNullable<typeof renewing> = { link, accountId };
        renewing = renewal;
        try {
            await resumeRemembered(accountId, undefined, link);
        } finally {
            if (renewing === renewal) {
                renewing = undefined;
                if (session?.link !== link) autoShare?.clear();
                else {
                    void restorePublications(accountId, session);
                    if (nativeImportAccount(session) === accountId) {
                        const renewed = session;
                        for (const selected of pausedImports) {
                            if (selected.accountId !== accountId || selected.remembered) continue;
                            startNativeImport(renewed, { accountId, teamId: selected.teamId, viewerId: selected.viewerId }, selected);
                        }
                        void restoreNativeImports(renewed, accountId, pausedImports);
                    }
                    if (stillViewing(renewal.requestedView)) showTeamList();
                }
            }
        }
    }

    async function resumeRemembered(accountId: string, reopenView?: number, previous?: SessionLink) {
        const accountIsActive = () => active && (activeAccount === undefined || activeAccount === accountId)
            && (!hasAccountLocation || currentAccount() === accountId);
        if (!accountIsActive() || !consent
            || (session && session.expiresAt > Date.now()) || Date.now() < retryAfter) return;
        if (pairing) {
            if (rememberedPairing && pairing === rememberedPairing && rememberedPairing.accountId === accountId && reopenView !== undefined) {
                rememberedPairing.reopenView = reopenView;
            }
            return;
        }
        const attempt: RememberedPairing = { accountId, reopenView };
        pairing = attempt;
        rememberedPairing = attempt;
        const current = () => pairing === attempt && accountIsActive();
        try {
            const cloud = cloudAccess?.get(accountId);
            if (!cloud?.persistent) return;
            const scope = consent.read(accountId, cloud);
            const authorization = cloud.authorization();
            if (!scope || !authorization) return;
            const valid = () => current() && cloud.authorization() === authorization && consent.read(accountId, cloud) === scope
                && (!previous || (previous.resumeScope === scope && previous.cloud?.authorization() === authorization));
            let next: Session | undefined;
            for (let retry = 0; valid(); retry++) {
                try {
                    next = await requestCloudSession(host, cloud, scope, valid);
                    break;
                } catch (error) {
                    const delay = resumeAssociationDelays[retry];
                    if (!(error instanceof GifTeamsIssueUnavailable) || delay === undefined || !host.sleep || !valid()) throw error;
                    const interruption = new Promise<void>(resolve => { attempt.wake = resolve; });
                    try { await Promise.race([host.sleep(Math.max(delay, error.minimumDelay)), interruption]); }
                    finally { attempt.wake = undefined; }
                }
            }
            // A response lost during redemption must not be replayed as a new association.
            if (!next || !valid()) return;
            const reopen = stillViewing(attempt.reopenView);
            const link = previous ?? { cloud, resumeScope: scope };
            bindSession(next, accountId, link);
            if (!previous && session?.link === link) {
                void restorePublications(accountId, session);
                void restoreNativeImports(session, accountId);
            }
            if (reopen) showTeamList();
        } catch {
            if (current()) retryAfter = Date.now() + 60_000;
        } finally {
            if (pairing === attempt) pairing = null;
            if (rememberedPairing === attempt) rememberedPairing = undefined;
        }
    }

    if (cloudAccess) {
        if (consent) {
            const unwatch = cloudAccess.onSession(accountId => { void resumeRemembered(accountId); });
            host.onUnload(unwatch);
        }
        const unwatchEnd = cloudAccess.onSessionEnd?.(endCloudBinding);
        if (unwatchEnd) host.onUnload(unwatchEnd);
        const unrevoke = cloudAccess.onPublicationRevoked?.(accountId => {
            endCloudBinding(accountId);
            forgetPublication(accountId);
            forgetImport(accountId);
        });
        if (unrevoke) host.onUnload(unrevoke);
    }

    async function pairWithCloud(accountId: string, report: (message: string) => void, commandIsCurrent = () => true) {
        const accountIsCurrent = () => active && (activeAccount === undefined || activeAccount === accountId)
            && (!hasAccountLocation || currentAccount() === accountId) && commandIsCurrent();
        if (!accountIsCurrent()) return;
        if (rememberedPairing?.wake) cancelRememberedPairing();
        if (pairing) return report("Une association Teams GIF est déjà en cours.");
        const cloud = cloudAccess?.get(accountId);
        if (!cloud) return report("Démarrez la synchronisation directe Midnightcord Cloud avec ce compte.");
        const showSheet = host.ui.showSheet;
        if (!showSheet) return;

        const attempt = {};
        pairing = attempt;
        const current = () => pairing === attempt && accountIsCurrent();
        try {
            const choice = await showSheet.call(host.ui, {
                title: "Associer Teams GIF avec le Cloud",
                text: "Choisissez les actions à autoriser pendant cette session. Midnightcord Cloud associera Teams GIF au compte Discord actif.",
                options: [...sunbirdGifTeamsScopes.map(({ label }) => label), "Annuler"]
            });
            const scope = sunbirdGifTeamsScopes[choice];
            if (!current() || !scope) return;
            let remember = false;
            const canRemember = cloud.persistent && Boolean(consent);
            if (canRemember) {
                const lifetime = await showSheet.call(host.ui, {
                    title: "Reprendre Teams GIF sur ce PC",
                    text: "Le niveau d’accès choisi pourra reprendre avec la session Cloud de ce compte. Un accès temporaire remplace tout choix automatique précédent.",
                    options: ["Pour cette session", "Reprendre automatiquement", "Annuler"]
                });
                if (!current() || (lifetime !== 0 && lifetime !== 1)) return;
                remember = lifetime === 1;
            }
            const next = await requestCloudSession(host, cloud, scope, current);
            if (!next || !current()) return;
            let automatic = false;
            let changedChoice = true;
            if (canRemember) {
                try {
                    if (remember) automatic = consent?.remember(accountId, cloud, scope) === true;
                    else consent?.forget(accountId);
                } catch { changedChoice = false; }
            }
            const link = { cloud, resumeScope: automatic ? scope : undefined };
            if (!automatic) {
                forgetPublication(accountId);
                forgetImport(accountId);
            }
            bindSession(next, accountId, link);
            report(changedChoice && (!remember || automatic)
                ? (automatic ? "Teams GIF associé. La reprise automatique est activée." : "Teams GIF associé à partir de Midnightcord Cloud.")
                : "Teams GIF associé pour cette session. Le choix de reprise n’a pas pu être enregistré.");
            showTeams();
        } catch (error) {
            if (current()) report(error instanceof GifTeamsPairError ? error.message : "Impossible d’associer Teams GIF avec cette session Cloud.");
        } finally {
            if (pairing === attempt) pairing = null;
        }
    }

    async function recoverClassicTeams(accountId: string, selectedView: number) {
        if (!active || currentAccount() !== accountId || !stillViewing(selectedView) || getCredential()) return;
        if (rememberedPairing?.wake) cancelRememberedPairing();
        if (pairing) return toast("Une association Teams GIF est déjà en cours.");
        const cloud = cloudAccess?.get(accountId);
        const showSheet = host.ui.showSheet?.bind(host.ui);
        const authorization = cloud?.authorization();
        if (!showSheet || !cloud || cloud.accountId !== accountId || !authorization) return;

        const attempt = pairing = {};
        const current = () => active && pairing === attempt && currentAccount() === accountId && stillViewing(selectedView)
            && cloud.authorization() === authorization;
        const noTeams = "Aucune team retrouvée. Vérifiez que le compte Discord et la clé Cloud correspondent à ceux utilisés dans Midnightcord Classic.";
        try {
            const choice = await showSheet({
                title: "Retrouver mes teams Classic",
                text: "Retrouvez les teams déjà liées à ce compte Discord et à la clé Cloud active. Cet accès permet de consulter les teams et les GIF partagés pendant cette session.",
                options: ["Retrouver mes teams", "Annuler"]
            });
            if (choice !== 0 || !current()) return;
            const next = await requestCloudSession(host, cloud, sunbirdGifTeamsScopes[0], current);
            if (!next || !current()) return;
            const listing = await verifyCloudTeamsList(host, next, current);
            if (!current() || next.expiresAt <= Date.now()) return;
            if (!listing.teams.length) return toast(noTeams);

            bindSession(next, accountId, { cloud, temporaryRecovery: true });
            showTeamList(listing);
        } catch (error) {
            if (current()) toast(error instanceof GifTeamsNoMembership ? noTeams
                : error instanceof GifTeamsPairError ? error.message : "Impossible de retrouver les teams de ce compte pour le moment.");
        } finally {
            if (pairing === attempt) pairing = null;
        }
    }

    async function enableRecoveredSharing(linked: BoundSession, viewerId: string, selectedView: number) {
        const { accountId, link } = linked;
        const cloud = link.cloud;
        const showSheet = host.ui.showSheet?.bind(host.ui);
        if (!active || !link.temporaryRecovery || !accountId || cloud?.accountId !== accountId || !showSheet
            || currentAccount() !== accountId || !stillViewing(selectedView) || session !== linked
            || sunbirdGifTeamsAccess(getCredential()) !== 1 || teamAction || pairing) return;
        const authorization = cloud.authorization();
        if (!authorization) return;

        const ticket = pairing = {};
        const current = () => active && pairing === ticket && session === linked && linked.expiresAt > Date.now()
            && currentAccount() === accountId && stillViewing(selectedView) && !teamAction && cloud.authorization() === authorization;
        const changed = () => toast("Les adhésions ont changé pendant la vérification. Rouvrez Teams GIF pour actualiser la liste.");
        try {
            const choice = await showSheet({
                title: "Activer la gestion de mes partages",
                text: "Cet accès temporaire permet de modifier vos partages, de créer ou rejoindre des teams, et de gérer les invitations des teams dont vous êtes propriétaire.",
                options: ["Activer pour cette session", "Annuler"]
            });
            if (choice !== 0 || !current()) return;
            const previous = await client.listTeams();
            if (!current()) return;
            if (previous.viewerId !== viewerId || !previous.teams.length) return changed();

            const next = await requestCloudSession(host, cloud, sunbirdGifTeamsScopes[3], current);
            if (!next || !current()) return;
            const listing = await verifyCloudTeamsList(host, next, current);
            if (!current() || next.expiresAt <= Date.now()) return;
            const roles = new Map(previous.teams.map(team => [team.id, team.role]));
            const upgradedRoles = new Map(listing.teams.map(team => [team.id, team.role]));
            if (listing.viewerId !== viewerId || roles.size !== previous.teams.length || upgradedRoles.size !== listing.teams.length
                || upgradedRoles.size !== roles.size || [...roles].some(([id, role]) => upgradedRoles.get(id) !== role)) return changed();

            const paused = nativeImport?.pause() ?? [];
            issuedInvites.clear();
            linked.token = next.token;
            linked.expiresAt = next.expiresAt;
            void watchExpiry(sessionVersion, next.expiresAt);
            for (const selection of paused) {
                if (selection.accountId === accountId && selection.viewerId === viewerId && roles.has(selection.teamId)) {
                    startNativeImport(linked, selection, selection, selection.remembered);
                }
            }
            showTeamList(listing);
        } catch (error) {
            if (current()) toast(error instanceof GifTeamsPairError ? error.message : "Impossible d’activer la gestion des partages pour cette session.");
        } finally {
            if (pairing === ticket) pairing = null;
        }
    }

    if (cloudAccess && typeof host.ui.showSheet === "function") {
        host.commands?.register?.({
            name: "midnightcord-teams-cloud",
            description: "Associer Teams GIF à la session Cloud de ce compte",
            options: [],
            async execute(_args, context) {
                if (!active) return;
                const accountId = currentAccount(context);
                if (!accountId) return reply(context, "Compte Discord actif indisponible.");
                await pairWithCloud(accountId, message => reply(context, message), () => currentAccount(context) === accountId);
            }
        });
    }

    async function pairWithCode(code: string, accountId: string | undefined, current: () => boolean, report: (message: string) => void,
        onPaired: () => void, failureMessage: string) {
        if (!active || !current()) return;
        if (rememberedPairing?.wake) cancelRememberedPairing();
        if (pairing) return report("Une association Teams GIF est déjà en cours.");
        const attempt = {};
        pairing = attempt;
        const valid = () => active && pairing === attempt && current();
        try {
            const next = await redeem(host, code);
            if (!valid()) return;
            if (!next) return report("Le code n’a pas pu être utilisé. Générez-en un nouveau depuis Teams GIF.");
            bindSession(next, accountId);
            onPaired();
        } catch {
            if (valid()) report(failureMessage);
        } finally {
            if (pairing === attempt) pairing = null;
        }
    }

    host.commands?.register?.({
        name: "midnightcord-teams",
        description: "Associer Teams GIF à cette session Phoenix",
        options: [{ name: "code", description: "Code d’association Teams GIF", type: "text", required: true, minLength: 31, maxLength: 31 }],
        async execute(_args, context) {
            if (!active) return;
            if (pairing && !rememberedPairing?.wake) return reply(context, "Une association Teams GIF est déjà en cours.");
            const code = context.options?.code;
            if (!validPairingCode(code)) {
                return reply(context, "Saisissez un code d’association de Teams GIF dans l’option code.");
            }
            const accountId = currentAccount(context);
            const legacyReadOnly = code.startsWith("mct-link.") && !hasAccountLocation && context.currentUserId == null;
            if (!accountId && !legacyReadOnly) return reply(context, "Compte Discord actif indisponible.");
            await pairWithCode(code, accountId, () => currentAccount(context) === accountId, message => reply(context, message),
                () => reply(context, "Teams GIF associé. Ouvrez Teams GIF dans Midnightcord Backpack."),
                "L’association Teams GIF a échoué. Réessayez depuis la commande locale.");
        }
    });

    const displayOption = {
        name: "pseudo", description: "Nom affiché dans la team", type: "text", required: true, minLength: 1, maxLength: 80
    } as const;
    async function manageMembership({ action, value, pseudo, account, report, current = () => true, confirm, refresh }: MembershipRequest) {
        if (!active || !current()) return;
        const credential = getCredential();
        if (sunbirdGifTeamsAccess(credential) < 2) {
            return report("Associez un code Teams GIF autorisant la création et l’ajout aux teams.");
        }
        const accountId = account();
        if (!accountId || session?.accountId !== accountId) return report("Compte Discord actif indisponible.");
        if (teamAction) return report("Une action Teams GIF est déjà en cours.");
        const ticket = {};
        teamAction = ticket;
        const valid = () => active && getCredential() === credential && teamAction === ticket && account() === accountId && current();
        try {
            if (confirm && !(await confirm())) return;
            if (!valid()) return;
            if (action === "create") await client.createTeam(value, pseudo);
            else await client.joinTeam(value, pseudo);
            if (!valid()) return;
            const result = action === "create" ? "Team créée." : "Team rejointe.";
            report(refresh ? result : result + " Actualisez la liste de vos teams.");
            refresh?.();
        } catch (error) {
            if (!valid()) return;
            if (error instanceof SunbirdGifTeamsError) {
                if (error.code === "unauthorized") expireSession();
                if (error.code === "invalid_request") return report("Vérifiez les options saisies pour cette team.");
                if (error.code === "not_found") return report("Invitation introuvable, expirée ou déjà utilisée.");
                if (error.code !== "unavailable" && error.code !== "invalid_response") return report(error.message);
            }
            report("Impossible de confirmer l’action. Vérifiez la liste de vos teams avant de réessayer.");
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    function membershipCommand(context: CommandContext, action: MembershipRequest["action"], option: "nom" | "invitation") {
        return manageMembership({
            action, value: context.options?.[option], pseudo: context.options?.pseudo,
            account: () => currentAccount(context), report: message => reply(context, message)
        });
    }

    host.commands?.register?.({
        name: "midnightcord-team-creer",
        description: "Créer une team GIF",
        options: [{ name: "nom", description: "Nom de la team", type: "text", required: true, minLength: 1, maxLength: 64 }, displayOption],
        execute(_args, context) { return membershipCommand(context, "create", "nom"); }
    });

    host.commands?.register?.({
        name: "midnightcord-team-rejoindre",
        description: "Rejoindre une team GIF avec son invitation",
        options: [{ name: "invitation", description: "Code d’invitation à la team", type: "text", required: true, minLength: 71, maxLength: 71 }, displayOption],
        execute(_args, context) { return membershipCommand(context, "join", "invitation"); }
    });

    function toast(message: string) {
        try { host.ui.toast(message); } catch { }
    }

    function ownsTeam(team: TeamDetail, viewerId: string) {
        return team.role === "owner" && team.ownerId === viewerId && team.members.some(member => member.id === viewerId && member.role === "owner");
    }

    function canManageInvitation(team: TeamDetail, viewerId: string, linked: BoundSession) {
        return active && Boolean(linked.accountId) && canReadTeamsView(linked) && ownsTeam(team, viewerId)
            && sunbirdGifTeamsAccess(getCredential()) >= 3 && session === linked;
    }

    function currentInvitation(team: TeamDetail, viewerId: string, linked: BoundSession) {
        const fresh = issuedInvites.get(team.id);
        if (fresh?.session !== linked) return;
        if (fresh.viewerId !== viewerId || fresh.expiresAt <= Date.now() || !canManageInvitation(team, viewerId, linked)) {
            issuedInvites.delete(team.id);
            return;
        }
        return fresh;
    }

    function copyInvitation(invite: IssuedInvite) {
        try { host.ui.copy(invite.code); toast("Code d’invitation copié."); }
        catch { toast("Impossible de copier le code d’invitation."); }
    }

    async function watchInvitationExpiry(team: TeamDetail, viewerId: string, linked: BoundSession, selectedView: number, expiresAt: number) {
        if (typeof host.sleep !== "function" || expiresAt >= linked.expiresAt) return;
        try { await host.sleep(Math.max(0, expiresAt - Date.now())); } catch { return; }
        if (!stillViewing(selectedView) || teamAction || !canManageInvitation(team, viewerId, linked) || Date.now() < expiresAt) return;
        if (issuedInvites.get(team.id)?.expiresAt !== expiresAt) return;
        issuedInvites.delete(team.id);
        showTeam(team.id, viewerId, undefined, team);
    }

    async function manageInvite(team: TeamDetail, viewerId: string, revoke: boolean) {
        const linked = session;
        const credential = getCredential();
        const selectedView = displayedView;
        const showSheet = host.ui.showSheet?.bind(host.ui);
        if (!linked || !showSheet || !stillViewing(selectedView) || teamAction || !canManageInvitation(team, viewerId, linked)) return;
        const ticket = {};
        teamAction = ticket;
        const authorized = () => teamAction === ticket && getCredential() === credential && canManageInvitation(team, viewerId, linked);
        const valid = () => stillViewing(selectedView) && authorized();
        const action = revoke ? "Révoquer" : currentInvitation(team, viewerId, linked) ? "Renouveler" : "Créer";
        let changed = false;
        try {
            const choice = await showSheet({
                title: action + " une invitation",
                text: revoke ? "Le code existant expirera immédiatement. Les membres gardent leur accès."
                    : "Le nouveau code remplacera l’invitation en cours. Il sera valable 24 heures et utilisable une fois.",
                options: [action, "Annuler"]
            });
            if (choice !== 0 || !valid()) return;
            changed = issuedInvites.delete(team.id);
            if (revoke) {
                await client.revokeInvite(team.id);
                if (valid()) toast("Invitation révoquée.");
                return;
            }
            const invite = await client.createInvite(team.id);
            if (!authorized()) return;
            const issued = { session: linked, viewerId, code: invite.code, expiresAt: Date.parse(invite.expiresAt) };
            issuedInvites.set(team.id, issued);
            changed = true;
            if (!valid()) return;
            const selected = await showSheet({
                title: "Code d’invitation",
                text: invite.code,
                monospace: true,
                options: ["Copier le code", "Fermer"]
            });
            if (selected === 0 && valid() && currentInvitation(team, viewerId, linked) === issued) copyInvitation(issued);
        } catch (error) {
            if (!valid()) return;
            if (error instanceof SunbirdGifTeamsError && error.code === "unauthorized") expireSession();
            toast(error instanceof SunbirdGifTeamsError && error.code !== "unavailable" && error.code !== "invalid_response"
                ? error.message : "Impossible de confirmer l’action sur l’invitation.");
        } finally {
            if (teamAction === ticket) {
                const redraw = changed && valid();
                teamAction = null;
                if (redraw) showTeam(team.id, viewerId, undefined, team);
            }
        }
    }

    async function verifyDisabledSharing(teamId: string, revision: number, valid: () => boolean) {
        try {
            const own = await client.getOwnSharing(teamId);
            return valid() && own.teamId === teamId && own.revision === revision + 1
                && own.mode === "off" && own.gifs.length === 0 && own.skipped === 0;
        } catch (error) {
            if (error instanceof SunbirdGifTeamsError && error.code === "unauthorized") throw error;
            return false;
        }
    }

    async function disablePublishedSharing(teamId: string, revision: number, name: string, valid: () => boolean) {
        try {
            await client.replaceSharing(teamId, null, revision, name);
        } catch (error) {
            // A lost response can be resolved by a read. Never replay a removal or
            // treat another device's newer revision as proof of this write.
            if (!valid()) return false;
            if (!(error instanceof SunbirdGifTeamsError) || (error.code !== "unavailable" && error.code !== "invalid_response")
                || !await verifyDisabledSharing(teamId, revision, valid)) throw error;
        }
        return valid();
    }

    async function applySharing(teamId: string, viewerId: string, selection: ShareSelection | null, valid: () => boolean,
        report: (message: string) => void, nativeVerification?: NativeShareVerification) {
        const team = await client.getTeam(teamId);
        if (!valid()) return;
        if (nativeVerification && !nativeVerification.teamIsUnchanged(team)) return report(staleSelection);
        const member = team.members.find(item => item.id === viewerId);
        if (!member) return report("Cette team n’est plus accessible avec cette session.");
        if (selection === null && member.mode === "off") {
            report("Ce partage est déjà désactivé.");
            return true;
        }
        let prompt = "Les GIF que vous partagez actuellement seront retirés de cette team.";
        if (selection) {
            const source = nativeVerification ? `Cette sélection de ${selection.gifs.length} GIF favori${selection.gifs.length === 1 ? "" : "s"} de Discord`
                : selection.name ? `La sélection du dossier « ${selection.name} » (${selection.gifs.length} GIF)` : `La liste de ${selection.gifs.length} GIF du fichier`;
            prompt = `${source} remplacera votre collection partagée actuelle (${member.gifCount} GIF).`;
            if (selection.skipped) prompt += `\n\n${selection.skipped} GIF indisponible(s) ou non partageable(s) seront ignorés.`;
        }
        const choice = await host.ui.showSheet?.({
            title: team.name, text: prompt, options: [selection ? "Publier" : "Désactiver le partage", "Annuler"]
        });
        if (choice !== 0 || !valid()) return;
        const stopAutomaticSharing = () => {
            autoShare?.stop(teamId);
            forgetPublication(session?.accountId, teamId);
        };
        if (selection === null) {
            stopAutomaticSharing();
            if (!valid() || !await disablePublishedSharing(teamId, team.sharingRevision, member.displayName, valid) || !valid()) return;
            report("Partage désactivé.");
            return true;
        }
        if (nativeVerification) {
            const latestTeam = await client.getTeam(teamId);
            if (!valid()) return;
            if (!nativeVerification.teamIsUnchanged(latestTeam)) return report(staleSelection);
            const confirmed = await nativeVerification.favoritesAreUnchanged();
            if (!valid()) return;
            if (!confirmed) return report("Vos favoris Discord ont changé. Vérifiez à nouveau les GIF à partager.");
        } else stopAutomaticSharing();
        const updated = await client.replaceSharing(teamId, selection.gifs, team.sharingRevision, member.displayName);
        if (!valid()) return;
        if (nativeVerification) stopAutomaticSharing();
        report(`${updated.count} GIF publié(s) dans cette team.`);
        return true;
    }

    async function chooseFileSharing(draft: ReturnType<typeof readFileSharingDraft>, valid: () => boolean, report: (message: string) => void): Promise<ShareSelection | undefined> {
        if (!draft || !valid()) return;
        if (!draft.exported) return { gifs: draft.gifs };
        const { exported } = draft;
        const folderIndex = await host.ui.choose?.({
            title: "Dossier à partager",
            options: exported.folders.map(({ name, count }, index) => `${index + 1}. ${name} · ${count} GIF`)
        });
        if (!valid() || folderIndex === undefined || !Number.isInteger(folderIndex) || !exported.folders[folderIndex]) return;
        try { return exported.selectFolder(exported.folders[folderIndex].index); }
        catch (error) {
            report(error instanceof SunbirdGifFolderImportError ? error.message : "Impossible de lire ce dossier GIF.");
        }
    }

    function sharingError(error: unknown, report: (message: string) => void) {
        if (error instanceof SunbirdNativeGifError) return report(error.message);
        if (error instanceof SunbirdGifTeamsError && error.code === "unauthorized") expireSession();
        report(error instanceof SunbirdGifTeamsError && error.code !== "unavailable" && error.code !== "invalid_response"
            ? error.message : "Impossible de confirmer la mise à jour. Vérifiez le partage dans la team avant de réessayer.");
    }

    if (typeof host.ui.choose === "function" && typeof host.ui.showSheet === "function") {
        host.commands?.register?.({
            name: "midnightcord-team-partager",
            description: "Partager dans une team les GIF d’un fichier de favoris",
            options: [{ name: "fichier", description: "Export SaveFavoriteGIFs (.txt) ou GifCollections (.json)", type: "attachment", required: true }],
            async execute(_args, context) {
                if (!active) return;
                const credential = getCredential();
                if (sunbirdGifTeamsAccess(credential) < 4) return reply(context, "Associez un code autorisant le partage de GIF.");
                const accountId = currentAccount(context);
                if (!accountId || session?.accountId !== accountId) return reply(context, "Compte Discord actif indisponible.");
                if (teamAction) return reply(context, "Une action Teams GIF est déjà en cours.");
                const ticket = {};
                teamAction = ticket;
                const valid = () => active && getCredential() === credential && teamAction === ticket && currentAccount(context) === accountId;
                const report = (message: string) => reply(context, message);
                try {
                    const file = context.options?.fichier;
                    const selection = await chooseFileSharing(readFileSharingDraft(file, isFolderExport(file), report), valid, report);
                    if (!selection || !valid()) return;
                    const { viewerId, teams } = await client.listTeams();
                    if (!valid()) return;
                    if (!teams.length) return report("Créez ou rejoignez une team pour partager des GIF.");
                    const chosen = await host.ui.choose?.({
                        title: "Partager des GIF",
                        options: teams.map((team, index) => `${index + 1}. ${team.name}`)
                    });
                    if (!valid() || chosen === undefined || !Number.isInteger(chosen) || chosen < 0 || !teams[chosen]) return;
                    await applySharing(teams[chosen].id, viewerId, selection, valid, report);
                } catch (error) {
                    if (valid()) sharingError(error, report);
                } finally {
                    if (teamAction === ticket) teamAction = null;
                }
            }
        });
    }

    async function shareLocalFile(teamId: string, viewerId: string) {
        const credential = getCredential();
        const accountId = session?.accountId;
        const selectedView = displayedView;
        const choose = host.ui.chooseLocalFile?.bind(host.ui);
        if (!active || !choose || !accountId || accountId !== currentAccount() || sunbirdGifTeamsAccess(credential) < 4
            || !selectedView || selectedView !== view || teamAction) return;
        const ticket = {};
        teamAction = ticket;
        const valid = () => active && getCredential() === credential && accountId === currentAccount()
            && selectedView === view && selectedView === displayedView && teamAction === ticket;
        try {
            let bytes: Uint8Array | null;
            try { bytes = await choose({ maxBytes: maxSunbirdGifFolderExportBytes }); }
            catch { if (valid()) toast("Impossible d’ouvrir ce fichier GIF."); return; }
            if (!(bytes instanceof Uint8Array)) return;
            let draft: ReturnType<typeof readFileSharingDraft>;
            try {
                if (!valid()) return;
                if (!bytes.byteLength || bytes.byteLength > maxSunbirdGifFolderExportBytes) return toast("Choisissez un fichier GIF de 1 Mio au maximum.");
                draft = readFileSharingDraft({ data: bytes }, isJsonExport(bytes), toast);
            } finally { bytes.fill(0); }
            const selection = await chooseFileSharing(draft, valid, toast);
            if (selection && valid() && await applySharing(teamId, viewerId, selection, valid, toast) && valid()) showTeam(teamId, viewerId);
        } catch (error) {
            if (valid()) sharingError(error, toast);
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    async function stopSharing(team: TeamDetail, viewerId: string) {
        const credential = getCredential();
        const linked = session;
        const selectedView = displayedView;
        if (!active || !canReadTeamsView(linked) || sunbirdGifTeamsAccess(credential) < 4
            || !selectedView || selectedView !== view || teamAction) return;
        const ticket = {};
        teamAction = ticket;
        const valid = () => active && getCredential() === credential && canReadTeamsView(linked)
            && selectedView === view && selectedView === displayedView && teamAction === ticket;
        try {
            if (await applySharing(team.id, viewerId, null, valid, toast) && valid()) showTeam(team.id, viewerId, team.name);
        } catch (error) {
            if (valid()) sharingError(error, toast);
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    async function shareNativeFolder(teamId: string, viewerId: string) {
        const credential = getCredential();
        const accountId = session?.accountId;
        const selectedView = displayedView;
        if (!active || !folderTools || !accountId || sunbirdGifTeamsAccess(credential) < 4
            || !selectedView || selectedView !== view || teamAction) return;
        const ticket = {};
        teamAction = ticket;
        const valid = () => active && getCredential() === credential && selectedView === view
            && selectedView === displayedView && teamAction === ticket;
        try {
            const selection = await folderTools.chooseForSharing(accountId, valid);
            if (selection && valid()) await applySharing(teamId, viewerId, selection, valid, toast);
        } catch (error) {
            if (valid()) sharingError(error, toast);
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    async function shareSelectedFavorites(team: TeamDetail, viewerId: string) {
        const credential = getCredential();
        const linked = session;
        const selectedView = displayedView;
        const member = team.members.find(item => item.id === viewerId);
        if (!active || !nativeGifSelection || !reader || !linked?.accountId || !member
            || sunbirdGifTeamsAccess(credential) < 4 || currentAccount() !== linked.accountId
            || !selectedView || selectedView !== view || teamAction) return;
        const accountId = linked.accountId;
        const ticket = teamAction = {};
        const valid = () => active && session === linked && getCredential() === credential && activeLink(linked.link, accountId)
            && currentAccount() === accountId && selectedView === view && selectedView === displayedView && teamAction === ticket;
        let updated = false;
        try {
            const ownSharing = await client.getOwnSharing(team.id);
            if (!valid()) return;
            const unchanged = (candidate: TeamDetail) => {
                const nextMember = candidate.members.find(item => item.id === viewerId);
                return candidate.id === team.id && candidate.name === team.name && candidate.role === team.role
                    && candidate.sharingRevision === ownSharing.revision && candidate.mode === ownSharing.mode
                    && nextMember?.displayName === member.displayName && nextMember.role === member.role;
            };
            if (!unchanged(team)) return toast(staleSelection);
            const favorites = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
            if (!favorites || !valid()) return;
            const gifs = await nativeGifSelection.choose(favorites.gifs, ownSharing.mode === "manual" ? ownSharing.gifs : [], valid);
            if (!gifs || !valid()) return;
            updated = await applySharing(team.id, viewerId, { gifs }, valid, toast, {
                teamIsUnchanged: unchanged,
                async favoritesAreUnchanged() {
                    const latest = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
                    return latest && confirmedNativeGifSelection(gifs, latest.gifs);
                }
            }) === true;
        } catch (error) {
            if (valid()) sharingError(error, toast);
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
        if (updated && session === linked && view === selectedView && displayedView === selectedView) showTeam(team.id, viewerId);
    }

    async function recoverPublishedFolder(team: TeamDetail, viewerId: string) {
        const credential = getCredential();
        const linkedSession = session;
        const selectedView = displayedView;
        if (!active || !folderTools || !linkedSession?.accountId || sunbirdGifTeamsAccess(credential) < 4
            || !team.members.some(member => member.id === viewerId) || team.mode === "off"
            || !selectedView || selectedView !== view || teamAction) return;
        const { link, accountId } = linkedSession;
        const ticket = {};
        teamAction = ticket;
        const valid = () => active && session === linkedSession && getCredential() === credential && activeLink(link, accountId)
            && selectedView === view && selectedView === displayedView && teamAction === ticket;
        try {
            await folderTools.restorePublished(accountId, valid, {
                teamId: team.id,
                suggestedName: team.name,
                read: () => client.getOwnSharing(team.id)
            }, toast);
        } catch (error) {
            if (valid()) sharingError(error, toast);
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    async function startNativeSharing(team: TeamDetail, viewerId: string, fromFolder = false) {
        const credential = getCredential();
        const linkedSession = session;
        const accountId = linkedSession?.accountId;
        const member = team.members.find(item => item.id === viewerId);
        const selectedView = displayedView;
        const showSheet = host.ui.showSheet?.bind(host.ui);
        if (!active || !autoShare || !accountId || !member || !showSheet || sunbirdGifTeamsAccess(credential) < 4
            || !selectedView || selectedView !== view || teamAction || autoShare.has(team.id)) return;
        const { link } = linkedSession;
        if (link.cloud && !link.cloud.authorization()) return toast("Réassociez Teams GIF avec le Cloud pour publier vos favoris.");
        const ticket = {};
        teamAction = ticket;
        const linked = () => activeLink(link, accountId);
        const valid = () => linked() && session === linkedSession && selectedView === view
            && selectedView === displayedView && teamAction === ticket;
        try {
            const source = fromFolder ? await folderTools?.chooseForAutomaticSharing(accountId, valid) : undefined;
            if (!valid() || (fromFolder && !source)) return;
            const description = source
                ? `Les favoris du dossier « ${source.name} » remplaceront votre partage dans cette team. Les modifications de ce dossier y seront répercutées`
                : "Les liens publics de vos favoris Discord remplaceront votre partage dans cette team. Vos ajouts et retraits y seront répercutés";
            const authority = publicationAuthority(link, accountId);
            const choice = await showSheet({
                title: team.name,
                text: description + " tant que cette association est active. Arrêter la publication conserve le dernier partage."
                    + (authority ? "\n\nLa reprise sur ce PC continue après redémarrage avec la même association Cloud." : ""),
                options: authority
                    ? ["Partager pour cette session", "Partager et reprendre sur ce PC", "Annuler"]
                    : ["Partager automatiquement", "Annuler"]
            });
            if ((choice !== 0 && !(choice === 1 && authority)) || !valid()) return;
            if (!forgetPublication(accountId, team.id)) return;
            const count = await autoShare.start({
                accountId, teamId: team.id, folderId: source?.id, displayName: member.displayName, revision: team.sharingRevision,
                select: source?.select, valid: linked,
                ...(authority && choice === 1 ? publicationCallbacks(authority, team.id, source?.id ?? null) : {})
            }, valid);
            if (!valid()) return;
            if (count === undefined) toast("Le compte Discord actif n’a pas pu être vérifié.");
            else {
                toast(`Publication automatique activée · ${count} GIF.`);
                showTeam(team.id, viewerId);
            }
        } catch (error) {
            if (valid()) sharingError(error, toast);
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    async function manageTeam(team: TeamDetail, viewerId: string, action: "leave" | "remove" | "delete") {
        const credential = getCredential();
        const selectedView = displayedView;
        const showSheet = host.ui.showSheet?.bind(host.ui);
        if (!active || sunbirdGifTeamsAccess(credential) < 5 || !showSheet || !selectedView || selectedView !== view || teamAction) return;
        if (action === "leave" ? team.role !== "member" : team.role !== "owner") return;
        const ticket = {};
        teamAction = ticket;
        const valid = () => active && getCredential() === credential && selectedView === view && selectedView === displayedView && teamAction === ticket;
        try {
            const members = team.members.filter(member => member.role === "member" && member.id !== viewerId);
            let member: (typeof members)[number] | undefined;
            if (action === "remove") {
                if (!members.length) return;
                const index = await host.ui.choose?.({
                    title: "Choisir le membre à retirer",
                    options: members.map((item, index) => `${index + 1}. ${item.displayName}`)
                });
                if (index === undefined || !Number.isInteger(index) || index < 0 || !valid()) return;
                member = members[index];
                if (!member) return;
            }
            const label = action === "delete" ? "Supprimer la team" : action === "leave" ? "Quitter la team" : "Retirer le membre";
            const text = action === "delete"
                ? "La team et les collections qu’elle héberge seront supprimées pour tous ses membres."
                : member ? `${member.displayName} perdra l’accès à cette team et sa collection partagée y sera retirée.`
                    : "Votre collection partagée dans cette team sera retirée. Pour revenir, une nouvelle invitation sera nécessaire.";
            const confirmed = await showSheet({ title: team.name, text, options: [label, "Annuler"] });
            if (confirmed !== 0 || !valid()) return;
            if (action !== "remove") {
                autoShare?.stop(team.id);
                nativeImport?.stop(team.id);
                issuedInvites.delete(team.id);
                const accountId = session?.accountId;
                forgetPublication(accountId, team.id);
                if (accountId) forgetImport(accountId, team.id);
            }
            if (action === "delete") await client.deleteTeam(team.id);
            else if (action === "leave") await client.leaveTeam(team.id);
            else if (member) await client.removeMember(team.id, member.id);
            if (!valid()) return;
            toast(action === "delete" ? "Team supprimée." : action === "leave" ? "Vous avez quitté la team." : "Membre retiré.");
            closePage();
            if (action === "remove") showTeam(team.id, viewerId);
            else showTeams();
        } catch (error) {
            if (!valid()) return;
            if (error instanceof SunbirdGifTeamsError && error.code === "unauthorized") expireSession();
            toast(error instanceof SunbirdGifTeamsError && error.code !== "unavailable" && error.code !== "invalid_response"
                ? error.message : "Impossible de confirmer cette action. Vérifiez la liste de vos teams avant de réessayer.");
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    function present(page: Page, expectedView: number, stillBound: () => boolean) {
        const isCurrent = () => stillBound() && view === expectedView;
        closePage();
        if (!isCurrent()) return;
        const canInteract = () => displayedView === expectedView && isCurrent();
        const spec: Page = {
            title: page.title,
            ...(host.ui.supportsRevocablePageOnClose === true && page.onClose && {
                onClose() { if (canInteract()) page.onClose?.(); }
            }),
            sections: page.sections.map(section => {
                if (section.type === "text" || section.type === "image") return section;
                if (section.type === "input") return {
                    ...section,
                    onSubmit(text) { if (canInteract()) section.onSubmit(text); }
                };
                return {
                    ...section,
                    buttons: section.buttons.map(button => ({
                        ...button,
                        onPress() { if (displayedView === expectedView && stillBound()) button.onPress(); }
                    }))
                };
            })
        };
        const shown = typeof host.ui.openRevocablePage === "function" ? host.ui.openRevocablePage(spec) : host.ui.openPage(spec);
        if (!isCurrent()) {
            retirePage(shown);
            return;
        }
        currentPage = shown;
        displayedView = expectedView;
    }

    function advanceView() {
        nativeImport?.cancelPending();
        return ++view;
    }

    function closeTeamsView() { advanceView(); closePage(); }

    async function open(load: (resultView: number) => Promise<Page>, available = () => true, loadingTitle?: string) {
        if (!active || !available()) return;
        nativeGifSelection?.revoke();
        folderTools?.revokeManagement();
        const token = getCredential();
        const expectedSession = sessionVersion;
        const nextView = advanceView();
        const stillBound = () => active && getCredential() === token && sessionVersion === expectedSession && available();
        const showLoading = token ? loadingTitle : undefined;
        try {
            if (showLoading) {
                present({ title: showLoading, sections: [
                    { type: "text", text: "Actualisation de Teams GIF…" },
                    { type: "buttons", buttons: [{ label: "Annuler l’actualisation", onPress: closeTeamsView }] }
                ], onClose: closeTeamsView }, nextView, stillBound);
                if (!stillBound() || !stillViewing(nextView)) return;
            }
            const resultView = showLoading ? nextView + 1 : nextView;
            const page = token ? await load(resultView) : {
                title,
                sections: pairingSections(),
                onClose: closeTeamsView
            };
            if (stillBound() && view === nextView) {
                if (showLoading) advanceView();
                present(page, resultView, stillBound);
            }
            else if (showLoading && stillViewing(nextView)) closeTeamsView();
        } catch (error) {
            if (stillBound() && view === nextView) {
                if (error instanceof SunbirdGifTeamsError && error.code === "unauthorized") expireSession();
                else if (showLoading && stillViewing(nextView)) closeTeamsView();
                try { host.ui.toast(error instanceof SunbirdGifTeamsError ? error.message : "Impossible d’ouvrir Teams GIF."); } catch { }
            } else if (showLoading && stillViewing(nextView)) closeTeamsView();
        }
    }

    function canReadTeamsView(linked: BoundSession | null) {
        return !linked || (session === linked
            && (!linked.accountId || !hasAccountLocation || currentAccount() === linked.accountId)
            && (!linked.link.cloud || Boolean(linked.link.cloud.authorization())));
    }

    function refreshButton(label: string, onPress: () => void): Button {
        return { label, onPress() { if (!teamAction && !pairing) onPress(); } };
    }

    function teamsReadFailure(error: unknown, heading: string, retry: () => void, back?: () => void): Page {
        if (!(error instanceof SunbirdGifTeamsError) || !["unavailable", "rate_limited", "invalid_response", "not_found"].includes(error.code)) throw error;
        const buttons: Button[] = [];
        if (error.code !== "not_found" || !back) buttons.push(refreshButton("Réessayer", retry));
        if (back) buttons.push({ label: "Mes teams", onPress: back });
        return { title: heading, sections: [
            { type: "text", text: error.message }, { type: "buttons", buttons }
        ], onClose: closeTeamsView };
    }

    function folderButtons(accountId: string | undefined): Button[] {
        if (!folderTools || !accountId) return [];
        const buttons: Button[] = [{
            label: "Mes dossiers GIF",
            onPress() {
                const selectedView = displayedView;
                const stillViewing = () => active && selectedView === view && selectedView === displayedView;
                void folderTools.manageFolders(accountId, stillViewing, toast, () => {
                    if (!stillViewing() || currentAccount() !== accountId) return;
                    const insertionView = advanceView();
                    closePage();
                    return () => active && view === insertionView && displayedView === 0 && currentAccount() === accountId;
                });
            }
        }];
        if (importGifFolder) buttons.push({
            label: "Importer un dossier GIF",
            onPress() {
                const selectedView = displayedView;
                void importGifFolder(() => selectedView === view && selectedView === displayedView && currentAccount() === accountId);
            }
        });
        return buttons;
    }

    function supportsNativeForms() {
        return host.ui.supportsRevocablePageInput === true && typeof host.ui.openRevocablePage === "function";
    }

    function showPairingForm(accountId: string) {
        const version = sessionVersion;
        const stillBound = () => active && sessionVersion === version && currentAccount() === accountId && !getCredential();
        if (!stillBound()) return;
        const formView = advanceView();
        present({ title: "Associer Teams GIF", sections: [{
            type: "input", label: "Code d’association Teams GIF", maxLength: 31,
            onSubmit(text) {
                const code = text.trim();
                if (!validPairingCode(code)) return toast("Vérifiez le code d’association Teams GIF.");
                void pairWithCode(code, accountId, () => displayedView === formView && view === formView && stillBound(), toast,
                    () => { toast("Teams GIF associé."); showTeams(); },
                    "Impossible d’associer Teams GIF. Vérifiez le code avant de réessayer.");
            }
        }, { type: "buttons", buttons: [{ label: "Retour aux teams", onPress: showTeamList }] }] }, formView, stillBound);
    }

    function pairingSections(): Section[] {
        const accountId = backpackAccount;
        const folders = folderButtons(accountId);
        const pairingAccount = currentAccount();
        const codeButton: Button[] = supportsNativeForms() && pairingAccount
            ? [{ label: "Associer avec un code", onPress: () => showPairingForm(pairingAccount) }] : [];
        const cloud = accountId && cloudAccess?.get(accountId);
        if (accountId && cloud && typeof host.ui.showSheet === "function") {
            const buttons: Button[] = [{
                label: "Associer avec le Cloud",
                onPress() { void pairWithCloud(accountId, toast); }
            }];
            if (cloud.accountId === accountId && pairingAccount === accountId && host.ui.supportsRevocablePageOnClose === true
                && typeof host.ui.openRevocablePage === "function") buttons.push({
                label: "Retrouver mes teams Classic",
                onPress() { void recoverClassicTeams(accountId, displayedView); }
            });
            try {
                if (consent?.read(accountId, cloud)) buttons.push({
                    label: "Oublier l’association automatique",
                    onPress: () => disconnect(accountId)
                });
            } catch { }
            return [{ type: "buttons", buttons: [...buttons, ...codeButton, ...folders] }];
        }
        if (codeButton.length) return [{ type: "buttons", buttons: [...codeButton, ...folders] }];
        let text = "L’association Teams GIF nécessite une version de Sunbird qui permet de saisir le code.";
        if (typeof host.commands?.register === "function") {
            text = cloudAccess && typeof host.ui.showSheet === "function"
                ? "Utilisez la commande locale /midnightcord-teams-cloud avec une session Cloud directe, ou /midnightcord-teams avec un code d’association."
                : "Utilisez la commande locale /midnightcord-teams dans le composeur avec un code d’association.";
        }
        return [{ type: "text", text }, ...buttonList("Favoris Discord", folders)];
    }

    function showTeams() {
        const credential = getCredential();
        if (credential && session?.accountId) {
            void restorePublications(session.accountId, session);
            void restoreNativeImports(session, session.accountId);
        }
        showTeamList();
        if (!credential && displayedView !== 0 && displayedView === view) {
            if (renewing) renewing.requestedView = displayedView;
            else if (backpackAccount) void resumeRemembered(backpackAccount, displayedView);
        }
    }

    function disconnect(accountId: string | undefined) {
        if (accountId) {
            try { consent?.forget(accountId); }
            catch { toast("Association arrêtée. Le choix de reprise n’a pas pu être retiré."); }
            forgetPublication(accountId);
            forgetImport(accountId);
        }
        clearSession();
        showTeamList();
    }

    function showMembershipForm(action: MembershipRequest["action"], accountId: string) {
        const bound = session;
        const showSheet = host.ui.showSheet?.bind(host.ui);
        const stillBound = () => active && session === bound && sunbirdGifTeamsAccess(getCredential()) >= 2 && currentAccount() === accountId;
        if (!bound || bound.accountId !== accountId || !showSheet || !stillBound()) return;

        const creating = action === "create";
        const heading = creating ? "Créer une team GIF" : "Rejoindre une team GIF";
        const back: Section = { type: "buttons", buttons: [{ label: "Retour aux teams", onPress: showTeamList }] };
        const firstView = advanceView();
        present({ title: heading, sections: [{
            type: "input", label: "Votre pseudo dans la team", maxLength: 80,
            onSubmit(text) {
                let pseudo: string;
                try { pseudo = readSunbirdGifTeamsText(text, 80); }
                catch { return toast("Saisissez un pseudo de 1 à 80 caractères."); }

                const formView = advanceView();
                present({ title: heading, sections: [{
                    type: "input", label: creating ? "Nom de la team" : "Code d’invitation", maxLength: creating ? 64 : 71,
                    onSubmit(text) {
                        let value: string;
                        try {
                            value = creating ? readSunbirdGifTeamsText(text, 64) : readSunbirdGifTeamInvitation(text.trim()).code;
                        } catch {
                            return toast(creating ? "Saisissez un nom de 1 à 64 caractères." : "Vérifiez le code d’invitation.");
                        }
                        void manageMembership({
                            action, value, pseudo, account: currentAccount, report: toast, refresh: showTeamList,
                            current: () => stillBound() && displayedView === formView && view === formView,
                            async confirm() {
                                const choice = await showSheet({
                                    title: heading,
                                    text: creating ? "Créer « " + value + " » avec le pseudo « " + pseudo + " » ?"
                                        : "Utiliser cette invitation avec le pseudo « " + pseudo + " » ?",
                                    options: [creating ? "Créer la team" : "Rejoindre la team", "Annuler"]
                                });
                                return choice === 0;
                            }
                        });
                    }
                }, back] }, formView, stillBound);
            }
        }, back] }, firstView, stillBound);
    }

    function showTeamList(verified?: TeamsResponse, refresh = false) {
        const linkedSession = session;
        const hadPage = displayedView !== 0;
        const reload = () => showTeamList(undefined, true);
        void open(async () => {
            let listing: TeamsResponse;
            try { listing = verified ?? await client.listTeams(); }
            catch (error) {
                if (refresh || !hadPage) return teamsReadFailure(error, title, reload);
                throw error;
            }
            const { viewerId, teams } = listing;
            const sections: Section[] = teams.length
                ? buttonList("Mes teams", teams.map(team => ({ label: team.name, onPress: () => showTeam(team.id, viewerId) })))
                : [{ type: "text", text: "Vous n’avez pas de team GIF pour le moment." }];
            sections.unshift({ type: "buttons", buttons: [refreshButton("Actualiser mes teams", reload)] });
            const linked = session;
            const accountId = linked?.accountId;
            if (linked?.link.temporaryRecovery && teams.length && accountId && currentAccount() === accountId
                && sunbirdGifTeamsAccess(linked.token) === 1 && typeof host.ui.showSheet === "function") {
                sections.push({ type: "buttons", buttons: [{
                    label: "Activer la gestion de mes partages",
                    onPress() { void enableRecoveredSharing(linked, viewerId, displayedView); }
                }] });
            }
            if (linked && accountId && nativeImportAccount(linked) === accountId && nativeImport) {
                const enabled = new Set(savedImports(linked, accountId).filter(receipt => receipt.viewerId === viewerId).map(receipt => receipt.teamId));
                const remaining = teams.filter(team => !enabled.has(team.id) && !nativeImport.isEnabled(team.id));
                const options: Button[] = [];
                if (remaining.length) options.push({
                    label: "Activer l’ajout aux favoris pour toutes mes teams",
                    onPress() { void startAllNativeImports(linked, accountId, viewerId, remaining); }
                });
                if (enabled.size || nativeImport.isEnabled()) options.push({
                    label: "Arrêter l’ajout aux favoris pour toutes mes teams",
                    onPress() {
                        if (nativeImportAccount(linked) !== accountId || !displayedView || displayedView !== view || teamAction) return;
                        nativeImport.stop();
                        forgetImport(accountId);
                        showTeamList();
                    }
                });
                if (options.length) sections.push({ type: "buttons", title: "GIF reçus dans les favoris Discord", buttons: options });
            }
            if (accountId && supportsNativeForms() && typeof host.ui.showSheet === "function"
                && currentAccount() === accountId && sunbirdGifTeamsAccess(getCredential()) >= 2) {
                sections.push({ type: "buttons", buttons: [
                    { label: "Créer une team", onPress: () => showMembershipForm("create", accountId) },
                    { label: "Rejoindre une team", onPress: () => showMembershipForm("join", accountId) }
                ] });
            }
            sections.push({ type: "buttons", buttons: [{
                label: session?.link.resumeScope ? "Dissocier Teams GIF" : "Dissocier cette session",
                onPress() { disconnect(session?.link.temporaryRecovery ? undefined : session?.accountId); }
            }, ...folderButtons(session?.accountId ?? backpackAccount)] });
            return { title, sections, onClose: closeTeamsView };
        }, () => canReadTeamsView(linkedSession), refresh ? title : undefined);
    }

    async function startAllNativeImports(linked: BoundSession, accountId: string, viewerId: string, teams: readonly TeamSummary[]) {
        const selectedView = displayedView;
        const showSheet = host.ui.showSheet?.bind(host.ui);
        const selected = new Set(teams.map(team => team.id));
        if (!nativeImport || !showSheet || !selectedView || selectedView !== view || teamAction
            || nativeImportAccount(linked) !== accountId || !selected.size || selected.size !== teams.length) return;
        const ticket = {};
        teamAction = ticket;
        const isCurrent = () => nativeImportAccount(linked) === accountId && selectedView === view
            && selectedView === displayedView && teamAction === ticket;
        const authority = importAuthority(linked, accountId);
        try {
            const choice = await showSheet({
                title: "Ajouter les GIF reçus aux favoris Discord",
                text: "Les GIF reçus dans les équipes suivantes seront ajoutés aux favoris de ce compte Discord.\n\n"
                    + teams.map(({ name }) => "• " + name.replace(/\p{Bidi_Control}/gu, "")).join("\n")
                    + "\n\nL’arrêt de l’ajout conserve vos favoris existants.",
                options: authority ? ["Activer pour cette session", "Activer et reprendre sur ce PC", "Annuler"]
                    : ["Activer l’ajout automatique", "Annuler"]
            });
            if ((choice !== 0 && !(choice === 1 && authority)) || !isCurrent()) return;
            const current = await client.listTeams();
            if (!isCurrent()) return;
            if (current.viewerId !== viewerId || teams.some(team => !current.teams.some(item => item.id === team.id && item.name === team.name))) {
                toast("Vos teams ont changé. Vérifiez la liste avant d’activer l’ajout.");
                showTeamList();
                return;
            }
            const existing = new Set(savedImports(linked, accountId).filter(receipt => receipt.viewerId === viewerId).map(receipt => receipt.teamId));
            let failedToRemember = false;
            for (const teamId of selected) {
                if (!isCurrent()) return;
                if (nativeImport.isEnabled(teamId) || existing.has(teamId)) continue;
                let remembered = false;
                if (choice === 1 && authority) {
                    try { remembered = importConsent?.remember(accountId, authority.cloud, { teamId, viewerId, scope: authority.scope }) === true; }
                    catch { }
                    failedToRemember ||= !remembered;
                }
                if ((!isCurrent() || !startNativeImport(linked, { accountId, teamId, viewerId }, undefined, remembered)) && remembered) {
                    forgetImport(accountId, teamId);
                }
            }
            if (!isCurrent()) return;
            if (failedToRemember) toast("Certaines autorisations n’ont pu être enregistrées que pour cette session.");
            showTeamList();
        } catch (error) {
            if (!isCurrent()) return;
            if (error instanceof SunbirdGifTeamsError && error.code === "unauthorized") expireSession();
            toast("Impossible d’activer l’ajout automatique de ces GIF aux favoris Discord.");
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    async function exportReceivedCollection(teamId: string, viewerId: string, memberId: string, destination: GifCollectionDestination) {
        const linked = session;
        const credential = getCredential();
        const accountId = linked?.accountId;
        const selectedView = displayedView;
        const showSheet = host.ui.showSheet?.bind(host.ui);
        if (!active || !linked || !credential || !showSheet || !selectedView || selectedView !== view || teamAction) return;
        const save = destination === "file" && typeof host.ui.offerFileDownload === "function" ? host.ui.offerFileDownload.bind(host.ui) : undefined;
        if (destination === "file" && !save) return;
        if (destination !== "clipboard" && (!accountId || currentAccount() !== accountId || !host.ui.supportsRevocablePageOnClose
            || typeof host.ui.openRevocablePage !== "function")) return;
        const ticket = {};
        teamAction = ticket;
        const isCurrent = () => active && canReadTeamsView(linked) && getCredential() === credential && selectedView === view
            && selectedView === displayedView && teamAction === ticket;
        try {
            const output = save ? { save } : destination === "folder"
                ? { copyFolder: host.ui.copy.bind(host.ui) } : { copy: host.ui.copy.bind(host.ui) };
            const result = await exportSunbirdReceivedGifLinks({ client, teamId, viewerId, memberId, isCurrent, ui: { showSheet, ...output } });
            if (result && isCurrent()) {
                if (destination === "folder") return toast("JSON copié. Colle-le dans « Mes dossiers GIF » → « Importer des dossiers GIF ».");
                const action = destination === "file" ? "enregistré" : "copié";
                toast(result.count === 1 ? `Lien GIF ${action}.` : `${result.count} liens GIF ${action}s.`);
            }
        } catch (error) {
            if (!isCurrent()) return;
            if (error instanceof SunbirdGifTeamsError && error.code === "unauthorized") expireSession();
            toast(error instanceof SunbirdReceivedGifExportError ? error.message : "Impossible d’exporter les GIF reçus.");
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    function showReceived(teamId: string, viewerId: string) {
        void open(async () => {
            const team = await client.getTeam(teamId);
            const members = getReceivedGifMembers(team, viewerId);
            const showAgain = () => showReceived(teamId, viewerId);
            const buttons: Button[] = [{ label: "Revenir à la team", onPress: () => showTeam(teamId, viewerId) }];
            const linked = session;
            const accountId = nativeImportAccount(linked);
            if (linked && accountId && nativeImport && team.members.some(member => member.id === viewerId)) {
                const enabled = nativeImport.isEnabled(teamId) || savedImports(linked, accountId).some(receipt => receipt.teamId === teamId);
                buttons.push({
                    label: enabled ? "Arrêter l’ajout automatique aux favoris Discord" : "Ajouter automatiquement aux favoris Discord",
                    onPress() { void toggleNativeImport(team, viewerId); }
                });
            }
            return { title: "GIF reçus", onClose: closeTeamsView, sections: [
                { type: "buttons", buttons },
                ...(members.length ? buttonList("Derniers partages mis à jour", members.map(member => ({
                    label: `${member.displayName} · ${member.gifCount}`,
                    onPress: () => showGifs(teamId, member.displayName, 0, showAgain, {
                        viewerId,
                        memberId: member.id,
                        exportCollection(destination) { void exportReceivedCollection(teamId, viewerId, member.id, destination); }
                    })
                }))) : [{ type: "text" as const, text: "Aucun autre membre ne partage de GIF." }])
            ] };
        });
    }

    async function toggleNativeImport(team: TeamDetail, viewerId: string) {
        const linked = session;
        const accountId = nativeImportAccount(linked);
        const selectedView = displayedView;
        const showSheet = host.ui.showSheet?.bind(host.ui);
        if (!nativeImport || !linked || !accountId || !showSheet || !selectedView || selectedView !== view
            || !team.members.some(member => member.id === viewerId) || teamAction) return;
        if (nativeImport.isEnabled(team.id) || savedImports(linked, accountId).some(receipt => receipt.teamId === team.id)) {
            nativeImport.stop(team.id);
            forgetImport(accountId, team.id);
            showReceived(team.id, viewerId);
            return;
        }
        const ticket = {};
        teamAction = ticket;
        const linkedAccount = () => nativeImportAccount(linked) === accountId;
        const confirmIsCurrent = () => linkedAccount() && selectedView === view && selectedView === displayedView && teamAction === ticket;
        try {
            const authority = importAuthority(linked, accountId);
            const choice = await showSheet({
                title: team.name,
                text: "Les GIF partagés par les autres membres seront ajoutés aux favoris Discord de ce compte. "
                    + (authority ? "Vous pouvez reprendre l’ajout sur cet appareil après redémarrage avec la même association Cloud. "
                        : linked.link.resumeScope ? "L’ajout reprend après renouvellement de cette association Cloud. "
                            : "L’ajout reste actif jusqu’à la fin de cette session Teams GIF. ")
                    + "Vous pouvez l’arrêter depuis cette page.",
                options: authority ? ["Activer pour cette session", "Activer et reprendre sur ce PC", "Annuler"]
                    : ["Activer l’ajout automatique", "Annuler"]
            });
            if ((choice !== 0 && !(choice === 1 && authority)) || !confirmIsCurrent()) return;
            let remembered = false;
            if (choice === 1 && authority) {
                try { remembered = importConsent?.remember(accountId, authority.cloud, { teamId: team.id, viewerId, scope: authority.scope }) === true; }
                catch { }
                if (!remembered) toast("L’ajout est activé pour cette session. La reprise n’a pas pu être enregistrée.");
            }
            if (confirmIsCurrent() && startNativeImport(linked, { accountId, teamId: team.id, viewerId }, undefined, remembered)) {
                showReceived(team.id, viewerId);
            } else if (remembered) forgetImport(accountId, team.id);
        } catch {
            if (confirmIsCurrent()) toast("Impossible d’activer l’ajout automatique aux favoris Discord.");
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    function showTeam(teamId: string, viewerId: string, refresh?: string, unchangedTeam?: TeamDetail) {
        const linkedSession = session;
        void open(async resultView => {
            let team: TeamDetail;
            try { team = unchangedTeam ?? await client.getTeam(teamId); }
            catch (error) {
                if (error instanceof SunbirdGifTeamsError && error.code === "not_found" && session === linkedSession) issuedInvites.delete(teamId);
                if (refresh) return teamsReadFailure(error, refresh, () => showTeam(teamId, viewerId, refresh), showTeamList);
                throw error;
            }
            if (!team.members.some(member => member.id === viewerId)) {
                if (session === linkedSession) issuedInvites.delete(teamId);
                return teamsReadFailure(new SunbirdGifTeamsError("not_found"), refresh ?? title, () => showTeam(teamId, viewerId), showTeamList);
            }
            const back = () => showTeam(teamId, viewerId);
            const sections: Section[] = [
                { type: "buttons", buttons: [
                    { label: "Mes teams", onPress: showTeams },
                    refreshButton("Actualiser cette team", () => showTeam(teamId, viewerId, team.name)),
                    { label: "GIF reçus", onPress: () => showReceived(teamId, viewerId) },
                    { label: `Tous les GIF · ${team.gifCount}`, onPress: () => showGifs(teamId, team.name, 0, back, { team, viewerId }) }
                ] },
                ...buttonList("Membres", team.members.map(member => ({
                    label: `${member.displayName} · ${member.gifCount}`, onPress: () => showGifs(teamId, member.displayName, 0, back, { team, viewerId, memberId: member.id })
                })))
            ];
            const access = sunbirdGifTeamsAccess(getCredential());
            const invite = linkedSession && currentInvitation(team, viewerId, linkedSession);
            if (linkedSession && canManageInvitation(team, viewerId, linkedSession) && typeof host.ui.showSheet === "function") {
                if (invite) {
                    const expires = new Date(invite.expiresAt).toISOString().slice(0, 16).replace("T", " ");
                    sections.push({ type: "text", title: "Dernière invitation créée sur cet appareil", text: `Expire le ${expires} UTC.` });
                    void watchInvitationExpiry(team, viewerId, linkedSession, resultView, invite.expiresAt);
                }
                sections.push({ type: "buttons", title: "Invitation", buttons: [
                    ...(invite ? [{ label: "Copier le code d’invitation", onPress() {
                        if (!stillViewing(resultView) || teamAction) return;
                        if (currentInvitation(team, viewerId, linkedSession) === invite) copyInvitation(invite);
                        else if (canManageInvitation(team, viewerId, linkedSession)) showTeam(teamId, viewerId, undefined, team);
                    } }] : []),
                    { label: invite ? "Renouveler l’invitation" : "Créer une invitation", onPress() { void manageInvite(team, viewerId, false); } },
                    { label: "Révoquer l’invitation", onPress() { void manageInvite(team, viewerId, true); } }
                ] });
            }
            if (access >= 4 && typeof host.ui.showSheet === "function") {
                const buttons: Button[] = [];
                if (nativeGifSelection && session?.accountId && session.accountId === currentAccount()
                    && team.members.some(member => member.id === viewerId)) buttons.push({
                    label: "Choisir mes favoris à partager",
                    onPress() { void shareSelectedFavorites(team, viewerId); }
                });
                if (session?.accountId && session.accountId === currentAccount() && typeof host.ui.chooseLocalFile === "function"
                    && typeof host.ui.choose === "function" && team.members.some(member => member.id === viewerId)) buttons.push({
                    label: "Partager un fichier de GIF",
                    onPress() { void shareLocalFile(teamId, viewerId); }
                });
                if (folderTools && session?.accountId) buttons.push({
                    label: "Partager un dossier GIF",
                    onPress() { void shareNativeFolder(teamId, viewerId); }
                });
                if (autoShare && session?.accountId) {
                    const { accountId, link } = session;
                    const authority = publicationAuthority(link, accountId);
                    const remembered = authority && savedPublications(authority).some(receipt => receipt.teamId === teamId);
                    if (autoShare.has(teamId) || remembered) buttons.push({
                        label: "Arrêter la publication automatique",
                        onPress() {
                            autoShare.stop(teamId);
                            forgetPublication(accountId, teamId);
                            back();
                        }
                    });
                    else {
                        buttons.push({
                            label: "Partager automatiquement mes favoris",
                            onPress() { void startNativeSharing(team, viewerId); }
                        });
                        if (folderTools) buttons.push({
                            label: "Synchroniser un dossier GIF",
                            onPress() { void startNativeSharing(team, viewerId, true); }
                        });
                    }
                }
                if (folderTools && session?.accountId && team.mode !== "off" && team.members.some(member => member.id === viewerId)) buttons.push({
                    label: "Récupérer mon partage en dossier GIF",
                    onPress() { void recoverPublishedFolder(team, viewerId); }
                });
                if (team.mode !== "off") buttons.push({
                    label: "Désactiver mon partage",
                    onPress() { void stopSharing(team, viewerId); }
                });
                if (buttons.length) sections.push({ type: "buttons", title: "Mon partage", buttons });
            }
            if (access >= 5 && typeof host.ui.showSheet === "function") {
                sections.push({ type: "buttons", title: "Gestion de la team", buttons: team.role === "owner" ? [
                    ...(typeof host.ui.choose === "function" && team.members.some(member => member.role === "member")
                        ? [{ label: "Retirer un membre", onPress() { void manageTeam(team, viewerId, "remove"); } }] : []),
                    { label: "Supprimer la team", onPress() { void manageTeam(team, viewerId, "delete"); } }
                ] : [{ label: "Quitter la team", onPress() { void manageTeam(team, viewerId, "leave"); } }] });
            }
            return { title: team.name, sections, onClose: closeTeamsView };
        }, () => canReadTeamsView(linkedSession), refresh);
    }

    function copyGifLink(url: string) {
        try { host.ui.copy(url); host.ui.toast("Lien du GIF copié."); } catch { }
    }

    async function chooseGifLink(gif: GifPage["items"][number], current: () => boolean) {
        const credential = getCredential();
        const expectedView = displayedView;
        if (!credential || expectedView !== view || !current()) return;
        const hasDirectMedia = gif.src !== gif.url && /\.(?:gif|webp|avif|png|jpe?g|mp4|webm)$/i.test(gif.src.split("?", 1)[0]);
        if (!host.ui.showSheet || !hasDirectMedia) {
            copyGifLink(gif.url);
            return;
        }

        let selection: number;
        try {
            selection = await host.ui.showSheet({
                title: "Copier un lien de GIF",
                text: "Copiez l’adresse partagée par le membre ou l’adresse directe du fichier.",
                options: ["Copier le lien d’origine", "Copier le lien du média"]
            });
        } catch { return; }
        if (!active || expectedView !== view || displayedView !== expectedView || getCredential() !== credential || !current()) return;
        if (selection === 0) copyGifLink(gif.url);
        if (selection === 1) copyGifLink(gif.src);
    }

    async function addReceivedFavorite(gif: GifPage["items"][number], source: ReceivedGifSlot, selectedView: number) {
        const linked = session;
        const accountId = nativeImportAccount(linked);
        const showSheet = host.ui.showSheet?.bind(host.ui);
        if (!nativeImport || !linked || !accountId || !showSheet || teamAction || gif.memberId === source.viewerId
            || selectedView !== view || selectedView !== displayedView) return;

        const ticket = {};
        teamAction = ticket;
        const stillLinked = () => nativeImportAccount(linked) === accountId;
        const isCurrent = () => stillLinked() && selectedView === view && selectedView === displayedView && teamAction === ticket;
        const changed = () => toast("Ce partage a changé. Rouvrez le GIF avant de l’ajouter.");
        try {
            const choice = await showSheet({
                title: "Ajouter ce GIF aux favoris Discord",
                text: `${gif.title || "GIF partagé"} · ${gif.displayName}\n\nCe GIF sera ajouté aux favoris de votre compte Discord.`,
                options: ["Ajouter aux favoris Discord", "Annuler"]
            });
            if (choice !== 0 || !isCurrent()) return;
            const team = await client.getTeam(source.teamId);
            if (!isCurrent()) return;
            if (!getReceivedGifMembers(team, source.viewerId).some(member => member.id === gif.memberId)) return changed();
            const { items } = await client.getSharedGifs(source.teamId, { offset: source.offset, limit: 1, memberId: source.memberId });
            if (!isCurrent()) return;
            const [reviewed] = items;
            if (!reviewed || reviewed.id !== gif.id || reviewed.memberId !== gif.memberId || reviewed.url !== gif.url || reviewed.src !== gif.src
                || reviewed.width !== gif.width || reviewed.height !== gif.height || reviewed.format !== gif.format || reviewed.title !== gif.title) return changed();

            const result = await nativeImport.addOne({ accountId, valid: isCurrent, maySettleReceipt: stillLinked }, reviewed);
            if (!isCurrent()) return;
            if (result === "added" || result === "already-present") source.onConfirmed();
            if (result === "added") toast("GIF ajouté aux favoris Discord.");
            else if (result === "already-present") toast("Ce GIF est déjà dans vos favoris Discord.");
            else if (result === "reserved") toast("Un ajout de ce GIF a déjà été tenté. Vérifiez vos favoris Discord.");
            else if (result === "unsupported") toast("Cette version de Sunbird ne peut pas ajouter ce GIF aux favoris Discord.");
        } catch (error) {
            if (!isCurrent()) return;
            if (error instanceof SunbirdGifTeamsError && error.code === "unauthorized") expireSession();
            toast("Impossible de confirmer l’ajout de ce GIF aux favoris Discord.");
        } finally {
            if (teamAction === ticket) teamAction = null;
        }
    }

    async function insertSharedGif(draft: DraftPlace, url: string, expectedView: number, current: () => boolean) {
        if (!insertComposer || !current() || view !== expectedView || displayedView !== expectedView) return;
        if (foregroundDraft(draft.accountId)?.channelId !== draft.channelId) {
            return toast("Le salon actif a changé. Rouvrez ce GIF depuis la conversation voulue.");
        }
        const insertionView = advanceView();
        // Return to the composer so its native render can apply the pending draft text.
        closePage();
        if (!current() || view !== insertionView || foregroundDraft(draft.accountId)?.channelId !== draft.channelId) return;
        let inserted = false;
        try { inserted = await insertComposer({ ...draft, text: url + " " }); } catch { }
        if (!inserted && current() && view === insertionView && foregroundDraft(draft.accountId)?.channelId === draft.channelId) {
            toast("Impossible d’ajouter ce GIF au brouillon.");
        }
    }

    function showGifPreview(gif: GifPage["items"][number], image: SunbirdGifPreview | undefined, back: () => void, draft?: DraftPlace, favorite?: ReceivedGifSlot, findMessage = false) {
        const linked = session;
        const accountId = linked?.accountId;
        if (!accountId || currentAccount() !== accountId || displayedView !== view) return;
        const token = getCredential();
        if (!token || session !== linked) return;
        const expectedView = advanceView();
        const current = () => active && getCredential() === token && session === linked && currentAccount() === accountId;
        const gifUrl = draft && normalizeSunbirdGifRows([{ url: gif.url }]).gifs[0]?.url;
        const stillDisplayed = () => current() && view === expectedView && displayedView === expectedView;
        const original = findMessage && createGifOriginalMessage(host, accountId, gif, stillDisplayed);
        const insert = draft?.accountId === accountId && gifUrl && foregroundDraft(accountId)?.channelId === draft.channelId
            ? () => { void insertSharedGif(draft, gifUrl, expectedView, current); }
            : undefined;
        const buttons: Button[] = [
            ...(insert ? [{ label: "Ajouter au brouillon", onPress: insert }] : []),
            ...(favorite ? [{ label: "Ajouter aux favoris Discord", onPress() { void addReceivedFavorite(gif, favorite, expectedView); } }] : []),
            ...(original ? [{
                label: "Retrouver ce GIF dans le salon",
                async onPress() {
                    const outcome = await original();
                    if (!stillDisplayed()) return;
                    if (outcome === "opened") {
                        closePage();
                        toast("Sur le GIF du message, clique sur l’étoile Discord si elle est disponible.");
                    } else if (outcome === "missing") {
                        toast("Ce GIF n’apparaît pas dans les 100 derniers messages en cache de ce salon.");
                    } else if (outcome === "unavailable") {
                        toast("Impossible de vérifier l’accès à l’historique de ce salon.");
                    }
                }
            }] : []),
            { label: "Copier le lien", onPress() { void chooseGifLink(gif, current); } },
            { label: "Revenir aux GIF", onPress: back }
        ];
        try {
            present({
                title: gif.title || "GIF partagé",
                sections: [...(image ? [image] : []), { type: "buttons", buttons }],
                ...(host.ui.supportsRevocablePageOnClose === true && { onClose: closeTeamsView })
            }, expectedView, current);
        } catch {
            if (!current()) return;
            toast("Impossible d’afficher l’aperçu de ce GIF.");
            back();
        }
    }

    function showGifs(teamId: string, pageTitle: string, offset: number, back: () => void, options: GifBrowseOptions = {}, query = "", compareOnReturn = false) {
        const { memberId, viewerId, history = [], exportCollection, team } = options;
        const linked = session;
        const accountId = linked?.accountId;
        const openedDraft = options.draft === undefined ? foregroundDraft(accountId) : options.draft;
        const bound = () => canReadTeamsView(linked);
        const writeBound = () => Boolean(linked && bound() && getCredential() === linked.token);
        const canShowTools = Boolean(accountId && currentAccount() === accountId && host.ui.supportsRevocablePageOnClose === true
            && typeof host.ui.openRevocablePage === "function");
        const canShowThumbnails = canShowTools && host.ui.supportsPageImages === true;
        const thumbnails = canShowThumbnails && options.thumbnails === true;
        const limit = thumbnails ? thumbnailPageSize : pageSize;
        const choose = canShowTools && team && host.ui.choose?.bind(host.ui);
        // Only retain matches for this received page. Never send the native list to Teams.
        let nativeMatches: Set<string> | undefined;
        let comparing = false;
        let missingOnly = false;
        const fromOthers = (gif: GifPage["items"][number]) => Boolean(viewerId && gif.memberId !== viewerId
            && (!memberId || gif.memberId === memberId) && (!team || team.members.some(member => member.id === gif.memberId)));

        async function compareReceived(result: GifPage, valid: () => boolean) {
            if (!reader || !accountId || !viewerId || !canShowTools || !usesForegroundUser
                || linked?.link.cloud?.accountId !== accountId || !valid()) return false;
            const received = new Set(result.items.filter(fromOthers).map(gif => gif.url));
            if (!received.size) return false;
            const rows = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
            if (!valid() || !rows) return false;
            const matches = new Set(rows.gifs.map(gif => gif.url).filter(url => received.has(url)));
            if (matches.size) importLedger?.confirmObserved(accountId, matches);
            nativeMatches = matches;
            return true;
        }

        function render(result: GifPage, query: string, expectedView: number, quickInsert = options.quickInsert === true): Page {
            const current = () => active && bound() && view === expectedView && displayedView === expectedView;
            const draft = openedDraft && foregroundDraft(openedDraft.accountId)?.channelId === openedDraft.channelId ? openedDraft : undefined;
            const browseOptions = { ...options, draft: openedDraft ?? null, quickInsert };
            let recheck = false;
            const reopen = () => showGifs(teamId, pageTitle, offset, back, browseOptions, query, recheck);
            const navigation: Button[] = [{ label: "Retour", onPress: back }];
            if (canShowTools && reader && accountId && viewerId && result.items.some(fromOthers)
                && linked?.link.cloud?.accountId === accountId && usesForegroundUser) {
                navigation.push({
                    label: nativeMatches ? "Actualiser mes favoris Discord" : "Comparer à mes favoris Discord",
                    async onPress() {
                        const valid = () => current() && writeBound() && currentAccount() === accountId;
                        if (!valid() || comparing) return;
                        comparing = true;
                        try {
                            const verified = await compareReceived(result, valid);
                            if (!valid()) return;
                            if (!verified) return toast("Impossible de vérifier vos favoris Discord.");
                            void open(async resultView => render(result, query, resultView, quickInsert), bound);
                        } catch {
                            if (valid()) toast("Impossible de vérifier vos favoris Discord.");
                        } finally { comparing = false; }
                    }
                });
                if (nativeMatches) navigation.push({
                    label: missingOnly ? "Réafficher tous les GIF" : "Voir les GIF reçus hors de mes favoris",
                    onPress() {
                        if (!current() || !writeBound() || currentAccount() !== accountId || comparing) return;
                        missingOnly = !missingOnly;
                        void open(async resultView => render(result, query, resultView, quickInsert), bound);
                    }
                });
            }
            const previousOffset = history.at(-1) ?? (offset > 0 ? Math.max(0, offset - limit) : undefined);
            if (previousOffset !== undefined) navigation.push({
                label: "Page précédente", onPress: () => showGifs(teamId, pageTitle, previousOffset, back, { ...browseOptions, history: history.slice(0, -1) })
            });
            const { nextOffset } = result;
            if (nextOffset !== null) navigation.push({
                label: "Page suivante", onPress: () => showGifs(teamId, pageTitle, nextOffset, back, { ...browseOptions, history: [...history, offset] })
            });
            if (canShowThumbnails) navigation.push({
                label: thumbnails ? "Afficher la liste" : "Afficher les miniatures",
                onPress() {
                    if (!current()) return;
                    const nextLimit = thumbnails ? pageSize : thumbnailPageSize;
                    const firstMatch = query ? items[0]?.index ?? 0 : 0;
                    const nextOffset = Math.floor((offset + firstMatch) / nextLimit) * nextLimit;
                    showGifs(teamId, pageTitle, nextOffset, back, { ...browseOptions, history: [], thumbnails: !thumbnails }, query);
                }
            });
            if (exportCollection && result.total && typeof host.ui.showSheet === "function") {
                navigation.push({ label: "Copier les liens de cette collection", onPress: () => exportCollection("clipboard") });
                if (canShowTools && typeof host.ui.offerFileDownload === "function") navigation.push({
                    label: "Enregistrer les liens de cette collection", onPress: () => exportCollection("file")
                });
                if (canShowTools) navigation.push({
                    label: "Copier pour Mes dossiers GIF", onPress: () => exportCollection("folder")
                });
            }
            if (choose && team) {
                let choosing = false;
                navigation.push({
                    label: "Filtrer par membre",
                    async onPress() {
                        if (!current() || choosing) return;
                        choosing = true;
                        try {
                            const selected = await choose({
                                title: "Membre de la team",
                                options: ["Tous les membres", ...team.members.map(member => `${member.displayName} · ${member.gifCount} GIF`)]
                            });
                            if (!current() || !Number.isSafeInteger(selected) || selected < 0 || selected > team.members.length) return;
                            const member = selected === 0 ? undefined : team.members[selected - 1];
                            if (member?.id === memberId) return;
                            showGifs(teamId, member?.displayName ?? team.name, 0, back, {
                                team, viewerId, memberId: member?.id, thumbnails, draft: openedDraft ?? null, quickInsert
                            });
                        } catch {
                            if (current()) toast("Impossible d’afficher les membres de cette team.");
                        } finally { choosing = false; }
                    }
                });
            }
            const sections: Section[] = [{ type: "buttons", buttons: navigation }];
            if (quickInsert || (draft && result.items.length)) sections.push({
                type: "buttons", buttons: [{
                    label: quickInsert ? "Revenir aux aperçus" : "Insérer un GIF directement au clic",
                    onPress() {
                        if (!current() || (!quickInsert && (!draft || foregroundDraft(draft.accountId)?.channelId !== draft.channelId))) return;
                        void open(async resultView => render(result, query, resultView, !quickInsert), bound);
                    }
                }]
            });
            if (canShowTools && supportsNativeForms() && result.items.length) sections.push({
                type: "input", label: "Rechercher dans cette page", maxLength: maxGifSearchLength, initial: query,
                onSubmit(text) {
                    if (!current()) return;
                    if (typeof text !== "string" || text.length > maxGifSearchLength || unsafeGifSearch.test(text)) {
                        return toast("Saisissez une recherche sur une seule ligne.");
                    }
                    const next = text.trim();
                    if (next !== query) void open(async resultView => render(result, next, resultView, quickInsert), bound);
                }
            });
            const needle = gifSearchKey(query);
            const candidates = result.items.flatMap((gif, index) => gifMatchesSearch(gif, needle) ? [{ gif, index }] : []);
            const items = missingOnly ? candidates.filter(({ gif }) => fromOthers(gif) && !nativeMatches?.has(gif.url)) : candidates;
            if (nativeMatches) {
                const received = candidates.filter(({ gif }) => fromOthers(gif));
                const count = received.filter(({ gif }) => nativeMatches?.has(gif.url)).length;
                sections.splice(1, 0, { type: "text", text: `GIF reçus déjà dans vos favoris Discord sur cette page · ${count}/${received.length}` });
            }
            if (!items.length) sections.push({
                type: "text", text: missingOnly && candidates.length ? "Aucun GIF reçu à ajouter sur cette page."
                    : query ? "Aucun GIF ne correspond à cette recherche sur cette page." : "Aucun GIF partagé sur cette page."
            });
            else {
                const supportsImages = host.ui.supportsPageImages === true && typeof host.ui.openRevocablePage === "function"
                    && Boolean(session?.accountId && currentAccount() === session.accountId);
                const canAddFavorite = canShowTools && typeof host.ui.showSheet === "function" && nativeImportAccount(linked);
                const buttons: Button[] = [];
                for (const { gif, index } of items) {
                    const image = supportsImages ? sunbirdGifPreview(gif) : undefined;
                    const matched = nativeMatches?.has(gif.url) && fromOthers(gif);
                    const favorite = !matched && canAddFavorite && viewerId && gif.memberId !== viewerId && normalizeSunbirdGifRows([gif]).gifs[0]?.src
                        ? { teamId, viewerId, offset: result.offset + index, memberId, onConfirmed() { recheck = true; } } : undefined;
                    const findMessage = !favorite && !matched && canShowTools && fromOthers(gif)
                        && typeof host.stores?.sql === "function" && typeof host.ui.openUrl === "function" && usesForegroundUser;
                    const quickUrl = quickInsert && draft ? normalizeSunbirdGifRows([{ url: gif.url }]).gifs[0]?.url : undefined;
                    const label = `${gif.title || `GIF ${offset + index + 1}`} · ${gif.displayName}${matched ? " · ★ Favori Discord" : ""}`;
                    const button: Button = {
                        label: quickUrl ? `Ajouter au brouillon · ${label}` : label,
                        onPress() {
                            if (!current()) return;
                            if (quickUrl && draft) void insertSharedGif(draft, quickUrl, expectedView, writeBound);
                            else if (image || draft || favorite || findMessage) showGifPreview(gif, image, reopen, draft, favorite, findMessage);
                            else void chooseGifLink(gif, current);
                        }
                    };
                    if (!thumbnails) buttons.push(button);
                    else {
                        const thumbnail = image && sunbirdGifPreview(gif, 144, 96);
                        if (thumbnail) sections.push(thumbnail);
                        sections.push({ type: "buttons", buttons: [button] });
                    }
                }
                if (!thumbnails) sections.push(...buttonList(supportsImages || draft || canAddFavorite ? "GIF partagés" : "Copier un lien de GIF", buttons));
            }
            return { title: pageTitle, sections, ...(canShowTools && { onClose: closeTeamsView }) };
        }

        void open(async resultView => {
            const result = await client.getSharedGifs(teamId, { offset, limit, memberId });
            // Only a live, consented import for this team can opt a fresh page
            // into a local comparison. A stored choice may no longer be valid.
            const autoCompare = nativeImport?.isEnabled(teamId) === true && nativeImportAccount(linked) === accountId;
            if (compareOnReturn || autoCompare) {
                // Acknowledgement alone does not prove that the GIF is still in the picker.
                const valid = () => active && view === resultView && writeBound() && currentAccount() === accountId
                    && (compareOnReturn || nativeImport?.isEnabled(teamId) === true);
                try { await compareReceived(result, valid); } catch { /* The page remains usable without native matches. */ }
            }
            return render(result, query, resultView);
        }, bound, thumbnails ? pageTitle : undefined);
    }

    function openFromControls() {
        if (!active) return;
        if (hasAccountLocation) backpackAccount = currentAccount();
        showTeams();
    }

    return {
        title, description: "Retrouvez les GIF que vos teams partagent avec vous.",
        openFromSettings: openFromControls,
        observeAccount(context: CommandContext) { backpackAccount = currentAccount(context); },
        buttons: [{ label: "Ouvrir Teams GIF", onPress: openFromControls }]
    };
}
