/*
 * Apply Midnightcord Cloud preferences from a temporary local companion.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isWithinPortableSettingsLimit } from "./portable-settings.mjs";
import * as preferencesModule from "./preferences.ts";

const { includesSunbirdPreferences, readSunbirdPreferencesFromObject } = (Reflect.get(preferencesModule, "default") as typeof preferencesModule | undefined) ?? preferencesModule;
const url = "http://127.0.0.1:43919/v1/settings";
const lifetime = 30 * 60_000;
const pollDelay = 60_000;
const title = "Synchronisation Cloud";
const codeLength = 48;
const codePattern = /^mcl[12]\.[A-Za-z0-9_-]{43}$/;
const revisionPattern = /^"[1-9]\d{0,15}-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]"$/;

export const cloudCompanionLabel = "Compagnon Cloud local";

type Preferences = ReturnType<typeof readSunbirdPreferencesFromObject>;
interface PendingWrite {
    plugins: Preferences;
    canSend?(): boolean;
    acknowledge(): void;
}
interface LoopbackResponse {
    status: number;
    ok: boolean;
    text(): string;
}
interface CommandContext {
    currentUserId: string | null;
    channelId?: string | null;
    options?: Record<string, unknown>;
    reply(text: string): string;
}
type SetupSection = { type: "text"; text: string; }
    | { type: "input"; label: string; maxLength: number; onSubmit(text: string): void; };
type SetupPage = { revoke(): void; };
interface NativeSetup {
    accountId: string;
    page?: SetupPage;
}
interface Host {
    commands?: {
        register?(command: {
            name: string;
            description: string;
            options: { name: string; type: "text"; required: true; minLength: number; maxLength: number; description: string; }[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): void;
    };
    fetch(url: string, init: { method: "GET" | "PUT"; headers: Record<string, string>; body?: string; }): Promise<LoopbackResponse>;
    sleep(ms: number): Promise<void>;
    ui: {
        currentPlace?(): { channelId?: string | null; currentUserId?: string | null; };
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast(text: string): void;
        supportsRevocablePageInput?: boolean;
        supportsRevocablePageOnClose?: boolean;
        openRevocablePage?(options: { title: string; sections: SetupSection[]; onClose(): void; }): SetupPage;
    };
}

export function supportsSunbirdCloudCompanion(ui: Host["ui"]) {
    return ui.supportsRevocablePageInput === true && ui.supportsRevocablePageOnClose === true
        && typeof ui.openRevocablePage === "function" && typeof ui.currentPlace === "function";
}

export function registerSunbirdCloudLoopback<Baseline>(
    host: Host,
    canPair: (userId: string | null) => boolean,
    capture: (accountId: string) => Baseline,
    reconcile: (preferences: Preferences, baseline: Baseline, canWrite: boolean) => PendingWrite | undefined,
    canBegin: () => boolean = () => true
) {
    interface Session {
        accountId: string;
        code: string;
        deadline: number;
        baseline: Baseline;
        canWrite: boolean;
        stopPrompt?: boolean;
        unacknowledged?: { revision: string; pending: PendingWrite; };
    }

    let session: Session | undefined;
    let pairing: { setup?: NativeSetup; } | undefined;
    let nativeSetup: NativeSetup | undefined;

    function isActive() { return Boolean(session || pairing || nativeSetup); }

    function retireSetup(setup: NativeSetup) {
        if (nativeSetup !== setup) return;
        nativeSetup = undefined;
        if (pairing?.setup === setup) pairing = undefined;
        try { setup.page?.revoke(); } catch { }
    }

    function stop() {
        pairing = undefined;
        const setup = nativeSetup;
        if (setup) retireSetup(setup);
        if (!session) return;
        session.code = "";
        session.unacknowledged = undefined;
        session = undefined;
    }

    function status(message: string) {
        try { host.ui.toast(message); } catch { }
    }

    function isForeground(accountId: string) {
        return canPair(accountId) && resolveSunbirdCommandAccount(host.ui, { currentUserId: accountId }) === accountId;
    }

    function currentSession(current: Session) {
        return session === current && current.deadline > Date.now() && isForeground(current.accountId);
    }

    function sessionEnded(response: LoopbackResponse) {
        if (response.status !== 401 && response.status !== 410) return false;
        stop();
        status("Session Cloud terminée. Relance l’association si nécessaire.");
        return true;
    }

    function readBody(response: LoopbackResponse) {
        if (!response.ok || response.status !== 200) throw new Error();
        const body = response.text();
        if (typeof body !== "string" || !isWithinPortableSettingsLimit(body)) throw new Error();
        const data = JSON.parse(body);
        if (data?.schema !== 1) throw new Error();
        return data;
    }

    async function poll(current: Session) {
        let hadError = false;
        while (currentSession(current)) {
            try {
                const headers = { Accept: "application/json", Authorization: "Bearer " + current.code };
                const response = await host.fetch(url, { method: "GET", headers });
                if (!currentSession(current)) break;
                if (sessionEnded(response)) return;
                const data = readBody(response);
                if (!currentSession(current)) break;
                const revision = data.revision;
                if (current.canWrite && (data.write !== true || typeof revision !== "string" || !revisionPattern.test(revision))) throw new Error();
                const preferences = readSunbirdPreferencesFromObject(data, { preserveMissing: true });
                const unacknowledged = current.unacknowledged;
                if (unacknowledged) {
                    // A timed-out PUT can still commit. Recognize it before reconciling newer local edits.
                    if (revision !== unacknowledged.revision && includesSunbirdPreferences(preferences, unacknowledged.pending.plugins)) {
                        unacknowledged.pending.acknowledge();
                    }
                    current.unacknowledged = undefined;
                }
                const pending = reconcile(preferences, current.baseline, current.canWrite);
                if (current.canWrite && pending && currentSession(current) && pending.canSend?.() !== false) {
                    const body = JSON.stringify({ schema: 1, plugins: pending.plugins });
                    if (!isWithinPortableSettingsLimit(body)) throw new Error();
                    current.unacknowledged = { revision, pending };
                    const saved = await host.fetch(url, {
                        method: "PUT",
                        headers: { ...headers, "Content-Type": "application/json", "If-Match": revision },
                        body
                    });
                    if (!currentSession(current)) break;
                    if (sessionEnded(saved)) return;
                    // A version conflict confirms this write did not happen.
                    if (saved.status !== 412) {
                        const committed = readBody(saved);
                        if (!currentSession(current)) break;
                        if (typeof committed.revision !== "string" || !revisionPattern.test(committed.revision)) throw new Error();
                        pending.acknowledge();
                    }
                    current.unacknowledged = undefined;
                }
                hadError = false;
            } catch {
                if (!currentSession(current)) break;
                if (!hadError) status("Synchronisation Cloud en attente du compagnon local.");
                hadError = true;
            }

            try {
                await host.sleep(Math.min(hadError ? pollDelay * 2 : pollDelay, Math.max(0, current.deadline - Date.now())));
            } catch {
                break;
            }
        }
        if (session === current) {
            stop();
            status("Synchronisation Cloud arrêtée.");
        }
    }

    async function confirmPairing(value: unknown, accountId: string | null, setup?: NativeSetup) {
        if (!accountId || !isForeground(accountId)) return status("Compte Discord indisponible.");
        if (setup && nativeSetup !== setup) return;
        if (session || pairing || nativeSetup !== setup || !canBegin()) return status("Une opération Cloud est déjà en cours.");
        if (typeof value !== "string" || !codePattern.test(value)) return status("Le code du compagnon local est invalide.");
        const canWrite = value.startsWith("mcl2.");
        const ticket = { setup };
        pairing = ticket;
        const stillPairing = () => pairing === ticket && nativeSetup === setup && canBegin() && isForeground(accountId);
        try {
            const choice = await host.ui.showSheet({
                title,
                text: canWrite
                    ? "La première lecture applique les réglages Cloud compatibles. Les changements effectués ensuite peuvent être envoyés au Cloud pendant cette session."
                    : "Recevoir pendant cette session les réglages Cloud compatibles. Tes changements locaux sont conservés et la sauvegarde en ligne reste intacte.",
                options: ["Démarrer", "Annuler"]
            });
            if (choice !== 0 || !stillPairing()) return;
            const baseline = capture(accountId);
            if (!stillPairing()) return;
            const current = session = { accountId, code: value, deadline: Date.now() + lifetime, baseline, canWrite };
            if (setup) retireSetup(setup);
            void poll(current);
        } catch {
            if (stillPairing()) status("Impossible de démarrer la synchronisation Cloud.");
        } finally {
            if (pairing === ticket) pairing = undefined;
        }
    }

    const open = supportsSunbirdCloudCompanion(host.ui) ? host.ui.openRevocablePage?.bind(host.ui) : undefined;
    const openNativeSetup = open && (async function () {
        const accountId = resolveSunbirdCommandAccount(host.ui, {});
        if (!accountId || !isForeground(accountId)) return status("Compte Discord indisponible.");
        const current = session;
        if (current && currentSession(current) && current.accountId === accountId) {
            if (current.stopPrompt) return;
            current.stopPrompt = true;
            try {
                const choice = await host.ui.showSheet({
                    title: cloudCompanionLabel,
                    text: current.canWrite ? "La session locale envoie et reçoit les réglages compatibles."
                        : "La session locale reçoit les réglages compatibles.",
                    options: ["Arrêter la synchro Cloud", "Fermer"]
                });
                if (choice === 0 && currentSession(current)) {
                    stop();
                    status("Synchronisation Cloud arrêtée.");
                }
            } catch {
                if (currentSession(current)) status("Impossible d’afficher la session du compagnon local.");
            } finally { current.stopPrompt = false; }
            return;
        }
        if (isActive() || !canBegin()) return status("Une opération Cloud est déjà en cours.");
        const setup: NativeSetup = { accountId };
        nativeSetup = setup;
        try {
            const page = open({
                title: cloudCompanionLabel,
                sections: [{
                    type: "text",
                    text: "Lance le compagnon sur cet appareil, puis saisis le code temporaire qu’il affiche."
                }, {
                    type: "input", label: "Code de session du compagnon local", maxLength: codeLength,
                    onSubmit(text) {
                        if (nativeSetup === setup && isForeground(setup.accountId) && typeof text === "string") {
                            void confirmPairing(text.trim(), setup.accountId, setup);
                        }
                    }
                }],
                onClose() { retireSetup(setup); }
            });
            if (nativeSetup === setup && isForeground(setup.accountId)) setup.page = page;
            else {
                retireSetup(setup);
                page.revoke();
            }
        } catch {
            if (nativeSetup !== setup) return;
            retireSetup(setup);
            status("Impossible d’ouvrir l’association du compagnon local.");
        }
    });

    host.commands?.register?.({
        name: "midnightcord-cloud-demarrer",
        description: "Associer le compagnon Cloud local à cette session Sunbird",
        options: [{ name: "code", type: "text", required: true, minLength: codeLength, maxLength: codeLength, description: "Code de session du compagnon local" }],
        execute(_args, context) {
            return confirmPairing(context.options?.code, resolveSunbirdCommandAccount(host.ui, context));
        }
    });

    return {
        isActive,
        stop,
        openNativeSetup,
        stopButton: {
            label: "Arrêter la synchro Cloud",
            onPress() {
                if (!isActive()) return status("Aucune synchronisation Cloud en cours.");
                stop();
                status("Synchronisation Cloud arrêtée.");
            }
        }
    };
}
