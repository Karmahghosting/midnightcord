/*
 * Synchronize encrypted Midnightcord Cloud items directly in Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { CloudManifestEntry } from "../../src/api/SettingsSync/types.js";
import { createSunbirdCloudCrypto, decodeSunbirdCloudText } from "./cloud-crypto.mjs";
import type { SunbirdCloudNonceSource } from "./cloud-crypto.mjs";
import { prepareSunbirdQuickCss, type SunbirdQuickCssHost } from "./cloud-direct-css.mjs";
import { prepareCloudBaseTheme, type InstallLocalCss, type VencordInstalledThemeHost } from "./cloud-file-themes.mjs";
import { createSunbirdCloudJsonClient, SunbirdCloudJsonError } from "./cloud-json-client.mjs";
import { createSunbirdCloudJsonSettings, readSunbirdCloudSettingsSnapshot, restoreSunbirdCloudJsonRevision, writeSunbirdCloudJsonSettings } from "./cloud-json-restore.mjs";
import { runManualCloudDownload, type SunbirdDownloadedSetting } from "./cloud-manual-download.mjs";
import { prepareManualCloudUpload } from "./cloud-manual-sync.mjs";
import { cloudThemeMirrorTitle, cloudThemeUploadTitle, runManualCloudThemeUpload } from "./cloud-manual-theme.mjs";
import {
    type createSunbirdRememberedCloud, isCloudAccountId, isQuickCssOnlyMode, type SunbirdCloudCheckpointItem,
    type SunbirdCloudMode, type SunbirdCloudProfile
} from "./cloud-remembered.mjs";
import { createCloudThemeCheckpoint, type SavedThemeFollow, type ThemeRevision } from "./cloud-theme-checkpoint.mjs";
import { createUploadCheckpoint } from "./cloud-upload-checkpoint.mjs";
import { createSunbirdUploadProgress, type SunbirdUploadItem, type SunbirdUploadProgress } from "./cloud-upload-progress.mjs";
import { resolveSunbirdCommandAccount } from "./command-account.mts";
import type { SunbirdGifTeamsCloudAccess } from "./gif-teams-cloud.mjs";
import { pinDmsCloudField } from "./pin-dms-archive.mts";
import * as preferencesModule from "./preferences.ts";
import type { SunbirdPreferences } from "./preferences.ts";
import type { ThemeCatalogueHost } from "./theme-library-catalogue.mts";
import type { PendingWasmSetting, SunbirdWasmAutomaticSettings } from "./wasm-settings-sync.mts";

const { includesSunbirdPreferences } = (Reflect.get(preferencesModule, "default") as typeof preferencesModule | undefined) ?? preferencesModule;

const title = "Synchronisation Cloud directe";
const historyTitle = "Historique Cloud";
const showHistoryTitle = "Consulter l’historique Cloud";
const manageTitle = "Gérer les sauvegardes Cloud";
const pauseTitle = "Mettre la synchronisation en pause";
const unlinkTitle = "Dissocier cet appareil";
const identityTitle = "Identité Cloud";
const showIdentityTitle = "Vérifier l’identité Cloud";
const copyRecoveryKeyTitle = "Copier la clé de récupération";
const quickCssOnlyTitle = "Recevoir uniquement le QuickCSS";
const sendQuickCssOnlyTitle = "Envoyer uniquement le QuickCSS";
const syncQuickCssOnlyTitle = "Envoyer et recevoir uniquement le QuickCSS";
const manualQuickCssUploadTitle = "Envoyer le QuickCSS";
const manualUploadTitle = "Envoyer vers le Cloud";
const manualDownloadTitle = "Télécharger du Cloud";
const followThemesTitle = "Activer la réception automatique des thèmes";
const stopThemesTitle = "Arrêter la réception automatique des thèmes";
const resumeThemesTitle = "Reprendre les thèmes sur ce PC";
const lifetimeMs = 30 * 60_000;
const pollMs = 60_000;
const maxKeyFileBytes = 64;
const startupRetryMs = [1_000, 3_000, 10_000, 20_000, 30_000];
const settingsOnlyMode: Partial<Record<SunbirdCloudMode, SunbirdCloudMode>> = {
    css: "receive", writeCss: "write", pushCss: "push"
};

type CloudSession = ReturnType<typeof createSunbirdCloudCrypto>;
type Cloud = ReturnType<typeof createSunbirdCloudJsonClient>;
type DirectMode = SunbirdCloudMode | "manual";
type AutomaticCheck = "synced" | "empty" | "retry";
type ResumeResult = "waiting" | "settled";
type ThemeFollow = SavedThemeFollow | (ThemeRevision & { local: string | null; });
interface PendingWrite {
    plugins: SunbirdPreferences;
    canSend?(): boolean;
    acknowledge(): void;
}

interface InitialSelection {
    preferences: SunbirdPreferences;
    preview: string;
    isUnchanged(): boolean;
}

interface CommandContext {
    currentUserId: string | null;
    channelId?: string | null;
    options?: Record<string, unknown>;
}

interface Host {
    fetch: Parameters<typeof createSunbirdCloudJsonClient>[0];
    fetchBytes?: ThemeCatalogueHost["fetchBytes"];
    sleep(ms: number): Promise<void>;
    commands?: {
        register?(command: {
            name: string;
            description: string;
            options: { name: string; type: "attachment"; required: true; description: string; }[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): void;
    };
    themes?: Partial<SunbirdQuickCssHost & VencordInstalledThemeHost> & { installLocalCssForForeground?: InstallLocalCss; };
    prepareNonceSource?(): Promise<SunbirdCloudNonceSource>;
    createKey?(isCurrent: () => boolean): Promise<string>;
    onConfigured?(): void;
    prepareInitialSettings?(accountId: string): { modified?: InitialSelection; all?: InitialSelection; };
    prepareSettingsDownload?(preferences: SunbirdPreferences, accountId: string): ReturnType<NonNullable<
        Parameters<typeof runManualCloudDownload>[0]["prepareSettingsDownload"]
    >>;
    prepareWasmRestore?: Parameters<typeof runManualCloudDownload>[0]["prepareWasmRestore"];
    automaticWasmSettings?: SunbirdWasmAutomaticSettings;
    pinDmsReceiveEnabled?(accountId: string): boolean;
    remembered?: ReturnType<typeof createSunbirdRememberedCloud>;
    ui: {
        currentPlace?(): { channelId?: string | null; currentUserId?: string | null; };
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast(text: string): void;
        copy?(text: string): void;
    };
}

function readKeyFile(data: unknown) {
    if (!(data instanceof Uint8Array) || data.byteLength < 48 || data.byteLength > maxKeyFileBytes) {
        throw new Error("Clé Cloud invalide.");
    }
    return decodeSunbirdCloudText(data).trim();
}

function isUnauthorized(error: unknown) {
    return error instanceof SunbirdCloudJsonError && error.code === "unauthorized";
}

function isUploadOnly(mode: DirectMode) {
    return mode === "push" || mode === "pushCss" || mode === "pushCssOnly";
}

function canWriteCloud(mode: DirectMode) {
    return isUploadOnly(mode) || mode === "write" || mode === "writeCss" || mode === "writeCssOnly";
}

function sameRememberedAssociation(expected: SunbirdCloudProfile, profile: SunbirdCloudProfile | undefined): profile is SunbirdCloudProfile {
    return profile?.mode === expected.mode && profile.protectedKey === expected.protectedKey;
}

function sameResumeProfile(expected: SunbirdCloudProfile, profile: SunbirdCloudProfile | undefined): profile is SunbirdCloudProfile {
    return sameRememberedAssociation(expected, profile) && profile.paused === expected.paused;
}

function versionLabel(entry: CloudManifestEntry) {
    return "v" + entry.version + " · " + entry.updatedAt.slice(0, 16).replace("T", " ") + " UTC";
}

export function registerSunbirdCloudDirect<Baseline>(
    host: Host,
    canPair: (userId: string | null) => boolean,
    canBegin: () => boolean,
    capture: (uploadOnly: boolean, accountId: string) => Baseline,
    reconcileSettings: (
        preferences: SunbirdPreferences, baseline: Baseline, canWrite: boolean, applyIncoming?: boolean,
        checkpoint?: SunbirdUploadItem, queueWasm?: (change: PendingWasmSetting) => void, unsupportedSettings?: readonly string[],
        restoreHistory?: boolean, pinDmsCheckpoint?: SunbirdUploadItem
    ) => PendingWrite | undefined,
    recordSettingsUpload?: (preferences: SunbirdPreferences, progress: SunbirdUploadProgress, initial?: Baseline, historical?: boolean) => void,
    recordSettingsDownload?: (changes: readonly SunbirdDownloadedSetting[], baseline: Baseline, progress?: SunbirdUploadProgress,
        pinDmsProgress?: SunbirdUploadProgress) => void
) {
    interface Session {
        accountId: string;
        persistent: boolean;
        rememberedProfile?: SunbirdCloudProfile;
        manual: boolean;
        uploadOnly: boolean;
        crypto: CloudSession;
        cloud: Cloud;
        deadline: number;
        settings?: { baseline: Baseline; };
        actionOpen?: boolean;
        synchronizingFromSettings?: boolean;
        themeFollow?: ThemeFollow;
        themeCheckpoint?: ReturnType<typeof createCloudThemeCheckpoint>;
        themeFollowStopping?: boolean;
        themeFollowNotice?: string;
        cancelWasmRestore?(): void;
        receiving?: Promise<AutomaticCheck | undefined>;
        pinDmsReceiveEnabled?: boolean;
        lastAutomaticCheck?: { at: number; result: "synced" | "empty"; };
        automaticRetry?: boolean;
        settingsSnapshot?: { revision: string; } & Awaited<ReturnType<typeof readSunbirdCloudSettingsSnapshot>>;
        nonceSource?: SunbirdCloudNonceSource;
        unacknowledged?: { revision: string; pending: PendingWrite; };
        sendingSettings?: PendingWrite;
        manualUploadGuard?(): boolean;
        css?: ReturnType<typeof prepareSunbirdQuickCss>;
        settingsCheckpoint?: SunbirdUploadItem;
        cssCheckpoint?: SunbirdUploadItem;
        pinDmsCheckpoint?: SunbirdUploadItem;
    }
    interface Pairing { accountId: string; crypto?: CloudSession; isForeground?(): boolean; }
    interface ResumeSelection { profile: SunbirdCloudProfile; isForeground(): boolean; }
    interface StartupResume { profile: SunbirdCloudProfile; isCurrent(): boolean; }
    interface Setup { cancelWasmRestore?(): void; }
    let pairing: Pairing | undefined;
    let session: Session | undefined;
    let knownAccount: string | undefined;
    let startup: object | undefined;
    let setup: Setup | undefined;
    const remembered = host.remembered;
    const baseTheme = prepareCloudBaseTheme(host.themes);
    const teamsListeners = new Set<(accountId: string) => void>();
    const teamsEndListeners = new Set<(accountId: string) => void>();
    const publicationRevocationListeners = new Set<(accountId: string) => void>();

    function status(message: string) {
        try { host.ui.toast(message); } catch { }
    }

    function isActive() {
        if (session && !isCurrent(session)) closeUnavailableSession(session);
        return Boolean(session || pairing);
    }

    function closeUnavailableSession(current: Session) {
        stop();
        // A temporary loss of the foreground account does not produce a switch
        // event. Close the old credentials before waiting for this same binding.
        if (current.rememberedProfile) void resumeOnStartup(current.accountId, current.rememberedProfile);
    }

    function stop() {
        startup = undefined;
        const pendingSetup = setup;
        setup = undefined;
        try { pendingSetup?.cancelWasmRestore?.(); } catch { }
        pairing?.crypto?.close();
        pairing = undefined;
        const current = session;
        session = undefined;
        if (current?.settings) host.automaticWasmSettings?.setScope();
        current?.cancelWasmRestore?.();
        current?.crypto.close();
        if (current?.settings) {
            for (const listener of teamsEndListeners) {
                try { listener(current.accountId); } catch { }
            }
        }
    }

    function canUseAccount(accountId: string) {
        return canPair(accountId) && resolveSunbirdCommandAccount(host.ui, { currentUserId: accountId }) === accountId;
    }

    function isCurrent(current: Session) {
        return session === current && Date.now() < current.deadline && canUseAccount(current.accountId);
    }

    function ownsRememberedProfile(current: Session) {
        const profile = current.rememberedProfile;
        if (!remembered || !profile || !isCurrent(current)) return false;
        const latest = remembered.read(current.accountId);
        return sameRememberedAssociation(profile, latest) && !latest.paused;
    }

    async function checkRememberedOwner(current: Session) {
        return ownsRememberedProfile(current) && await remembered?.currentAccount() === current.accountId;
    }

    function syncCheckpoint(current: Session, item: Exclude<SunbirdCloudCheckpointItem, "baseTheme">, fresh: boolean): SunbirdUploadItem | undefined {
        const profile = current.rememberedProfile;
        if (!remembered || !profile) return;
        const receiveOnly = profile.mode === "receive" || profile.mode === "css";
        if (receiveOnly !== (item === "pinDms")) return;
        if (isQuickCssOnlyMode(profile.mode) && item !== "quickCss") return;
        let persisted = profile.checkpoints?.[item];
        const progress = createSunbirdUploadProgress(createUploadCheckpoint(current.crypto, {
            accountId: current.accountId, mode: profile.mode, protectedKey: profile.protectedKey, item
        }), persisted);
        const active = () => isCurrent(current);
        return {
            progress,
            fresh,
            checkOwner: () => checkRememberedOwner(current),
            async save(etag) {
                if (!active()) return false;
                const next = etag ? progress.snapshot(etag) : undefined;
                if (next === persisted) return true;
                if (!await remembered.persistCheckpoint(current.accountId, profile, item, next, active)) return false;
                persisted = next;
                return active();
            }
        };
    }

    function revokePublication(accountId: string) {
        for (const listener of publicationRevocationListeners) {
            try { listener(accountId); } catch { }
        }
    }

    const gifTeamsCloudAccess: SunbirdGifTeamsCloudAccess = {
        get(accountId) {
            const current = session;
            if (!current?.settings || current.accountId !== accountId || !isCurrent(current)) return;
            const active = () => isCurrent(current);
            return {
                accountId,
                persistent: current.persistent,
                authorization: () => active() ? current.crypto.getGifTeamsAuthorization(accountId) : null,
                signConsent: scope => active() && current.persistent ? current.crypto.signGifTeamsConsent(accountId, scope) : null,
                signPublication: record => active() && current.persistent ? current.crypto.signGifTeamsPublication(accountId, record) : null,
                signGifImport: record => active() && current.persistent ? current.crypto.signGifTeamsImport(accountId, record) : null
            };
        },
        onSession(listener) {
            teamsListeners.add(listener);
            if (session?.settings && !session.manual && isCurrent(session)) listener(session.accountId);
            return () => { teamsListeners.delete(listener); };
        },
        onSessionEnd(listener) {
            teamsEndListeners.add(listener);
            return () => { teamsEndListeners.delete(listener); };
        },
        onPublicationRevoked(listener) {
            publicationRevocationListeners.add(listener);
            return () => { publicationRevocationListeners.delete(listener); };
        }
    };

    function canContinue(current: Pairing) {
        return pairing === current && canUseAccount(current.accountId) && canBegin() && current.isForeground?.() !== false;
    }

    function releasePairing(current: Pairing) {
        if (pairing === current) {
            pairing = undefined;
            current.crypto?.close();
        }
    }

    async function prepareMode(mode: DirectMode, css: ReturnType<typeof prepareSunbirdQuickCss>) {
        if (mode === "manual") return { manual: true, uploadOnly: false };
        const uploadOnly = isUploadOnly(mode);
        const includeCss = mode === "css" || mode === "writeCss" || mode === "pushCss" || isQuickCssOnlyMode(mode);
        if (includeCss && !css) {
            throw new Error("Ce mode Cloud nécessite l’API QuickCSS de Sunbird.");
        }
        const writes = canWriteCloud(mode);
        const nonceSource = writes ? await host.prepareNonceSource?.() : undefined;
        if (writes && !nonceSource) throw new Error("La source d’aléa Cloud est indisponible.");
        return { manual: false, uploadOnly, nonceSource, css: includeCss ? css : undefined };
    }

    function startSession(
        current: Pairing, settings: Session["settings"], options: Awaited<ReturnType<typeof prepareMode>>,
        persistent: boolean, rememberedProfile?: SunbirdCloudProfile, fresh = true
    ) {
        if (!canContinue(current) || !current.crypto) return;
        const { crypto, accountId } = current;
        const cloud = createSunbirdCloudJsonClient(async (url, init, requestCurrent) => {
            if ((!settings && started.rememberedProfile) || (init.method === "PUT" && started.settingsCheckpoint)) {
                // Recheck the account for the narrow reader and before any
                // remembered write prepared against an earlier revision.
                if (!await checkRememberedOwner(started) || !ownsRememberedProfile(started)) throw new SunbirdCloudJsonError("credential_changed");
            }
            if (!isCurrent(started) || requestCurrent?.() === false
                || (init.method === "PUT" && (started.sendingSettings?.canSend?.() === false || started.manualUploadGuard?.() === false))) {
                throw new SunbirdCloudJsonError("credential_changed");
            }
            return host.fetch(url, init);
        }, () => isCurrent(started) && (settings || !rememberedProfile || ownsRememberedProfile(started))
            ? crypto.getAuthorization() : null, undefined, settings ? undefined : { quickCssOnly: options.nonceSource ? "write" : "read" });
        const started: Session = {
            accountId, persistent, rememberedProfile, crypto, cloud, settings, ...options,
            deadline: persistent ? Number.POSITIVE_INFINITY : Date.now() + lifetimeMs
        };
        started.settingsCheckpoint = syncCheckpoint(started, "settings", fresh);
        if (host.pinDmsReceiveEnabled) started.pinDmsCheckpoint = syncCheckpoint(started, "pinDms", fresh);
        if (started.css && (isQuickCssOnlyMode(rememberedProfile?.mode) || rememberedProfile?.mode === "pushCss" || rememberedProfile?.mode === "writeCss")) {
            started.cssCheckpoint = syncCheckpoint(started, "quickCss", fresh);
        }
        session = started;
        pairing = undefined;
        if (rememberedProfile && themeFollowAvailable(started)) {
            started.themeCheckpoint = createCloudThemeCheckpoint(crypto, accountId, rememberedProfile);
            const checkpoint = rememberedProfile.checkpoints?.baseTheme;
            started.themeFollow = started.themeCheckpoint.decode(checkpoint);
            if (checkpoint && !started.themeFollow) {
                started.themeFollowNotice = "Le choix enregistré des thèmes n’a pas pu être vérifié.";
            }
        }
        if (started.settings && !started.manual && !started.uploadOnly) {
            host.automaticWasmSettings?.setScope({ accountId, active: () => isWasmSyncActive(started) });
        }
        if (session.manual) {
            void expireManual(session);
        } else {
            void poll(session);
            if (started.settings) {
                for (const listener of teamsListeners) {
                    try { listener(accountId); } catch { }
                }
            }
        }
        return started;
    }

    async function expireManual(current: Session) {
        try { await host.sleep(Math.max(0, current.deadline - Date.now())); } catch { }
        if (session === current && !isCurrent(current)) {
            stop();
            status("La session Cloud manuelle a expiré.");
        }
    }

    async function pauseSync(current: Session) {
        const profile = current.rememberedProfile;
        if (!remembered || !profile || current.actionOpen || !isSessionForeground(current)) return;
        const active = () => isCurrent(current) && isSessionForeground(current);
        current.actionOpen = true;
        try {
            if (!active() || !ownsRememberedProfile(current)) return;
            const choice = await host.ui.showSheet({
                title: pauseTitle,
                text: current.settings
                    ? "La synchronisation et l’ajout automatique des GIF s’arrêtent sur cet appareil. Tes sauvegardes, la clé enregistrée et les choix Teams GIF sont conservés."
                    : "Seule la réception du QuickCSS s’arrête sur cet appareil. La feuille active, la sauvegarde et la clé sont conservées.",
                options: ["Mettre en pause", "Annuler"]
            });
            if (choice !== 0 || !active()) return;
            const paused = await remembered.setPaused(current.accountId, profile, true, active);
            if (!paused) {
                if (active()) status("La mise en pause n’a pas pu être enregistrée.");
                return;
            }
            if (session === current) {
                const foreground = active();
                stop();
                if (foreground) status("Synchronisation Cloud en pause sur cet appareil.");
            }
        } catch { if (active()) status("La mise en pause n’a pas pu être enregistrée."); }
        finally { current.actionOpen = false; }
    }

    async function resume(accountId: string, selection?: ResumeSelection, automatic?: StartupResume): Promise<ResumeResult> {
        if (!remembered || !isCloudAccountId(accountId)) return "settled";
        const isForeground = selection?.isForeground ?? automatic?.isCurrent;
        if (!canUseAccount(accountId) || isForeground?.() === false || (!selection && setup)) return "waiting";
        knownAccount = accountId;
        if (isActive()) return "settled";
        if (!canBegin()) return "waiting";
        if (selection) startup = undefined;

        const current: Pairing = { accountId, isForeground };
        pairing = current;
        const expected = selection?.profile ?? automatic?.profile;
        let profile: SunbirdCloudProfile | undefined;
        try {
            profile = remembered.read(accountId);
            if (expected && !sameResumeProfile(expected, profile)) {
                if (selection && canContinue(current)) status("L’association Cloud a changé. Rouvre les réglages Cloud.");
                return "settled";
            }
            if (!profile || (profile.paused && !selection)) return "settled";
            const original = profile;
            const sameProfile = () => sameResumeProfile(original, remembered.read(accountId));
            const cachedAccountMatches = async () => {
                try { return await remembered.currentAccount() === accountId; } catch { return false; }
            };
            const css = prepareSunbirdQuickCss(host.themes, status, { uploadOnly: isUploadOnly(profile.mode), accountId });
            if (isQuickCssOnlyMode(profile.mode) && !css) {
                if (selection && canContinue(current)) status("La synchronisation du QuickCSS nécessite une version compatible de Sunbird.");
                return "settled";
            }
            // A host can lose QuickCSS support after a client upgrade. Resume the
            // same settings direction without changing the saved authorization.
            const mode = css ? profile.mode : settingsOnlyMode[profile.mode] ?? profile.mode;
            const settings = isQuickCssOnlyMode(mode) ? undefined : { baseline: capture(isUploadOnly(mode), accountId) };
            const options = await prepareMode(mode, css);
            if (!canContinue(current) || !await cachedAccountMatches() || !canContinue(current)) return "waiting";
            if (!sameProfile()) return "settled";
            const canUnlock = () => canContinue(current) && sameProfile();
            const cloudKey = await remembered.unlock(accountId, profile, canUnlock);
            if (!canContinue(current) || !await cachedAccountMatches() || !canContinue(current)) return "waiting";
            const latest = remembered.read(accountId);
            if (!sameResumeProfile(profile, latest)) return "settled";
            current.crypto = createSunbirdCloudCrypto(cloudKey);
            if (latest.paused && !await remembered.setPaused(accountId, latest, false, canUnlock)) {
                if (canContinue(current)) status("La reprise de la synchronisation n’a pas pu être enregistrée.");
                return "settled";
            }
            const resumed = remembered.read(accountId);
            if (!canContinue(current)) return "waiting";
            if (!sameRememberedAssociation(latest, resumed) || resumed.paused) return "settled";
            const started = startSession(current, settings, options, true, resumed, false);
            if (!started) return "waiting";
            if (isCurrent(started) && mode !== profile.mode) {
                status("Les réglages Cloud reprennent. La synchronisation du QuickCSS nécessite une version compatible de Sunbird.");
            }
            return "settled";
        } catch {
            if (!canContinue(current)) return "waiting";
            // A changed or paused profile is a separate user decision and must
            // not be silently selected by a retry of the old one.
            try { if (profile && !sameResumeProfile(profile, remembered.read(accountId))) return "settled"; } catch { }
            status("La synchronisation Cloud enregistrée n’a pas pu reprendre sur ce compte.");
            return "settled";
        } finally {
            releasePairing(current);
        }
    }

    async function resumeOnStartup(expectedAccount?: string, expectedProfile?: SunbirdCloudProfile) {
        if (!remembered || isActive()) return;
        if (expectedAccount !== undefined && !isCloudAccountId(expectedAccount)) return;
        const ticket = {};
        startup = ticket;
        try {
            let target: { accountId: string; profile: SunbirdCloudProfile; } | undefined;
            if (expectedAccount) {
                const profile = expectedProfile ?? remembered.read(expectedAccount);
                if (!profile || profile.paused) return;
                target = { accountId: expectedAccount, profile };
            }
            // The SDK never announces the first signed-in account as a switch.
            // After the quick startup checks, wait at the normal polling rate.
            for (let attempt = 0; ; attempt++) {
                const delay = attempt === 0 ? 0 : startupRetryMs[attempt - 1] ?? pollMs;
                if (delay) await host.sleep(delay);
                if (startup !== ticket || isActive()) return;
                if (target ? !sameResumeProfile(target.profile, remembered.read(target.accountId))
                    : !remembered.anyConfigured({ activeOnly: true })) return;
                if (setup) continue;
                let accountId: string | undefined;
                try { accountId = await remembered.currentAccount(); } catch { }
                if (startup !== ticket || isActive()) return;
                if (accountId && (!target || accountId === target.accountId) && canUseAccount(accountId)) {
                    if (!target) {
                        const profile = remembered.read(accountId);
                        if (!profile || profile.paused) return;
                        target = { accountId, profile };
                    }
                    const result = await resume(accountId, undefined, { profile: target.profile, isCurrent: () => startup === ticket });
                    if (result === "settled") return;
                }
            }
        } catch { }
        finally {
            if (startup === ticket) startup = undefined;
        }
    }

    function isWasmSyncActive(current: Session) {
        return isCurrent(current) && Boolean(current.settings) && !current.manual && !current.uploadOnly
            && isSessionForeground(current) && (!current.rememberedProfile || ownsRememberedProfile(current));
    }

    async function applyWasmSettings(current: Session, entry: CloudManifestEntry, changes: readonly PendingWasmSetting[]) {
        const automatic = host.automaticWasmSettings;
        if (!automatic || !changes.length) return;
        let conflict = false;
        let restart = false;
        let saveFailed = false;
        for (const change of changes) {
            if (!isWasmSyncActive(current)) return;
            if (!automatic.canReceive(change.key, change.consent)) continue;
            // Each native change must still target the revision read before reconciliation.
            const { entries } = await current.cloud.getManifest();
            if (!isWasmSyncActive(current)) return;
            const latest = entries.find(candidate => candidate.key === "settings");
            if (latest?.etag !== entry.etag || latest.size !== entry.size || latest.updatedAt !== entry.updatedAt || latest.version !== entry.version) break;
            const outcome = await automatic.compareAndSet(change.key, change.previous, change.next, change.consent);
            if (!isWasmSyncActive(current)) return;
            if (!automatic.canReceive(change.key, change.consent)) continue;
            if (outcome === "applied" || outcome === "unchanged" || outcome === "callback-failed") change.acknowledge();
            if (outcome === "callback-failed") restart = true;
            if (outcome === "save-failed") saveFailed = true;
            if (outcome === "conflict") { change.conflict(); conflict = true; }
        }
        if (conflict) status("Un réglage Rust a changé pendant la réception. Les deux valeurs sont conservées.");
        if (restart) status("Un réglage Rust a été enregistré. Redémarre le module pour terminer son application.");
        if (saveFailed) status("Sunbird n’a pas pu enregistrer un réglage Rust. Vérifie sa valeur.");
    }

    async function applySettings(current: Session, entry: CloudManifestEntry) {
        const settings = current.settings;
        if (!settings) return;
        const nonceSource = current.nonceSource;
        const pinReceiveEnabled = !current.uploadOnly && host.pinDmsReceiveEnabled?.(current.accountId) === true;
        let snapshot = current.settingsSnapshot;
        if (snapshot?.revision !== entry.etag) {
            current.settingsSnapshot = undefined;
            const incoming = await readSunbirdCloudSettingsSnapshot(current.cloud, current.crypto, entry, current.accountId);
            snapshot = { revision: entry.etag, ...incoming };
        } else if (!nonceSource && !host.automaticWasmSettings?.anyReady() && current.pinDmsReceiveEnabled === pinReceiveEnabled) {
            return;
        }
        if (!isCurrent(current)) return;
        const checkpoint = current.settingsCheckpoint;
        const pinCheckpoint = pinReceiveEnabled && snapshot.preferences.PinDMs?.[pinDmsCloudField.option] !== undefined
            ? current.pinDmsCheckpoint : undefined;
        // A receive-only profile may have no checkpoint. It still needs the same
        // owner and consent after the download, before invoking local setters.
        if (current.rememberedProfile && !current.uploadOnly && (!await checkRememberedOwner(current) || !ownsRememberedProfile(current))) {
            throw new SunbirdCloudJsonError("credential_changed");
        }
        const reseeded = checkpoint?.progress.begin(entry.etag);
        pinCheckpoint?.progress.begin(entry.etag);
        const unacknowledged = current.unacknowledged;
        if (unacknowledged) {
            if (!reseeded && entry.etag !== unacknowledged.revision && includesSunbirdPreferences(snapshot.preferences, unacknowledged.pending.plugins)) {
                unacknowledged.pending.acknowledge();
            }
            current.unacknowledged = undefined;
        }
        const wasmChanges: PendingWasmSetting[] = [];
        const queueWasm = host.automaticWasmSettings?.anyReady() && isWasmSyncActive(current) ? (change: PendingWasmSetting) => wasmChanges.push(change) : undefined;
        const pending = reconcileSettings(snapshot.preferences, settings.baseline, Boolean(nonceSource), !current.uploadOnly,
            checkpoint, queueWasm, snapshot.unsupportedSettings, false, current.pinDmsCheckpoint);
        current.settingsSnapshot = snapshot;
        current.pinDmsReceiveEnabled = pinReceiveEnabled;
        if (wasmChanges.length) {
            await applyWasmSettings(current, entry, wasmChanges);
            if (!isCurrent(current)) return;
        }
        if (checkpoint && !await checkpoint.save(entry.etag)) throw new SunbirdCloudJsonError("credential_changed");
        if (pinCheckpoint?.progress.has(pinDmsCloudField.key) && host.pinDmsReceiveEnabled?.(current.accountId)
            && !await pinCheckpoint.save(entry.etag)) throw new SunbirdCloudJsonError("credential_changed");
        if (!nonceSource || !pending) return;
        const canSend = () => isCurrent(current) && pending.canSend?.() !== false;
        if (!canSend()) return;

        current.unacknowledged = { revision: entry.etag, pending };
        current.sendingSettings = pending;
        try {
            const saved = await writeSunbirdCloudJsonSettings(current.cloud, current.crypto, entry, pending.plugins, nonceSource, canSend, current.accountId);
            if (isCurrent(current)) {
                pending.acknowledge();
                if (checkpoint && !await checkpoint.save(saved)) throw new SunbirdCloudJsonError("credential_changed");
            }
        } catch (error) {
            if (!(error instanceof SunbirdCloudJsonError)
                || (error.code !== "version_conflict" && (error.code !== "credential_changed" || canSend()))) throw error;
        } finally {
            current.sendingSettings = undefined;
        }
        current.unacknowledged = undefined;
    }

    function themeFollowAvailable(current: Session) {
        return Boolean(baseTheme && current.settings && !current.manual && !current.uploadOnly);
    }

    function themeFollowScope(current: Session) {
        return themeFollowAvailable(current) && isCurrent(current) && isSessionForeground(current)
            && (!current.rememberedProfile || ownsRememberedProfile(current));
    }

    function savedTheme(current: Session) {
        return current.themeCheckpoint ? remembered?.read(current.accountId)?.checkpoints?.baseTheme : undefined;
    }

    function saveTheme(current: Session, previous: string | undefined, next: string | undefined, active: () => boolean) {
        return remembered && current.rememberedProfile
            ? remembered.persistCheckpoint(current.accountId, current.rememberedProfile, "baseTheme", next, active, { checkpoint: previous })
            : false;
    }

    async function stopThemeFollow(current: Session, message: string, checkpoint?: string) {
        if (current.themeFollowStopping) return;
        current.themeFollow = undefined;
        current.themeFollowNotice = message;
        const active = () => themeFollowScope(current);
        if (!active()) return;
        if (checkpoint !== undefined) {
            current.themeFollowStopping = true;
            try {
                if (!await saveTheme(current, checkpoint, undefined, active)) throw new Error();
            } catch {
                current.themeFollowNotice = message + " Le choix enregistré n’a pas pu être effacé sur ce PC.";
            } finally { current.themeFollowStopping = false; }
        }
        if (active()) status(current.themeFollowNotice);
    }

    function sameThemeRevision(first: ThemeRevision | undefined, second: ThemeRevision) {
        return first?.version === second.version && first.etag === second.etag;
    }

    async function applyAutomaticTheme(current: Session, entry: CloudManifestEntry | undefined) {
        const follow = current.themeFollow;
        if (!baseTheme || !follow) return;
        const scoped = () => current.themeFollow === follow && themeFollowScope(current);
        const active = () => scoped() && (!current.actionOpen || current.synchronizingFromSettings === true);
        if (!active()) return;
        const checkpoint = "checkpoint" in follow ? follow.checkpoint : undefined;
        if (checkpoint && savedTheme(current) !== checkpoint) {
            return stopThemeFollow(current, "Réception des thèmes arrêtée. Le choix enregistré sur ce PC a changé.");
        }
        let local;
        try { local = baseTheme.read(active); } catch { }
        if (!active() || !local) return;
        const matchingLocal = "checkpoint" in follow
            ? current.themeCheckpoint?.matchesLocal(follow, local.current) : local.current === follow.local;
        if (!matchingLocal) {
            return stopThemeFollow(current, "Réception des thèmes arrêtée. Le thème local a changé.", checkpoint);
        }
        if (!entry || entry.version < follow.version || (entry.version === follow.version && entry.etag !== follow.etag)) {
            return stopThemeFollow(current, "Réception des thèmes arrêtée. La version Cloud n’a pas pu être confirmée.", checkpoint);
        }
        if (sameThemeRevision(entry, follow)) return;
        const snapshot = current.settingsSnapshot;
        if (snapshot?.revision !== entry.etag) return;
        const id = snapshot.baseThemeDisabled ? null : snapshot.singleBaseTheme;
        if (id === undefined || (id !== null && !local.installed.has(id))) {
            return stopThemeFollow(current, "Réception des thèmes arrêtée. Cette sauvegarde ne désigne pas un seul thème local installé.", checkpoint);
        }
        const next = checkpoint ? current.themeCheckpoint?.encode(entry, id) : { version: entry.version, etag: entry.etag, local: id };
        if (!next) return stopThemeFollow(current, "Réception des thèmes arrêtée. Impossible d’authentifier le choix suivant.", checkpoint);
        const nextCheckpoint = "checkpoint" in next ? next.checkpoint : undefined;
        if (nextCheckpoint) {
            // Record the expected local outcome before dispatch. A restart can only
            // continue if the native theme matches it, even when acknowledgement was lost.
            if (!await saveTheme(current, checkpoint, nextCheckpoint, active)) {
                if (active() && savedTheme(current) === checkpoint) throw new SunbirdCloudJsonError("unavailable");
                return;
            }
        }
        const canApply = () => active() && (!nextCheckpoint || savedTheme(current) === nextCheckpoint);
        if (id !== local.current) {
            let dispatched = false;
            try {
                if (!canApply()) return;
                if (!nextCheckpoint && current.rememberedProfile && (!await checkRememberedOwner(current) || !canApply())) return;
                // Confirm the exact current revision again before changing a native setting.
                const latest = (await current.cloud.getManifest()).entries.find(item => item.key === "settings");
                if (!canApply() || !sameThemeRevision(latest, entry)) return;
                let result;
                dispatched = true;
                try { result = baseTheme.apply(local.current, id, canApply); } catch { }
                if (!canApply()) return;
                if (result !== "applied") {
                    return stopThemeFollow(current, "Réception des thèmes arrêtée. Sunbird n’a pas confirmé le changement du thème local.", nextCheckpoint);
                }
                status(id === null ? "Thème de base désactivé · Cloud v" + entry.version : "Thème Cloud activé · v" + entry.version);
            } finally {
                // A failed review can unwind only while we know the setter was not called.
                if (!dispatched && nextCheckpoint && scoped()) {
                    try { await saveTheme(current, nextCheckpoint, checkpoint, scoped); } catch { }
                }
            }
        }
        if (canApply()) current.themeFollow = next;
    }

    async function enableThemeFollow(current: Session) {
        const active = () => themeFollowScope(current);
        if (!baseTheme || current.actionOpen || current.themeFollow || current.themeFollowStopping || !active()) return;
        current.actionOpen = true;
        try {
            await current.receiving;
            if (!active()) return;
            const initial = baseTheme.read(active);
            if (!initial) return status("Impossible de vérifier le thème local dans Sunbird.");
            const canRemember = Boolean(current.themeCheckpoint);
            const previous = savedTheme(current);
            const latest = (await current.cloud.getManifest()).entries.find(entry => entry.key === "settings");
            if (!active()) return;
            if (!latest) return status("Aucune sauvegarde de réglages Cloud n’est disponible.");
            if (current.settingsSnapshot?.revision !== latest.etag) {
                await readSunbirdCloudSettingsSnapshot(current.cloud, current.crypto, latest, current.accountId);
            }
            if (!active()) return;
            const choice = await host.ui.showSheet({
                title: followThemesTitle,
                text: "À partir de la prochaine version après v" + latest.version
                    + ", Midnightcord appliquera un thème déjà installé ou sa désactivation explicite. Le thème actuel est conservé jusqu’à cette prochaine version."
                    + (canRemember ? "\n\nLa reprise sur ce PC sera liée à ce compte et à cette association Cloud."
                        : "\n\nCe choix s’arrête à la fermeture de cette session Cloud.")
                    + " Un changement local du thème arrête aussi la réception des thèmes.",
                options: ["Activer pour cette session", ...(canRemember ? [resumeThemesTitle] : []), "Annuler"]
            });
            const resume = canRemember && choice === 1;
            if ((choice !== 0 && !resume) || !active()) return;
            if (current.rememberedProfile && (!await checkRememberedOwner(current) || !active())) return;
            const confirmed = (await current.cloud.getManifest()).entries.find(entry => entry.key === "settings");
            if (!active()) return;
            if (!sameThemeRevision(confirmed, latest) || baseTheme.read(active)?.current !== initial.current) {
                return status("La sauvegarde ou le thème local a changé. Rouvre les réglages Cloud.");
            }
            const follow = resume ? current.themeCheckpoint?.encode(latest, initial.current)
                : { version: latest.version, etag: latest.etag, local: initial.current };
            if (!follow) return status("Impossible d’authentifier la reprise des thèmes sur ce PC.");
            const checkpoint = "checkpoint" in follow ? follow.checkpoint : undefined;
            if ((checkpoint || previous) && (!await saveTheme(current, previous, checkpoint, active) || !active())) {
                if (active()) status("Impossible d’enregistrer le choix de réception des thèmes sur ce PC.");
                return;
            }
            current.themeFollow = follow;
            current.themeFollowNotice = undefined;
            status("Réception automatique des thèmes activée à partir de la sauvegarde Cloud v" + latest.version + ".");
        } catch { if (active()) status("Impossible de vérifier la sauvegarde pour la réception des thèmes."); }
        finally { current.actionOpen = false; }
    }

    async function receive(current: Session) {
        const active = () => current.rememberedProfile ? ownsRememberedProfile(current) : isCurrent(current);
        if (!active()) return;
        const { entries } = await current.cloud.getManifest();
        if (!active()) return;

        let success = true;
        const settingsEntry = entries.find(entry => entry.key === "settings");
        const cssEntry = current.css ? entries.find(entry => entry.key === "quickCss") ?? null : null;
        if (settingsEntry) {
            try { await applySettings(current, settingsEntry); }
            catch (error) {
                if (isUnauthorized(error)) throw error;
                success = false;
            }
        } else if (current.settings) {
            current.settingsSnapshot = undefined;
            if (current.uploadOnly || current.settingsCheckpoint) {
                current.settings.baseline = capture(current.uploadOnly, current.accountId);
                current.unacknowledged = undefined;
                current.settingsCheckpoint?.progress.clear();
                if (current.settingsCheckpoint && !await current.settingsCheckpoint.save()) success = false;
            }
        }

        if (active() && current.themeFollow) {
            try { await applyAutomaticTheme(current, settingsEntry); }
            catch (error) {
                if (isUnauthorized(error)) throw error;
                success = false;
            }
        }

        if (current.css && active()) {
            try { await current.css(current.cloud, current.crypto, cssEntry, current.nonceSource, active, undefined, current.cssCheckpoint); }
            catch (error) {
                if (isUnauthorized(error)) throw error;
                success = false;
            }
        }
        if (!success) return "retry";
        return settingsEntry || cssEntry ? "synced" : "empty";
    }

    function checkAutomaticSync(current: Session) {
        if (current.receiving) return current.receiving;
        const receiving = (async () => {
            let result: AutomaticCheck | undefined;
            try {
                result = await receive(current);
                if (isCurrent(current) && current.rememberedProfile && !ownsRememberedProfile(current)) {
                    stop();
                    status("L’association Cloud a changé. La synchronisation est arrêtée.");
                    return;
                }
            } catch (error) {
                if (!isCurrent(current)) return;
                if (isUnauthorized(error)) {
                    stop();
                    status("La clé a été refusée. La synchronisation Cloud directe est arrêtée.");
                    return;
                }
                result = "retry";
            }
            if (!isCurrent(current) || !result) return;
            if (result === "retry") {
                if (!current.automaticRetry) status("Certains échanges Cloud ont échoué. Nouvel essai automatique.");
                current.automaticRetry = true;
            } else {
                current.lastAutomaticCheck = { at: Date.now(), result };
                current.automaticRetry = false;
            }
            return result;
        })().finally(() => {
            if (current.receiving === receiving) current.receiving = undefined;
        });
        current.receiving = receiving;
        return receiving;
    }

    async function poll(current: Session) {
        while (isCurrent(current)) {
            if (!current.actionOpen) await checkAutomaticSync(current);
            if (!isCurrent(current)) break;
            try { await host.sleep(Math.min(current.automaticRetry ? pollMs * 2 : pollMs, Math.max(0, current.deadline - Date.now()))); }
            catch { break; }
        }
        if (session === current) {
            if (current.rememberedProfile && !isCurrent(current)) return closeUnavailableSession(current);
            stop();
            status("Synchronisation Cloud directe arrêtée.");
        }
    }

    function canUploadManually(current: Session) {
        if (current.settings) return current.manual || current.uploadOnly || Boolean(current.settingsCheckpoint);
        return Boolean(current.nonceSource && current.css) && isSessionForeground(current)
            && (!current.rememberedProfile || ownsRememberedProfile(current));
    }

    function isSessionForeground(current: Session) {
        const { ui } = host;
        return typeof ui.currentPlace === "function"
            && resolveSunbirdCommandAccount(ui, { currentUserId: current.accountId }) === current.accountId;
    }

    async function synchronizeNow(current: Session) {
        const active = () => isCurrent(current) && isSessionForeground(current) && (!current.rememberedProfile || ownsRememberedProfile(current));
        if (current.manual || current.actionOpen || !active()) return;
        const wasRetrying = current.automaticRetry;
        current.actionOpen = true;
        current.synchronizingFromSettings = true;
        try {
            const result = await checkAutomaticSync(current);
            if (!active()) return;
            if (result === "synced") status("Vérification Cloud terminée.");
            if (result === "empty") status("Aucune sauvegarde disponible pour les éléments synchronisés.");
            if (result === "retry" && wasRetrying) status("Cloud toujours indisponible. Un nouvel essai reste prévu.");
        } finally {
            current.synchronizingFromSettings = false;
            current.actionOpen = false;
        }
    }

    function describeSync(current: Session) {
        if (current.manual) return "Les transferts manuels sont activés pour cette session.";
        const direction = current.uploadOnly ? "Envoi automatique" : current.nonceSource ? "Envoi et réception automatiques" : "Réception automatique";
        const scope = !current.settings ? "QuickCSS uniquement" : current.css ? "réglages et QuickCSS" : "réglages";
        const lines = [direction + " · " + scope];
        if (current.themeFollow) {
            const scope = "checkpoint" in current.themeFollow ? "sur ce PC" : "pour cette session";
            lines.push("Thème de base · Réception automatique " + scope + " depuis la version " + current.themeFollow.version + ".");
        } else if (current.themeFollowNotice) lines.push(current.themeFollowNotice);
        if (current.receiving) lines.push("Vérification Cloud en cours.");
        else if (current.automaticRetry) lines.push("Dernière vérification incomplète. Nouvel essai automatique prévu.");
        else if (!current.lastAutomaticCheck) lines.push("En attente de la première vérification Cloud.");
        const last = current.lastAutomaticCheck;
        if (last) {
            const date = new Date(last.at).toISOString().slice(0, 19).replace("T", " ");
            lines.push("Dernière vérification réussie · " + date + " UTC");
            if (last.result === "empty" && !current.automaticRetry && !current.receiving) {
                lines.push("Aucune sauvegarde disponible pour les éléments synchronisés.");
            }
        }
        return lines.join("\n\n");
    }

    function canDownloadWasm(current: Session) {
        return Boolean(current.settings) && !current.manual && !current.uploadOnly
            && typeof host.prepareWasmRestore === "function" && isSessionForeground(current);
    }

    function canDownloadManually(current: Session) {
        const foreground = typeof host.ui.currentPlace === "function" ? isSessionForeground(current) : current.manual;
        return !current.uploadOnly && foreground && (!current.rememberedProfile || ownsRememberedProfile(current));
    }

    function canUploadTheme(current: Session) {
        return Boolean(current.settings) && canUploadManually(current) && typeof host.prepareNonceSource === "function"
            && typeof host.themes?.supported === "function" && typeof host.themes.list === "function"
            && isSessionForeground(current) && (!current.rememberedProfile || ownsRememberedProfile(current));
    }

    function manualOnlineThemes(foreground: () => boolean) {
        const { fetchBytes, themes } = host;
        if (typeof fetchBytes === "function" && typeof themes?.installLocalCssForForeground === "function") return {
            fetchBytes: fetchBytes.bind(host), install: themes.installLocalCssForForeground.bind(themes), foreground
        };
    }

    async function runManualTransfer(direction: "upload" | "uploadTheme" | "mirrorTheme" | "download" | "downloadWasm", expected?: Session) {
        const current = session;
        if (!current || (expected && expected !== current) || !isCurrent(current) || current.actionOpen) return;
        const onlyWasm = direction === "downloadWasm";
        const onlyTheme = direction === "uploadTheme" || direction === "mirrorTheme";
        if (direction === "upload" && !canUploadManually(current)) return;
        if (onlyTheme && !canUploadTheme(current)) return;
        const download = direction === "download";
        if (download && !canDownloadManually(current)) return;
        if (onlyWasm && !canDownloadWasm(current)) return;
        current.actionOpen = true;
        const active = () => isCurrent(current) && (!onlyWasm || isSessionForeground(current))
            && (!download || canDownloadManually(current))
            && (direction !== "upload" || canUploadManually(current))
            && (!onlyTheme || canUploadTheme(current));
        try {
            await current.receiving;
            if (!active()) return;
            if (download && current.pinDmsCheckpoint && (!await current.pinDmsCheckpoint.checkOwner() || !active())) return;
            const { cloud, crypto } = current;
            const { themes, prepareInitialSettings, prepareSettingsDownload, prepareWasmRestore, ui } = host;
            if (direction === "upload" || onlyTheme) {
                const nonceSource = current.nonceSource ?? await host.prepareNonceSource?.();
                if (!active()) return;
                if (!nonceSource) return status("Le chiffrement des envois Cloud n’est pas disponible sur cet appareil.");
                if (onlyTheme) {
                    await runManualCloudThemeUpload({
                        cloud, crypto, nonceSource, themes, ui, active,
                        operation: direction === "mirrorTheme" ? "mirror" : "append",
                        setDispatchGuard(check) { current.manualUploadGuard = check; }
                    });
                    return;
                }
                const initial = current.settings ? { baseline: capture(current.uploadOnly, current.accountId) } : undefined;
                const uploadThemes = current.manual || current.uploadOnly || current.cssCheckpoint || (!current.settings && current.css)
                    ? themes : undefined;
                const result = await prepareManualCloudUpload({
                    cloud, crypto, nonceSource, accountId: current.accountId, themes: uploadThemes, ui, active,
                    setDispatchGuard(check) { current.manualUploadGuard = check; },
                    prepareInitialSettings: current.settings ? () => prepareInitialSettings?.(current.accountId) ?? {} : undefined
                });
                if (!result || !active()) return;
                if (result.item === "quickCss") current.css?.acknowledgeTransfer(result.revision, result.css);
                const checkpoint = result.item === "settings" ? current.settingsCheckpoint : current.cssCheckpoint;
                if (!checkpoint) return;
                if (result.created) checkpoint.progress.clear();
                else checkpoint.progress.begin(result.revision);
                if (result.item === "settings") recordSettingsUpload?.(result.preferences, checkpoint.progress, result.created ? initial?.baseline : undefined);
                else checkpoint.progress.record("quickCss", result.css);
                await checkpoint.save(result.revision);
            } else {
                const onlineThemes = manualOnlineThemes(() => isSessionForeground(current));
                const result = await runManualCloudDownload({
                    cloud, crypto, themes: current.manual || current.css ? themes : undefined, prepareWasmRestore, onlyWasm,
                    accountId: current.accountId,
                    ...(!current.settings && { onlyQuickCss: true }),
                    installedThemes: isSessionForeground(current) ? themes : undefined,
                    onlineThemes,
                    prepareSettingsDownload: preferences => prepareSettingsDownload?.(preferences, current.accountId),
                    isWasmActive: () => isSessionForeground(current),
                    setWasmCleanup(close) { current.cancelWasmRestore = close; },
                    ui, active
                });
                if (!result || !active() || current.manual) return;
                const checkpoint = result.item === "settings" ? current.settingsCheckpoint : current.cssCheckpoint;
                checkpoint?.progress.begin(result.revision);
                if (result.item === "settings") {
                    if (!current.settings) return;
                    current.unacknowledged = undefined;
                    const pinCheckpoint = current.pinDmsCheckpoint;
                    const reviewedPins = result.settings.some(({ key }) => key === pinDmsCloudField.key) ? pinCheckpoint : undefined;
                    reviewedPins?.progress.begin(result.revision);
                    recordSettingsDownload?.(result.settings, current.settings.baseline, checkpoint?.progress, reviewedPins?.progress);
                    if (reviewedPins?.progress.has(pinDmsCloudField.key) && !await reviewedPins.save(result.revision) && active()) {
                        status("La réception locale a réussi. Le point de reprise PinDMs n’a pas pu être enregistré.");
                    }
                } else {
                    current.css?.acknowledgeTransfer(result.revision, result.css);
                    checkpoint?.progress.record("quickCss", result.css);
                }
                if (checkpoint && !await checkpoint.save(result.revision) && active()) {
                    status("La réception locale a réussi. Le point de reprise Cloud n’a pas pu être enregistré.");
                }
            }
        } catch (error) {
            if (!active()) return;
            if (isUnauthorized(error)) {
                stop();
                status("La clé a été refusée. La session Cloud est arrêtée.");
            } else status("Le transfert Cloud n’a pas pu être terminé.");
        } finally {
            current.actionOpen = false;
        }
    }

    async function createInitialSettings(current: Session, active: () => boolean) {
        if (!current.settings) return;
        const nonceSource = current.nonceSource;
        const available = nonceSource && host.prepareInitialSettings?.(current.accountId);
        if (!nonceSource || !available?.all) {
            return status("Aucune sauvegarde de réglages disponible. La création nécessite le mode bidirectionnel et des réglages compatibles.");
        }

        const options = [];
        if (available.modified) options.push({ label: "Réglages modifiés", selection: available.modified });
        options.push({ label: "Tous les réglages compatibles", selection: available.all });
        const choice = await host.ui.showSheet({
            title: historyTitle,
            text: "Cet espace Cloud est vide pour les réglages. Choisis les réglages à inclure dans la première sauvegarde.",
            options: [...options.map(option => option.label), "Fermer"]
        });
        const selected = options[choice]?.selection;
        if (!active() || !selected) return;

        const confirmation = await host.ui.showSheet({
            title: "Première sauvegarde de réglages",
            text: "Ces valeurs seront chiffrées et pourront s’appliquer aux mêmes réglages sur tes autres appareils.\n\n"
                + selected.preview,
            options: ["Créer la sauvegarde", "Annuler"]
        });
        if (confirmation !== 0 || !active()) return;
        const local = capture(current.uploadOnly, current.accountId);
        if (!selected.isUnchanged()) return status("Les réglages ont changé pendant l’aperçu. Rouvre l’historique pour actualiser la liste.");
        reconcileSettings(selected.preferences, local, false, !current.uploadOnly);
        const canSend = () => active() && selected.isUnchanged();
        current.manualUploadGuard = canSend;
        const result = await createSunbirdCloudJsonSettings(current.cloud, current.crypto, selected.preferences, nonceSource, active, current.accountId)
            .finally(() => { current.manualUploadGuard = undefined; });
        if (!active()) return;
        current.unacknowledged = undefined;
        current.settings.baseline = local;
        current.settingsSnapshot = { revision: result.entry.etag, preferences: result.preferences, enabledThemes: undefined };
        if (current.settingsCheckpoint) {
            const { progress, save } = current.settingsCheckpoint;
            progress.clear();
            recordSettingsUpload?.(result.preferences, progress, local);
            await save(result.entry.etag);
        }
        status("Première sauvegarde de réglages créée.");
    }

    async function openHistory(initialSettings = false) {
        const current = session;
        if (!current || !isCurrent(current)) {
            return status("Démarre la synchronisation directe pour consulter l’historique Cloud.");
        }
        if (current.actionOpen) return;
        current.actionOpen = true;
        const active = () => isCurrent(current);
        try {
            await current.receiving;
            if (!active()) return;

            let key: CloudManifestEntry["key"] = current.settings ? "settings" : "quickCss";
            if (current.settings && !initialSettings && (current.css || (current.manual && typeof host.themes?.quickCss === "function"))) {
                const choice = await host.ui.showSheet({
                    title: historyTitle, text: "Choisis la sauvegarde dont tu veux voir les versions.",
                    options: ["Réglages", "QuickCSS", "Annuler"]
                });
                if (!active() || (choice !== 0 && choice !== 1)) return;
                if (choice === 1) key = "quickCss";
            }

            const { entries } = await current.cloud.getManifest();
            if (!active()) return;
            const latest = entries.find(entry => entry.key === key);
            if (!latest && key === "settings") {
                await createInitialSettings(current, active);
                return;
            }
            if (!latest) return status("Aucune sauvegarde disponible pour cet élément.");
            const history = await current.cloud.getHistory(key, active);
            if (!active()) return;
            // The Cloud can change between the two reads. The PUT will still require the
            // exact revision presented to the user before they confirmed.
            const previous = history.filter(entry => entry.version < latest.version);
            const summary = "Version actuelle · " + versionLabel(latest);
            const canRestore = Boolean(current.nonceSource) && !current.uploadOnly;
            if (!canRestore || !previous.length) {
                await host.ui.showSheet({
                    title: historyTitle,
                    text: summary + "\n\n" + (previous.map(versionLabel).join("\n") || "Aucune version précédente.")
                        + (!canRestore && previous.length ? "\n\nLa restauration Cloud est disponible en mode bidirectionnel." : ""),
                    options: ["Fermer"]
                });
                return;
            }
            const choice = await host.ui.showSheet({
                title: historyTitle, text: summary + "\n\nSélectionne la version à restaurer.",
                options: [...previous.map(versionLabel), "Annuler"]
            });
            const selected = previous[choice];
            if (!selected || !active()) return;
            const confirm = await host.ui.showSheet({
                title: historyTitle,
                text: "Restaurer " + versionLabel(selected) + " comme nouvelle version Cloud ?"
                    + "\n\nCette version complète remplacera la sauvegarde actuelle et sera disponible sur tes autres appareils.",
                options: ["Restaurer", "Annuler"]
            });
            if (confirm !== 0 || !active()) return;

            const settings = current.settings;
            const localSettings = settings ? { baseline: capture(current.uploadOnly, current.accountId) } : undefined;
            const localCss = selected.key === "quickCss" ? prepareSunbirdQuickCss(host.themes, status, { accountId: current.accountId }) : undefined;
            if (selected.key === "quickCss" && !localCss) return status("Le QuickCSS local est indisponible.");
            const cssBeforeRestore = localCss && host.themes?.quickCss?.();
            const result = await restoreSunbirdCloudJsonRevision(current.cloud, current.crypto, latest, selected, active);
            if (!active()) return;
            try {
                const checkpoint = result.key === "settings" ? current.settingsCheckpoint : current.cssCheckpoint;
                if (checkpoint && (!await checkpoint.checkOwner() || !ownsRememberedProfile(current))) return;
                if (result.key === "settings") {
                    if (!settings || !localSettings) return;
                    current.unacknowledged = undefined;
                    current.settingsSnapshot = undefined;
                    settings.baseline = localSettings.baseline;
                    reconcileSettings(result.snapshot.preferences, settings.baseline, false, true, undefined, undefined,
                        result.snapshot.unsupportedSettings, true);
                    current.settingsSnapshot = { revision: result.restored.etag, ...result.snapshot };
                    if (checkpoint) {
                        checkpoint.progress.clear();
                        recordSettingsUpload?.(result.snapshot.preferences, checkpoint.progress, settings.baseline, true);
                        await checkpoint.save(result.restored.etag);
                    }
                } else if (localCss) {
                    current.css = localCss;
                    await localCss(current.cloud, current.crypto, result.restored, current.nonceSource, active, result.css);
                    if (checkpoint && active()) {
                        const local = host.themes?.quickCss?.();
                        if (typeof local !== "string") throw new Error("QuickCSS local indisponible.");
                        const normalized = local.trim() ? local : "";
                        const diverged = normalized !== result.css;
                        if (diverged && local === cssBeforeRestore) throw new Error("Échec de l’application du QuickCSS.");
                        checkpoint.progress.clear();
                        checkpoint.progress.record("quickCss", normalized, result.css, diverged);
                        await checkpoint.save(result.restored.etag);
                    }
                }
            } catch {
                if (active()) status("Version Cloud restaurée. L’application locale sera retentée.");
                return;
            }
            if (active()) status("Version Cloud restaurée · v" + result.restored.version);
        } catch (error) {
            if (!active()) return;
            if (isUnauthorized(error)) {
                stop();
                return status("La clé a été refusée. La synchronisation Cloud directe est arrêtée.");
            }
            status(error instanceof SunbirdCloudJsonError && error.code === "version_conflict"
                ? "La sauvegarde a changé sur un autre appareil. Rouvre l’historique avant de réessayer."
                : "Impossible de consulter ou de restaurer cette version Cloud.");
        } finally {
            current.actionOpen = false;
        }
    }

    async function eraseCloudAccount(current: Session, active: () => boolean) {
        const confirmed = await host.ui.showSheet({
            title: "Supprimer l’espace Cloud",
            text: "Toutes les sauvegardes et leurs versions seront supprimées pour cette clé Cloud. Cette action est définitive et déconnecte cet appareil.",
            options: ["Supprimer l’espace et déconnecter", "Annuler"]
        });
        if (confirmed !== 0 || !active()) return;

        try {
            if (remembered && current.rememberedProfile) {
                if (await remembered.currentAccount() !== current.accountId || !active()) return;
                if (!remembered.forget(current.accountId, current.rememberedProfile) && remembered.read(current.accountId)) {
                    return status("L’association Cloud a changé. Rouvre la gestion des sauvegardes avant de réessayer.");
                }
                revokePublication(current.accountId);
            }
        } catch {
            return status("Le retrait de la clé enregistrée a échoué. Réessaie depuis le compte actif.");
        }

        let acknowledged = false;
        try {
            await current.cloud.deleteAccount(active);
            acknowledged = true;
        } finally {
            const notify = active();
            if (session === current) stop();
            if (notify) status(acknowledged
                ? "Espace Cloud supprimé et appareil déconnecté."
                : "Appareil déconnecté. La suppression distante reste à vérifier.");
        }
    }

    async function manageCloud() {
        const current = session;
        const settings = current?.settings;
        if (!current || !settings || !isCurrent(current) || current.actionOpen) return;
        current.actionOpen = true;
        const active = () => isCurrent(current);
        const label = (key: CloudManifestEntry["key"]) => key === "settings" ? "Réglages" : "QuickCSS";
        const describe = ({ key, version }: CloudManifestEntry) => label(key) + " · v" + version;
        let removed = 0;
        try {
            await current.receiving;
            if (!active()) return;
            const { entries } = await current.cloud.getManifest();
            if (!active()) return;
            const actions = entries.map(entry => ({ label: describe(entry), selected: [entry] }));
            if (entries.length > 1) actions.push({ label: "Supprimer toutes les sauvegardes", selected: entries });
            const choice = await host.ui.showSheet({
                title: manageTitle,
                text: "Choisis une sauvegarde à supprimer ou retire toutes les données de cet espace Cloud.",
                options: [...actions.map(action => action.label), "Supprimer l’espace Cloud", "Fermer"]
            });
            if (!active()) return;
            if (choice === actions.length) {
                await eraseCloudAccount(current, active);
                return;
            }
            const selected = actions[choice]?.selected;
            if (!selected) return;
            const all = selected.length > 1;
            const confirmed = await host.ui.showSheet({
                title: all ? "Supprimer les sauvegardes Cloud" : "Supprimer la sauvegarde Cloud",
                text: selected.map(describe).join("\n") + "\n\nLes sauvegardes sélectionnées et leurs anciennes versions seront supprimées.",
                options: [all ? "Supprimer les sauvegardes" : "Supprimer la sauvegarde", "Annuler"]
            });
            if (confirmed !== 0 || !active()) return;
            for (const entry of selected) {
                await current.cloud.deleteItem(entry, active);
                if (!active()) return;
                removed++;
                if (entry.key === "settings") {
                    settings.baseline = capture(current.uploadOnly, current.accountId);
                    current.settingsSnapshot = undefined;
                    current.unacknowledged = undefined;
                    current.settingsCheckpoint?.progress.clear();
                    await current.settingsCheckpoint?.save();
                } else if (current.css) {
                    current.css = prepareSunbirdQuickCss(host.themes, status, { uploadOnly: current.uploadOnly, accountId: current.accountId });
                    current.cssCheckpoint?.progress.clear();
                    await current.cssCheckpoint?.save();
                }
            }
            status(all ? "Sauvegardes Cloud supprimées." : "Sauvegarde Cloud supprimée · " + label(selected[0].key));
        } catch (error) {
            if (!active()) return;
            if (isUnauthorized(error)) {
                stop();
                return status("La clé a été refusée. La session Cloud est arrêtée.");
            }
            const detail = error instanceof SunbirdCloudJsonError && error.code === "version_conflict"
                ? "La sauvegarde a changé sur un autre appareil. Rouvre la gestion Cloud avant de réessayer."
                : "Impossible de gérer les sauvegardes Cloud.";
            status(removed ? "Une sauvegarde supprimée. " + detail : detail);
        } finally {
            current.actionOpen = false;
        }
    }

    function beginPairing(accountId: string | null, isForeground?: () => boolean): Pairing | undefined {
        if (!isCloudAccountId(accountId) || !canUseAccount(accountId)) {
            status("Compte Discord indisponible.");
            return;
        }
        if (isActive() || !canBegin()) {
            status("Une opération Cloud est déjà en cours.");
            return;
        }
        knownAccount = accountId;
        startup = undefined;
        return pairing = { accountId, isForeground };
    }

    async function configure(current: Pairing, cloudKey: string, newKey = false) {
        const { accountId } = current;
        const css = prepareSunbirdQuickCss(host.themes, status, { accountId });
        const uploadCss = host.prepareNonceSource ? prepareSunbirdQuickCss(host.themes, status, { uploadOnly: true }) : undefined;
        const modes: { label: string; kind: DirectMode; }[] = [];
        if (!newKey) {
            modes.push({ label: "Recevoir les réglages", kind: "receive" });
            if (css) modes.push({ label: "Inclure le QuickCSS", kind: "css" }, { label: quickCssOnlyTitle, kind: "cssOnly" });
        }
        if (host.prepareNonceSource) {
            modes.push({ label: "Envoyer et recevoir les réglages", kind: "write" });
            if (css) modes.push({ label: "Envoyer et recevoir avec QuickCSS", kind: "writeCss" },
                { label: syncQuickCssOnlyTitle, kind: "writeCssOnly" });
            modes.push({ label: "Envoyer uniquement les réglages", kind: "push" });
            if (uploadCss) modes.push({ label: "Envoyer uniquement, avec QuickCSS", kind: "pushCss" },
                { label: sendQuickCssOnlyTitle, kind: "pushCssOnly" });
        }
        if (!newKey) modes.push({ label: "Transferts manuels", kind: "manual" });
        const choice = await host.ui.showSheet({
            title,
            text: newKey ? "Choisis les données et le sens de synchronisation de ta nouvelle sauvegarde chiffrée."
                : "La première lecture applique les réglages compatibles. Les modes QuickCSS synchronisent la feuille enregistrée par Sunbird."
                    + (host.prepareNonceSource ? "\n\nEn envoi uniquement, les changements locaux sont envoyés après la première vérification. La sauvegarde distante sert à détecter les conflits." : "")
                    + (css || uploadCss ? "\n\nLes modes QuickCSS seul synchronisent la feuille sans toucher aux réglages ni aux Teams GIF." : "")
                    + "\n\nUtilise les boutons de Backpack pour déclencher chaque transfert en mode manuel.",
            options: [...modes.map(({ label }) => label), "Annuler"]
        });
        const mode = modes[choice]?.kind;
        if (!mode || !canContinue(current)) return;
        const settings = isQuickCssOnlyMode(mode) ? undefined : { baseline: capture(isUploadOnly(mode), accountId) };
        let persistent = false;
        if (remembered) {
            const canRemember = mode !== "manual"
                && (!isQuickCssOnlyMode(mode) || await remembered.supportsQuickCssOnly(mode !== "cssOnly"));
            if (!canContinue(current)) return;
            const lifetime = await host.ui.showSheet({
                title,
                text: mode === "manual"
                    ? "Les transferts manuels sont disponibles pendant 30 minutes. Continuer retire la reprise automatique enregistrée pour ce compte."
                    : canRemember
                        ? "Windows peut protéger la clé pour que cette synchronisation reprenne après un redémarrage, sur ce PC et pour ce compte. Le mode temporaire oublie toute clé précédemment enregistrée pour ce compte."
                        : "La reprise du QuickCSS seul nécessite la nouvelle bibliothèque Cloud. Le mode temporaire dure 30 minutes et oublie toute clé précédemment enregistrée pour ce compte.",
                options: canRemember ? ["Pour cette session", "Reprendre sur ce PC", "Annuler"] : ["Pour cette session", "Annuler"]
            });
            if (!canContinue(current) || (lifetime !== 0 && (!canRemember || lifetime !== 1))) return;
            persistent = canRemember && lifetime === 1;
        }
        const options = await prepareMode(mode, isUploadOnly(mode) ? uploadCss : css);
        if (!canContinue(current)) return;
        if (newKey && (!await canLinkNewKey(current) || !canContinue(current))) return;
        let profile: SunbirdCloudProfile | undefined;
        if (remembered && persistent && mode !== "manual") {
            const saved = await remembered.remember(accountId, mode, cloudKey, () => canContinue(current), newKey);
            if (!saved) return;
            profile = remembered.read(accountId);
            if (profile?.mode !== saved.mode || profile.protectedKey !== saved.protectedKey) return;
        } else if (!newKey && remembered) {
            const previous = remembered.read(accountId);
            if (remembered.forget(accountId) && previous && !isQuickCssOnlyMode(previous.mode)) revokePublication(accountId);
        }
        const started = startSession(current, settings, options, persistent, profile);
        if (!started) return;
        try { host.onConfigured?.(); } catch { }
        if (newKey && isCurrent(started)) {
            if (settings) await openHistory(true);
            else await runManualTransfer("upload", started);
        }
    }

    async function canLinkNewKey(current: Pairing) {
        return Boolean(remembered && canContinue(current) && await remembered.currentAccount() === current.accountId
            && canContinue(current) && !remembered.read(current.accountId));
    }

    async function generateAndConfigure(ticket: object, foregroundAccount?: string) {
        const { createKey, prepareNonceSource, ui } = host;
        if (!remembered || !createKey || !prepareNonceSource || !ui.copy) return;
        const accountId = await remembered.currentAccount();
        if (setup !== ticket) return;
        const isForeground = foregroundAccount === undefined ? undefined
            : () => resolveSunbirdCommandAccount(ui, { currentUserId: foregroundAccount }) === foregroundAccount;
        if (!accountId || (foregroundAccount !== undefined && (accountId !== foregroundAccount || !isForeground?.()))) {
            return status("Compte Discord indisponible.");
        }
        if (remembered.read(accountId)) return status("Ce compte est déjà associé à une clé Cloud sur ce PC.");
        const current = beginPairing(accountId, isForeground);
        if (!current) return;
        try {
            const cloudKey = await createKey(() => canContinue(current));
            if (!await canLinkNewKey(current)) return;
            const exportKey = await ui.showSheet({
                title: "Clé de récupération Cloud",
                text: "Garde cette clé dans un gestionnaire de mots de passe ou un fichier privé. Elle permet de retrouver tes sauvegardes. Une personne qui possède la clé peut aussi les lire.",
                options: ["Copier la clé", "Annuler"]
            });
            if (exportKey !== 0 || !await canLinkNewKey(current) || !canContinue(current)) return;
            ui.copy(cloudKey);
            const saved = await ui.showSheet({
                title: "Clé copiée",
                text: "Une fois la clé conservée dans un endroit privé, continue pour choisir le mode de synchronisation.",
                options: ["J’ai conservé la clé", "Annuler"]
            });
            if (saved !== 0 || !await canLinkNewKey(current)) return;
            current.crypto = createSunbirdCloudCrypto(cloudKey);
            await configure(current, cloudKey, true);
        } catch {
            if (canContinue(current)) status("Impossible de créer et d’associer la clé Cloud sur cet appareil.");
        } finally { releasePairing(current); }
    }

    async function configureWithKeyFile(current: Pairing, data: unknown) {
        let cloudKey: string;
        try {
            if (!canContinue(current)) return;
            cloudKey = readKeyFile(data);
            current.crypto = createSunbirdCloudCrypto(cloudKey);
        } catch { return status("Choisis un fichier local contenant uniquement une clé Cloud Midnightcord valide."); }
        finally { if (data instanceof Uint8Array) data.fill(0); }
        await configure(current, cloudKey);
    }

    async function chooseExistingKey(ticket: object, accountId: string, choose: NonNullable<Host["ui"]["chooseLocalFile"]>) {
        const ready = () => setup === ticket && resolveSunbirdCommandAccount(host.ui, { currentUserId: accountId }) === accountId;
        if (!ready()) return;
        const current = beginPairing(accountId, ready);
        if (!current) return;
        try {
            const data = await choose({ maxBytes: maxKeyFileBytes });
            if (data !== null) await configureWithKeyFile(current, data);
        } catch {
            if (canContinue(current)) status("Impossible d’ouvrir le fichier de clé Cloud.");
        } finally { releasePairing(current); }
    }

    async function unlinkDevice(accountId: string, profile: SunbirdCloudProfile, isForeground: () => boolean) {
        if (!remembered || !isForeground()) return;
        try {
            if (!sameResumeProfile(profile, remembered.read(accountId))) {
                return status("L’association Cloud a changé. Rouvre les réglages Cloud.");
            }
            const choice = await host.ui.showSheet({
                title: unlinkTitle,
                text: "La clé enregistrée sera retirée de cet appareil. Tes sauvegardes resteront accessibles sur tes autres appareils associés.",
                options: [unlinkTitle, "Annuler"]
            });
            if (choice !== 0 || !isForeground() || await remembered.currentAccount() !== accountId || !isForeground()) return;
            const latest = remembered.read(accountId);
            if (!sameResumeProfile(profile, latest)) return status("L’association Cloud a changé. Rouvre les réglages Cloud.");
            if (!remembered.forget(accountId, latest) || remembered.read(accountId)) {
                return status("La clé enregistrée n’a pas pu être retirée.");
            }
            stop();
            if (!isQuickCssOnlyMode(profile.mode)) revokePublication(accountId);
            status("Cet appareil a été dissocié du Cloud.");
        } catch {
            if (isForeground()) status("La clé enregistrée n’a pas pu être retirée.");
        }
    }

    async function copyRecoveryKey(accountId: string, profile: SunbirdCloudProfile, isForeground: () => boolean) {
        const { ui } = host;
        if (!remembered || typeof ui.copy !== "function") return;
        const active = () => {
            try { return isForeground() && sameResumeProfile(profile, remembered.read(accountId)); }
            catch { return false; }
        };
        try {
            if (!active()) return;
            const choice = await ui.showSheet({
                title: copyRecoveryKeyTitle,
                text: "Le presse-papiers recevra la clé Cloud de ce compte. Garde-la dans un endroit privé pour pouvoir associer un autre appareil.",
                options: ["Copier la clé", "Annuler"]
            });
            if (choice !== 0 || !active() || await remembered.currentAccount() !== accountId || !active()) return;
            const key = await remembered.unlock(accountId, profile, active);
            if (!active() || await remembered.currentAccount() !== accountId || !active()) return;
            ui.copy(key);
            if (active()) status("Clé de récupération Cloud copiée.");
        } catch { if (active()) status("Impossible de copier la clé de récupération Cloud."); }
    }

    async function showRememberedIdentity(accountId: string, profile: SunbirdCloudProfile, isForeground: () => boolean) {
        if (!remembered) return;
        const active = () => isForeground() && sameResumeProfile(profile, remembered.read(accountId));
        try {
            if (!active() || await remembered.currentAccount() !== accountId || !active()) return;
            const crypto = createSunbirdCloudCrypto(await remembered.unlock(accountId, profile, active));
            let fingerprint: string | null;
            try { fingerprint = crypto.getFingerprint(); }
            finally { crypto.close(); }
            if (!fingerprint || !active() || await remembered.currentAccount() !== accountId || !active()) return;
            await host.ui.showSheet({
                title: identityTitle,
                text: `Empreinte de la clé enregistrée · ${fingerprint}\n\nCompare cette empreinte avec celle affichée sur l’autre appareil.`,
                options: ["Fermer"]
            });
        } catch { if (isForeground()) status("Impossible de vérifier l’identité Cloud enregistrée."); }
    }

    async function showRememberedHistory(accountId: string, profile: SunbirdCloudProfile, isForeground: () => boolean) {
        if (!remembered) return;
        const active = () => isForeground() && sameResumeProfile(profile, remembered.read(accountId));
        const ownsProfile = async () => active() && await remembered.currentAccount() === accountId && active();
        const quickCssOnly = isQuickCssOnlyMode(profile.mode);
        let crypto: CloudSession | undefined;
        try {
            if (!active()) return;
            const quickCssChoice = { key: "quickCss", label: "QuickCSS" } as const;
            const choices = quickCssOnly ? [quickCssChoice] : [{ key: "settings", label: "Réglages" } as const, quickCssChoice];
            const choice = await host.ui.showSheet({
                title: historyTitle,
                text: "Choisis la sauvegarde dont tu veux voir les versions.",
                options: [...choices.map(item => item.label), "Annuler"]
            });
            const item = choices[choice];
            if (!item || !await ownsProfile() || !active()) return;
            const themes = host.themes;
            const canRestore = item.key === "settings"
                ? profile.mode === "write" || profile.mode === "writeCss"
                : (profile.mode === "writeCss" || profile.mode === "writeCssOnly") && themes?.supported?.() === true
                    && typeof themes.quickCss === "function" && typeof themes.setQuickCss === "function";
            let confirmed = false;
            crypto = createSunbirdCloudCrypto(await remembered.unlock(accountId, profile, active));
            const cloud = createSunbirdCloudJsonClient(async (url, init, requestCurrent) => {
                if (init.method !== "GET" && (!confirmed || init.method !== "PUT"
                    || !url.endsWith("/v1/cloud/data/" + item.key))) throw new SunbirdCloudJsonError("invalid_request");
                if (!await ownsProfile() || !active() || requestCurrent?.() === false) throw new SunbirdCloudJsonError("credential_changed");
                return host.fetch(url, init, requestCurrent ?? active);
            }, () => active() ? crypto?.getAuthorization() : null, undefined,
            quickCssOnly ? { quickCssOnly: canRestore ? "write" : "read" } : undefined);

            const { entries } = await cloud.getManifest();
            if (!await ownsProfile() || !active()) return;
            const latest = entries.find(entry => entry.key === item.key);
            const title = historyTitle + " · " + item.label;
            const history = latest ? await cloud.getHistory(item.key, active) : [];
            if (!await ownsProfile() || !active()) return;
            const previous = latest ? history.filter(entry => entry.version < latest.version) : [];
            const summary = latest ? "Version actuelle · " + versionLabel(latest) : "Aucune sauvegarde disponible pour cet élément.";
            if (!latest || !previous.length || !canRestore) {
                const description = latest ? summary + "\n\n" + (previous.map(versionLabel).join("\n") || "Aucune version précédente.") : summary;
                crypto.close();
                crypto = undefined;
                await host.ui.showSheet({ title, text: description, options: ["Fermer"] });
                return;
            }
            const selected = previous[await host.ui.showSheet({
                title, text: summary + "\n\nSélectionne la version à restaurer.",
                options: [...previous.map(versionLabel), "Fermer"]
            })];
            if (!selected || !await ownsProfile() || !active()) return;
            const confirmation = await host.ui.showSheet({
                title,
                text: "Restaurer " + versionLabel(selected) + " comme nouvelle version Cloud ?"
                    + "\n\nCette version remplace la sauvegarde actuelle et sera disponible sur tes autres appareils."
                    + "\n" + (item.key === "settings" ? "Les réglages compatibles seront appliqués sur cet appareil." : "Ton QuickCSS sera remplacé sur cet appareil.")
                    + "\nLa synchronisation automatique reste arrêtée.",
                options: ["Restaurer", "Annuler"]
            });
            if (confirmation !== 0 || !await ownsProfile() || !active()) return;
            const baseline = item.key === "settings" ? { value: capture(false, accountId) } : undefined;
            const cssBeforeRestore = item.key === "quickCss" ? themes?.quickCss?.() : undefined;
            if (item.key === "quickCss" && typeof cssBeforeRestore !== "string") return status("Le QuickCSS local est indisponible.");
            confirmed = true;
            const result = await restoreSunbirdCloudJsonRevision(cloud, crypto, latest, selected, active);
            if (!await ownsProfile() || !active()) return;

            let keptLocalCss = false;
            try {
                const progress = createSunbirdUploadProgress(createUploadCheckpoint(crypto, {
                    accountId, mode: profile.mode, protectedKey: profile.protectedKey, item: result.key
                }), undefined);
                if (result.key === "settings" && baseline) {
                    reconcileSettings(result.snapshot.preferences, baseline.value, false, true, undefined, undefined,
                        result.snapshot.unsupportedSettings, true);
                    recordSettingsUpload?.(result.snapshot.preferences, progress, baseline.value, true);
                } else if (result.key === "quickCss" && cssBeforeRestore !== undefined) {
                    if (themes?.supported?.() !== true) throw new Error("Le QuickCSS local est indisponible.");
                    const applied = themes.setQuickCss?.(result.css, cssBeforeRestore, accountId);
                    if (!active()) return;
                    const css = themes.quickCss?.();
                    if (typeof css !== "string") throw new Error("Le QuickCSS local est indisponible.");
                    const normalized = css.trim() ? css : "";
                    keptLocalCss = normalized !== result.css;
                    if (keptLocalCss && (applied || css === cssBeforeRestore)) throw new Error("Échec de l’application du QuickCSS.");
                    progress.record("quickCss", normalized, result.css, keptLocalCss);
                }
                const saved = await remembered.persistCheckpoint(accountId, profile, result.key, progress.snapshot(result.restored.etag), active,
                    { checkpoint: profile.checkpoints?.[result.key], paused: profile.paused });
                if (!active()) return;
                if (!saved) status("Version Cloud restaurée. Le point de reprise n’a pas pu être enregistré.");
                else if (keptLocalCss) status("Version Cloud restaurée. Le QuickCSS modifié pendant la restauration est conservé sur cet appareil.");
                else status("Version Cloud restaurée · v" + result.restored.version);
            } catch {
                if (active()) status("Version Cloud restaurée. Certains réglages locaux n’ont pas pu être appliqués.");
            }
        } catch (error) {
            if (!await ownsProfile().catch(() => false) || !active()) return;
            status(error instanceof SunbirdCloudJsonError && error.code === "version_conflict"
                ? "La sauvegarde a changé sur un autre appareil. Rouvre l’historique avant de réessayer."
                : "Impossible de consulter ou de restaurer cette version Cloud.");
        } finally { crypto?.close(); }
    }

    async function downloadRemembered(accountId: string, profile: SunbirdCloudProfile, ticket: Setup, isForeground: () => boolean) {
        if (!remembered || isUploadOnly(profile.mode)) return;
        const active = () => {
            try { return isForeground() && sameResumeProfile(profile, remembered.read(accountId)); }
            catch { return false; }
        };
        const ownsProfile = async () => active() && await remembered.currentAccount() === accountId && active();
        const quickCssOnly = isQuickCssOnlyMode(profile.mode);
        const includesCss = quickCssOnly || profile.mode === "css" || profile.mode === "writeCss";
        const { themes, ui, prepareSettingsDownload, prepareWasmRestore } = host;
        let crypto: CloudSession | undefined;
        try {
            if (!await ownsProfile()) return;
            const unlocked = crypto = createSunbirdCloudCrypto(await remembered.unlock(accountId, profile, active));
            const cloud = createSunbirdCloudJsonClient(async (url, init, requestCurrent) => {
                const isAllowedItem = (!quickCssOnly && url.endsWith("/v1/cloud/data/settings"))
                    || (includesCss && url.endsWith("/v1/cloud/data/quickCss"));
                if (init.method !== "GET" || !(isAllowedItem || url.endsWith("/v1/cloud/manifest"))) {
                    throw new SunbirdCloudJsonError("invalid_request");
                }
                const current = () => active() && requestCurrent?.() !== false;
                if (!current() || !await ownsProfile() || !current()) throw new SunbirdCloudJsonError("credential_changed");
                const response = await host.fetch(url, init, current);
                if (!await ownsProfile() || !current()) throw new SunbirdCloudJsonError("credential_changed");
                return response;
            }, () => active() ? unlocked.getAuthorization() : null, undefined, quickCssOnly ? { quickCssOnly: "read" } : undefined);
            const baseline = !quickCssOnly ? { value: capture(false, accountId) } : undefined;
            const receipt = await runManualCloudDownload({
                cloud, crypto: unlocked, themes: includesCss ? themes : undefined, installedThemes: themes,
                onlineThemes: quickCssOnly ? undefined : manualOnlineThemes(active),
                accountId, ...(quickCssOnly && { onlyQuickCss: true }), prepareWasmRestore,
                prepareSettingsDownload: preferences => prepareSettingsDownload?.(preferences, accountId),
                isWasmActive: active, setWasmCleanup(close) { ticket.cancelWasmRestore = close; },
                ui, active
            });
            if (!receipt || !await ownsProfile()) return;

            const progressFor = (item: "settings" | "quickCss" | "pinDms") => {
                const progress = createSunbirdUploadProgress(createUploadCheckpoint(unlocked, {
                    accountId, mode: profile.mode, protectedKey: profile.protectedKey, item
                }), profile.checkpoints?.[item]);
                progress.begin(receipt.revision);
                return progress;
            };
            const tracked = receipt.item === "settings" ? profile.mode === "write" || profile.mode === "writeCss"
                : quickCssOnly || profile.mode === "writeCss";
            const itemProgress = tracked ? progressFor(receipt.item) : undefined;
            const pinProgress = host.pinDmsReceiveEnabled && (profile.mode === "receive" || profile.mode === "css") && receipt.item === "settings"
                && receipt.settings.some(({ key }) => key === pinDmsCloudField.key) ? progressFor("pinDms") : undefined;
            if (receipt.item === "settings" && baseline) {
                recordSettingsDownload?.(receipt.settings, baseline.value, itemProgress, pinProgress);
            } else if (receipt.item === "quickCss") itemProgress?.record("quickCss", receipt.css);
            const progress = itemProgress ?? (pinProgress?.has(pinDmsCloudField.key) ? pinProgress : undefined);
            const item = itemProgress ? receipt.item : "pinDms";
            if (progress && !await remembered.persistCheckpoint(accountId, profile, item, progress.snapshot(receipt.revision), active,
                { checkpoint: profile.checkpoints?.[item], paused: profile.paused }) && await ownsProfile()) {
                status("La réception locale a réussi. Le point de reprise Cloud n’a pas pu être enregistré.");
            }
        } catch {
            if (active()) status("Impossible de télécharger cette sauvegarde avec l’association Cloud enregistrée.");
        } finally { crypto?.close(); }
    }

    async function uploadRemembered(accountId: string, profile: SunbirdCloudProfile, isForeground: () => boolean) {
        const { prepareNonceSource, prepareInitialSettings, themes, ui } = host;
        if (!remembered || !prepareNonceSource || !canWriteCloud(profile.mode)) return;
        const active = () => {
            try { return isForeground() && sameResumeProfile(profile, remembered.read(accountId)); }
            catch { return false; }
        };
        const ownsProfile = async () => active() && await remembered.currentAccount() === accountId && active();
        const quickCssOnly = isQuickCssOnlyMode(profile.mode);
        const includesCss = quickCssOnly || profile.mode === "writeCss" || profile.mode === "pushCss";
        let crypto: CloudSession | undefined;
        let dispatchGuard: (() => boolean) | undefined;
        try {
            if (!await ownsProfile()) return;
            const nonceSource = await prepareNonceSource();
            if (!await ownsProfile()) return;
            const unlocked = crypto = createSunbirdCloudCrypto(await remembered.unlock(accountId, profile, active));
            const cloud = createSunbirdCloudJsonClient(async (url, init, requestCurrent) => {
                const isAllowedItem = (!quickCssOnly && url.endsWith("/v1/cloud/data/settings"))
                    || (includesCss && url.endsWith("/v1/cloud/data/quickCss"));
                const writing = init.method === "PUT";
                if (!(writing ? isAllowedItem : init.method === "GET" && (isAllowedItem || url.endsWith("/v1/cloud/manifest")))) {
                    throw new SunbirdCloudJsonError("invalid_request");
                }
                const current = () => active() && requestCurrent?.() !== false;
                const canDispatch = () => current() && (!writing || dispatchGuard?.() === true);
                if (!canDispatch() || !await ownsProfile() || !canDispatch()) throw new SunbirdCloudJsonError("credential_changed");
                const response = await host.fetch(url, init, canDispatch);
                if (!await ownsProfile() || !current()) throw new SunbirdCloudJsonError("credential_changed");
                return response;
            }, () => active() ? unlocked.getAuthorization() : null, undefined, quickCssOnly ? { quickCssOnly: "write" } : undefined);
            const initial = !quickCssOnly ? { baseline: capture(isUploadOnly(profile.mode), accountId) } : undefined;
            const result = await prepareManualCloudUpload({
                cloud, crypto: unlocked, nonceSource, accountId, themes: includesCss ? themes : undefined, ui, active,
                prepareInitialSettings: quickCssOnly ? undefined : () => prepareInitialSettings?.(accountId) ?? {},
                setDispatchGuard(check) { dispatchGuard = check; }
            });
            if (!result || !await ownsProfile()) return;

            const { item, revision } = result;
            const checkpoint = profile.checkpoints?.[item];
            const progress = createSunbirdUploadProgress(createUploadCheckpoint(unlocked, {
                accountId, mode: profile.mode, protectedKey: profile.protectedKey, item
            }), checkpoint);
            if (result.created) progress.clear();
            else progress.begin(revision);
            if (result.item === "settings") recordSettingsUpload?.(result.preferences, progress, result.created ? initial?.baseline : undefined);
            else progress.record("quickCss", result.css);
            if (!await remembered.persistCheckpoint(accountId, profile, item, progress.snapshot(revision), active,
                { checkpoint, paused: profile.paused }) && await ownsProfile()) {
                status("L’envoi Cloud a réussi. Le point de reprise Cloud n’a pas pu être enregistré.");
            }
        } catch {
            if (active()) status("Impossible d’envoyer cette sauvegarde avec l’association Cloud enregistrée.");
        } finally { crypto?.close(); }
    }

    async function openSetup(foregroundAccount?: string) {
        if (setup || isActive() || !canBegin()) return;
        const ticket: Setup = {};
        setup = ticket;
        const accountId = foregroundAccount ?? resolveSunbirdCommandAccount(host.ui, { currentUserId: null });
        const isForeground = () => setup === ticket && accountId !== null && canPair(accountId)
            && resolveSunbirdCommandAccount(host.ui, { currentUserId: accountId }) === accountId;
        const canChoose = () => setup === ticket && !isActive() && canBegin() && (accountId === null || isForeground());
        try {
            if (!canChoose()) return;
            const profile = accountId ? remembered?.read(accountId) : undefined;
            const canCreate = Boolean(!profile && remembered && host.createKey && host.prepareNonceSource && host.ui.copy);
            const primary = profile ? "Reprendre la synchronisation" : canCreate ? "Créer une clé" : undefined;
            const choose = host.ui.chooseLocalFile;
            const pairingCommand = typeof host.commands?.register === "function";
            const associate = typeof choose === "function" || pairingCommand
                ? (profile ? "Associer une autre clé" : "Associer une clé existante") : undefined;
            const copySaved = profile && typeof host.ui.copy === "function" ? copyRecoveryKeyTitle : undefined;
            const download = profile && !isUploadOnly(profile.mode) ? manualDownloadTitle : undefined;
            const upload = profile && canWriteCloud(profile.mode) && typeof host.prepareNonceSource === "function"
                ? (isQuickCssOnlyMode(profile.mode) ? manualQuickCssUploadTitle : manualUploadTitle) : undefined;
            const options = [
                ...(primary ? [primary] : []), ...(associate ? [associate] : []),
                ...(copySaved ? [copySaved] : []),
                ...(profile ? [unlinkTitle, showIdentityTitle, showHistoryTitle] : []),
                ...(download ? [download] : []), ...(upload ? [upload] : []), "Fermer"
            ];
            let description = "Utilise ta clé de récupération pour synchroniser tes réglages et ton QuickCSS entre tes appareils.";
            if (profile?.paused) description = "La synchronisation Cloud est en pause sur cet appareil. La clé reste enregistrée pour ce compte Discord.";
            else if (profile) description = "Une clé Cloud est enregistrée pour ce compte Discord. Tu peux reprendre la synchronisation sur cet appareil.";
            else if (!associate && !primary) description = "Cette version de Sunbird ne permet pas encore de choisir un fichier de clé Cloud.";
            const selection = await host.ui.showSheet({
                title: "Configurer le Cloud",
                text: description,
                options
            });
            if (!canChoose()) return;
            if (profile && accountId && selection === 0) {
                await resume(accountId, { profile, isForeground });
            } else if (profile && accountId && copySaved && selection === options.indexOf(copySaved)) {
                await copyRecoveryKey(accountId, profile, canChoose);
            } else if (profile && accountId && selection === options.indexOf(unlinkTitle)) {
                await unlinkDevice(accountId, profile, canChoose);
            } else if (profile && accountId && selection === options.indexOf(showIdentityTitle)) {
                await showRememberedIdentity(accountId, profile, canChoose);
            } else if (profile && accountId && selection === options.indexOf(showHistoryTitle)) {
                await showRememberedHistory(accountId, profile, canChoose);
            } else if (profile && accountId && download && selection === options.indexOf(download)) {
                await downloadRemembered(accountId, profile, ticket, canChoose);
            } else if (profile && accountId && upload && selection === options.indexOf(upload)) {
                await uploadRemembered(accountId, profile, canChoose);
            } else if (canCreate && selection === 0) {
                await generateAndConfigure(ticket, accountId ?? undefined);
            } else if (associate && selection === options.indexOf(associate)) {
                const selectedAccount = accountId ?? resolveSunbirdCommandAccount(host.ui, { currentUserId: null });
                if (selectedAccount && typeof choose === "function") {
                    await chooseExistingKey(ticket, selectedAccount, choose.bind(host.ui));
                    return;
                }
                if (!pairingCommand) return status("Compte Discord indisponible.");
                const copyCommand = await host.ui.showSheet({
                    title: "Associer une clé existante",
                    text: "Utilise la commande locale /midnightcord-cloud-direct et sélectionne un fichier contenant uniquement ta clé de récupération.",
                    options: host.ui.copy ? ["Copier la commande", "Fermer"] : ["Fermer"]
                });
                if (copyCommand === 0 && canChoose()) host.ui.copy?.("/midnightcord-cloud-direct");
            }
        } catch { if (setup === ticket) status("Impossible d’ouvrir la configuration Cloud."); }
        finally { if (setup === ticket) setup = undefined; }
    }

    async function openNativeSettings(): Promise<void> {
        if (typeof host.ui.currentPlace !== "function") return;
        const accountId = resolveSunbirdCommandAccount(host.ui, { currentUserId: null });
        if (!accountId || !canPair(accountId)) return status("Compte Discord indisponible.");
        if (!isActive()) return openSetup(accountId);
        const current = session;
        if (!current && pairing?.accountId === accountId) return status("Vérification de l’association Cloud en cours.");
        if (!current || current.accountId !== accountId || current.actionOpen) return;

        const active = () => isCurrent(current) && isSessionForeground(current);
        const profile = current.rememberedProfile;
        const actions = [
            ...(!current.manual ? [{ label: "Synchroniser maintenant", onPress: () => synchronizeNow(current) }] : []),
            ...(themeFollowAvailable(current) && !current.themeFollowStopping ? [current.themeFollow || savedTheme(current)
                ? { label: stopThemesTitle, onPress() {
                    if (themeFollowScope(current)) {
                        return stopThemeFollow(current, "Réception automatique des thèmes arrêtée.", savedTheme(current));
                    }
                } }
                : { label: followThemesTitle, onPress: () => enableThemeFollow(current) }] : []),
            controls.historyButton, ...controls.manageButtons, ...controls.manualButtons,
            ...(profile ? [{ label: pauseTitle, onPress: () => pauseSync(current) }] : []),
            ...(profile && typeof host.ui.copy === "function" && ownsRememberedProfile(current) ? [{
                label: copyRecoveryKeyTitle,
                async onPress() {
                    current.actionOpen = true;
                    try { await copyRecoveryKey(accountId, profile, active); }
                    finally { current.actionOpen = false; }
                }
            }] : []),
            profile ? {
                label: unlinkTitle,
                async onPress() {
                    current.actionOpen = true;
                    try { await unlinkDevice(accountId, profile, active); }
                    finally { current.actionOpen = false; }
                }
            } : controls.stopButton
        ];
        current.actionOpen = true;
        let action: typeof actions[number] | undefined;
        try {
            const fingerprint = current.crypto.getFingerprint();
            const choice = await host.ui.showSheet({
                title: "Cloud Midnightcord",
                text: describeSync(current) + (fingerprint ? `\n\n${identityTitle} · ${fingerprint}` : ""),
                options: [...actions.map(item => item.label), "Fermer"]
            });
            if (active()) action = actions[choice];
        } catch { if (active()) status("Impossible d’ouvrir les réglages Cloud."); }
        finally { current.actionOpen = false; }
        if (active() && action) await action.onPress();
    }

    host.commands?.register?.({
        name: "midnightcord-cloud-direct",
        description: "Synchroniser les réglages chiffrés directement avec Midnightcord Cloud",
        options: [{ name: "fichier", type: "attachment", required: true, description: "Fichier local contenant uniquement la clé Cloud Midnightcord" }],
        async execute(_args, context) {
            const file = context.options?.fichier;
            const data = file && typeof file === "object" && "data" in file ? file.data : undefined;
            let current: Pairing | undefined;
            try {
                const accountId = resolveSunbirdCommandAccount(host.ui, context);
                current = beginPairing(accountId, () => resolveSunbirdCommandAccount(host.ui, { currentUserId: accountId }) === accountId);
                if (!current) return;
                await configureWithKeyFile(current, data);
            } catch {
                if (current && canContinue(current)) status("Impossible de démarrer la synchronisation Cloud directe.");
            } finally {
                if (!current && data instanceof Uint8Array) data.fill(0);
                if (current) releasePairing(current);
            }
        }
    });

    const controls = {
        isActive,
        isSetupOpen: () => setup !== undefined,
        stop,
        resume,
        resumeOnStartup,
        openSetup: (accountId?: string) => openSetup(accountId),
        openNativeSettings,
        gifTeamsCloudAccess,
        historyButton: { label: historyTitle, onPress: () => openHistory() },
        get manageButtons() {
            const current = session;
            return current?.settings && isCurrent(current) ? [{ label: manageTitle, onPress: manageCloud }] : [];
        },
        get manualButtons() {
            const current = session;
            if (!current || !isCurrent(current)) return [];
            return [
                ...(canDownloadManually(current) ? [{ label: manualDownloadTitle, onPress: () => runManualTransfer("download", current) }] : []),
                ...(canDownloadWasm(current) ? [{ label: "Télécharger un réglage Rust", onPress: () => runManualTransfer("downloadWasm", current) }] : []),
                ...(canUploadManually(current) && host.prepareNonceSource
                    ? [{ label: current.settings ? manualUploadTitle : manualQuickCssUploadTitle,
                        onPress: () => runManualTransfer("upload", current) }] : []),
                ...(canUploadTheme(current) ? [
                    { label: cloudThemeUploadTitle, onPress: () => runManualTransfer("uploadTheme", current) },
                    { label: cloudThemeMirrorTitle, onPress: () => runManualTransfer("mirrorTheme", current) }
                ] : [])
            ];
        },
        readThemeSelection() {
            const current = session;
            if (current?.settings && !current.uploadOnly && isCurrent(current)) {
                return current.settingsSnapshot?.enabledThemes?.slice();
            }
        },
        stopButton: {
            label: "Arrêter la synchro Cloud directe",
            onPress() {
                const hadWork = isActive() || Boolean(startup);
                const accountId = session?.accountId ?? pairing?.accountId ?? knownAccount;
                const activeAccount = accountId && canUseAccount(accountId) ? accountId : undefined;
                const settingsSession = session && Boolean(session.settings);
                stop();
                if (remembered && activeAccount) {
                    try {
                        if (settingsSession ?? !isQuickCssOnlyMode(remembered.read(activeAccount)?.mode)) revokePublication(activeAccount);
                        if (!remembered.forget(activeAccount) && !hadWork) return status("Aucune synchronisation Cloud directe en cours.");
                    }
                    catch {
                        status("Synchronisation arrêtée. La clé enregistrée n’a pas pu être retirée.");
                        return;
                    }
                } else if (remembered && !activeAccount && hadWork) {
                    status("Synchronisation arrêtée. Le compte actif est indisponible pour retirer une clé enregistrée.");
                    return;
                } else if (!hadWork) {
                    return status("Aucune synchronisation Cloud directe en cours.");
                } else if (activeAccount && settingsSession !== false) {
                    revokePublication(activeAccount);
                }
                status("Synchronisation Cloud directe arrêtée.");
            }
        }
    };
    return controls;
}
