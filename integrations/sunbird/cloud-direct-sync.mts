/*
 * Synchronize encrypted Midnightcord Cloud items directly in Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { CloudManifestEntry } from "../../src/api/SettingsSync/types.js";
import { createSunbirdCloudCrypto, decodeSunbirdCloudText } from "./cloud-crypto.mjs";
import type { SunbirdCloudNonceSource } from "./cloud-crypto.mjs";
import { prepareSunbirdQuickCss, type SunbirdQuickCssHost } from "./cloud-direct-css.mjs";
import { createSunbirdCloudJsonClient, SunbirdCloudJsonError } from "./cloud-json-client.mjs";
import { readSunbirdCloudSettingsSnapshot, writeSunbirdCloudJsonSettings } from "./cloud-json-restore.mjs";
import { type createSunbirdRememberedCloud, isCloudAccountId, type SunbirdCloudMode } from "./cloud-remembered.mjs";
import type { SunbirdGifTeamsCloudAccess } from "./gif-teams-cloud.mjs";
import * as preferencesModule from "./preferences.ts";
import type { SunbirdPreferences } from "./preferences.ts";

const { includesSunbirdPreferences } = (Reflect.get(preferencesModule, "default") as typeof preferencesModule | undefined) ?? preferencesModule;

const title = "Synchronisation Cloud directe";
const lifetimeMs = 30 * 60_000;
const pollMs = 60_000;
const maxKeyFileBytes = 64;
const startupRetryMs = [1_000, 3_000, 10_000, 20_000, 30_000];

type CloudSession = ReturnType<typeof createSunbirdCloudCrypto>;
type Cloud = ReturnType<typeof createSunbirdCloudJsonClient>;
interface PendingWrite {
    plugins: SunbirdPreferences;
    acknowledge(): void;
}

interface CommandContext {
    currentUserId: string | null;
    options?: Record<string, unknown>;
}

interface Host {
    fetch: Parameters<typeof createSunbirdCloudJsonClient>[0];
    sleep(ms: number): Promise<void>;
    commands: {
        register(command: {
            name: string;
            description: string;
            options: { name: string; type: "attachment"; required: true; description: string; }[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): void;
    };
    themes?: Partial<SunbirdQuickCssHost>;
    prepareNonceSource?(): Promise<SunbirdCloudNonceSource>;
    remembered?: ReturnType<typeof createSunbirdRememberedCloud>;
    ui: {
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast(text: string): void;
    };
}

function readKeyFile(file: unknown) {
    const data = file && typeof file === "object" && "data" in file ? file.data : undefined;
    if (!(data instanceof Uint8Array) || data.byteLength < 48 || data.byteLength > maxKeyFileBytes) {
        throw new Error("Clé Cloud invalide.");
    }
    return decodeSunbirdCloudText(data).trim();
}

function isUnauthorized(error: unknown) {
    return error instanceof SunbirdCloudJsonError && error.code === "unauthorized";
}

export function registerSunbirdCloudDirect<Baseline>(
    host: Host,
    canPair: (userId: string | null) => boolean,
    canBegin: () => boolean,
    capture: () => Baseline,
    reconcileSettings: (preferences: SunbirdPreferences, baseline: Baseline, canWrite: boolean) => PendingWrite | undefined
) {
    interface Session {
        accountId: string;
        persistent: boolean;
        crypto: CloudSession;
        cloud: Cloud;
        deadline: number;
        settings: Baseline;
        settingsSnapshot?: { revision: string; } & Awaited<ReturnType<typeof readSunbirdCloudSettingsSnapshot>>;
        nonceSource?: SunbirdCloudNonceSource;
        unacknowledged?: { revision: string; pending: PendingWrite; };
        css?: ReturnType<typeof prepareSunbirdQuickCss>;
    }
    interface Pairing { accountId: string; crypto?: CloudSession; }
    let pairing: Pairing | undefined;
    let session: Session | undefined;
    let knownAccount: string | undefined;
    let startup: object | undefined;
    const remembered = host.remembered;
    const teamsListeners = new Set<(accountId: string) => void>();
    const publicationRevocationListeners = new Set<(accountId: string) => void>();

    function status(message: string) {
        try { host.ui.toast(message); } catch { }
    }

    function isActive() { return Boolean(session || pairing); }

    function stop() {
        startup = undefined;
        pairing?.crypto?.close();
        pairing = undefined;
        session?.crypto.close();
        session = undefined;
    }

    function isCurrent(current: Session) {
        return session === current && Date.now() < current.deadline;
    }

    function revokePublication(accountId: string) {
        for (const listener of publicationRevocationListeners) {
            try { listener(accountId); } catch { }
        }
    }

    const gifTeamsCloudAccess: SunbirdGifTeamsCloudAccess = {
        get(accountId) {
            const current = session;
            if (!current || current.accountId !== accountId || !canPair(accountId) || !isCurrent(current)) return;
            const active = () => isCurrent(current) && canPair(accountId);
            return {
                accountId,
                persistent: current.persistent,
                authorization: () => active() ? current.crypto.getGifTeamsAuthorization(accountId) : null,
                signConsent: scope => active() && current.persistent ? current.crypto.signGifTeamsConsent(accountId, scope) : null,
                signPublication: record => active() && current.persistent ? current.crypto.signGifTeamsPublication(accountId, record) : null
            };
        },
        onSession(listener) {
            teamsListeners.add(listener);
            if (session && isCurrent(session)) listener(session.accountId);
            return () => { teamsListeners.delete(listener); };
        },
        onPublicationRevoked(listener) {
            publicationRevocationListeners.add(listener);
            return () => { publicationRevocationListeners.delete(listener); };
        }
    };

    function canContinue(current: Pairing) {
        return pairing === current && canPair(current.accountId) && canBegin();
    }

    function releasePairing(current: Pairing) {
        if (pairing === current) {
            pairing = undefined;
            current.crypto?.close();
        }
    }

    async function prepareMode(mode: SunbirdCloudMode, css: ReturnType<typeof prepareSunbirdQuickCss>) {
        if ((mode === "css" || mode === "writeCss") && !css) {
            throw new Error("Ce mode Cloud nécessite l’API QuickCSS de Sunbird.");
        }
        const writes = mode === "write" || mode === "writeCss";
        const nonceSource = writes ? await host.prepareNonceSource?.() : undefined;
        if (writes && !nonceSource) throw new Error("La source d’aléa Cloud est indisponible.");
        return { nonceSource, css: mode === "css" || mode === "writeCss" ? css : undefined };
    }

    function startSession(current: Pairing, settings: Baseline, options: Awaited<ReturnType<typeof prepareMode>>, persistent: boolean) {
        if (!canContinue(current) || !current.crypto) return;
        const { crypto, accountId } = current;
        const cloud = createSunbirdCloudJsonClient(host.fetch, crypto.getAuthorization);
        session = {
            accountId, persistent, crypto, cloud, settings, ...options,
            deadline: persistent ? Number.POSITIVE_INFINITY : Date.now() + lifetimeMs
        };
        pairing = undefined;
        void poll(session);
        for (const listener of teamsListeners) {
            try { listener(accountId); } catch { }
        }
    }

    async function resume(accountId: string) {
        if (!remembered || !isCloudAccountId(accountId) || !canPair(accountId)) return;
        knownAccount = accountId;
        if (isActive() || !canBegin()) return;

        const current: Pairing = { accountId };
        pairing = current;
        try {
            const profile = remembered.read(accountId);
            if (!profile) return;
            const css = prepareSunbirdQuickCss(host.themes, status);
            const settings = capture();
            const options = await prepareMode(profile.mode, css);
            if (!canContinue(current)) return;
            if (await remembered.currentAccount() !== accountId || !canContinue(current)) return;
            const cloudKey = await remembered.unlock(accountId, profile, () => canContinue(current));
            if (!canContinue(current)) return;
            if (await remembered.currentAccount() !== accountId || !canContinue(current)) return;
            const latest = remembered.read(accountId);
            if (latest?.mode !== profile.mode || latest.protectedKey !== profile.protectedKey) return;
            current.crypto = createSunbirdCloudCrypto(cloudKey);
            startSession(current, settings, options, true);
        } catch {
            if (canContinue(current)) status("La synchronisation Cloud enregistrée n’a pas pu reprendre sur ce compte.");
        } finally {
            releasePairing(current);
        }
    }

    async function resumeOnStartup() {
        if (!remembered || isActive()) return;
        const ticket = {};
        startup = ticket;
        try {
            if (!remembered.anyConfigured()) return;
            for (const delay of [0, ...startupRetryMs]) {
                if (delay) await host.sleep(delay);
                if (startup !== ticket || isActive()) return;
                let accountId: string | undefined;
                try { accountId = await remembered.currentAccount(); } catch { }
                if (startup !== ticket || isActive()) return;
                if (accountId) {
                    await resume(accountId);
                    return;
                }
            }
        } catch { }
        finally {
            if (startup === ticket) startup = undefined;
        }
    }

    async function applySettings(current: Session, entry: CloudManifestEntry) {
        const nonceSource = current.nonceSource;
        let snapshot = current.settingsSnapshot;
        if (snapshot?.revision !== entry.etag) {
            current.settingsSnapshot = undefined;
            const incoming = await readSunbirdCloudSettingsSnapshot(current.cloud, current.crypto, entry);
            snapshot = { revision: entry.etag, ...incoming };
        } else if (!nonceSource) {
            return;
        }
        if (!isCurrent(current)) return;
        const unacknowledged = current.unacknowledged;
        if (unacknowledged) {
            if (entry.etag !== unacknowledged.revision && includesSunbirdPreferences(snapshot.preferences, unacknowledged.pending.plugins)) {
                unacknowledged.pending.acknowledge();
            }
            current.unacknowledged = undefined;
        }
        const pending = reconcileSettings(snapshot.preferences, current.settings, Boolean(nonceSource));
        current.settingsSnapshot = snapshot;
        if (!nonceSource || !pending || !isCurrent(current)) return;

        current.unacknowledged = { revision: entry.etag, pending };
        try {
            await writeSunbirdCloudJsonSettings(current.cloud, current.crypto, entry, pending.plugins, nonceSource, () => isCurrent(current));
            if (isCurrent(current)) pending.acknowledge();
        } catch (error) {
            if (!(error instanceof SunbirdCloudJsonError) || error.code !== "version_conflict") throw error;
        }
        current.unacknowledged = undefined;
    }

    async function receive(current: Session) {
        const { entries } = await current.cloud.getManifest();
        if (!isCurrent(current)) return true;

        let success = true;
        const settingsEntry = entries.find(entry => entry.key === "settings");
        if (settingsEntry) {
            try { await applySettings(current, settingsEntry); }
            catch (error) {
                if (isUnauthorized(error)) throw error;
                success = false;
            }
        } else current.settingsSnapshot = undefined;

        if (isCurrent(current) && current.css) {
            const cssEntry = entries.find(entry => entry.key === "quickCss") ?? null;
            try { await current.css(current.cloud, current.crypto, cssEntry, current.nonceSource, () => isCurrent(current)); }
            catch (error) {
                if (isUnauthorized(error)) throw error;
                success = false;
            }
        }
        return success;
    }

    async function poll(current: Session) {
        let hadError = false;
        while (isCurrent(current)) {
            let success = false;
            try { success = await receive(current); }
            catch (error) {
                if (!isCurrent(current)) break;
                if (isUnauthorized(error)) {
                    stop();
                    status("La clé a été refusée. La synchronisation Cloud directe est arrêtée.");
                    return;
                }
            }
            if (!isCurrent(current)) break;
            if (!success && !hadError) status("Certains échanges Cloud ont échoué. Nouvel essai automatique.");
            hadError = !success;
            try { await host.sleep(Math.min(hadError ? pollMs * 2 : pollMs, Math.max(0, current.deadline - Date.now()))); }
            catch { break; }
        }
        if (session === current) {
            stop();
            status("Synchronisation Cloud directe arrêtée.");
        }
    }

    host.commands.register({
        name: "midnightcord-cloud-direct",
        description: "Synchroniser les réglages chiffrés directement avec Midnightcord Cloud",
        options: [{ name: "fichier", type: "attachment", required: true, description: "Fichier local contenant uniquement la clé Cloud Midnightcord" }],
        async execute(_args, context) {
            const accountId = context.currentUserId;
            if (!isCloudAccountId(accountId) || !canPair(accountId)) return status("Compte Discord indisponible.");
            if (isActive() || !canBegin()) return status("Une opération Cloud est déjà en cours.");
            knownAccount = accountId;
            startup = undefined;
            let cloudKey: string;
            const current: Pairing = { accountId };
            try {
                cloudKey = readKeyFile(context.options?.fichier);
                current.crypto = createSunbirdCloudCrypto(cloudKey);
            }
            catch { return status("Choisis un fichier local contenant uniquement une clé Cloud Midnightcord valide."); }

            pairing = current;
            try {
                const css = prepareSunbirdQuickCss(host.themes, status);
                const modes: { label: string; kind: SunbirdCloudMode; }[] = [
                    { label: "Recevoir les réglages", kind: "receive" },
                ];
                if (css) modes.push({ label: "Inclure le QuickCSS", kind: "css" });
                if (host.prepareNonceSource) {
                    modes.push({ label: "Envoyer et recevoir les réglages", kind: "write" });
                    if (css) modes.push({ label: "Envoyer et recevoir avec QuickCSS", kind: "writeCss" });
                }
                const choice = await host.ui.showSheet({
                    title,
                    text: "La première lecture applique les réglages compatibles. Les modes QuickCSS synchronisent la feuille enregistrée par Sunbird."
                        + (host.prepareNonceSource ? "\n\nEn mode bidirectionnel, les changements apportés ensuite aux éléments sélectionnés sont envoyés au Cloud." : ""),
                    options: [...modes.map(({ label }) => label), "Annuler"]
                });
                const mode = modes[choice]?.kind;
                if (!mode || !canContinue(current)) return;
                const settings = capture();
                let persistent = false;
                if (remembered) {
                    const lifetime = await host.ui.showSheet({
                        title,
                        text: "Windows peut protéger la clé pour que cette synchronisation reprenne après un redémarrage, sur ce PC et pour ce compte. Le mode temporaire oublie toute clé précédemment enregistrée pour ce compte.",
                        options: ["Pour cette session", "Reprendre sur ce PC", "Annuler"]
                    });
                    if (!canContinue(current) || (lifetime !== 0 && lifetime !== 1)) return;
                    persistent = lifetime === 1;
                }
                const options = await prepareMode(mode, css);
                if (!canContinue(current)) return;
                if (remembered && persistent) {
                    if (!await remembered.remember(accountId, mode, cloudKey, () => canContinue(current))) return;
                } else if (remembered?.forget(accountId)) {
                    revokePublication(accountId);
                }
                startSession(current, settings, options, persistent);
            } catch {
                if (canContinue(current)) status("Impossible de démarrer la synchronisation Cloud directe.");
            } finally {
                releasePairing(current);
            }
        }
    });

    return {
        isActive,
        stop,
        resume,
        resumeOnStartup,
        gifTeamsCloudAccess,
        readThemeSelection() {
            const current = session;
            if (current && isCurrent(current) && canPair(current.accountId)) return current.settingsSnapshot?.enabledThemes?.slice();
        },
        stopButton: {
            label: "Arrêter la synchro Cloud directe",
            onPress() {
                const hadWork = isActive() || Boolean(startup);
                const accountId = session?.accountId ?? pairing?.accountId ?? knownAccount;
                const activeAccount = accountId && canPair(accountId) ? accountId : undefined;
                stop();
                if (activeAccount) revokePublication(activeAccount);
                if (remembered && activeAccount) {
                    try {
                        if (!remembered.forget(activeAccount) && !hadWork) return status("Aucune synchronisation Cloud directe en cours.");
                    }
                    catch {
                        status("Synchronisation arrêtée. La clé enregistrée n’a pas pu être retirée.");
                        return;
                    }
                } else if (remembered && !accountId && hadWork) {
                    status("Synchronisation arrêtée. Le compte actif est indisponible pour retirer une clé enregistrée.");
                    return;
                } else if (!hadWork) {
                    return status("Aucune synchronisation Cloud directe en cours.");
                }
                status("Synchronisation Cloud directe arrêtée.");
            }
        }
    };
}
