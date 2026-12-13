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
const codePattern = /^mcl[12]\.[A-Za-z0-9_-]{43}$/;
const revisionPattern = /^"[1-9]\d{0,15}-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]"$/;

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
    };
}

export function registerSunbirdCloudLoopback<Baseline>(
    host: Host,
    canPair: (userId: string | null) => boolean,
    capture: () => Baseline,
    reconcile: (preferences: Preferences, baseline: Baseline, canWrite: boolean) => PendingWrite | undefined,
    canBegin: () => boolean = () => true
) {
    interface Session {
        code: string;
        deadline: number;
        baseline: Baseline;
        canWrite: boolean;
        unacknowledged?: { revision: string; pending: PendingWrite; };
    }

    let session: Session | undefined;
    let pairing: object | undefined;

    function isActive() { return Boolean(session || pairing); }

    function stop() {
        pairing = undefined;
        if (!session) return;
        session.code = "";
        session.unacknowledged = undefined;
        session = undefined;
    }

    function status(message: string) {
        try { host.ui.toast(message); } catch { }
    }

    function currentSession(current: Session) {
        return session === current && current.deadline > Date.now();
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

    host.commands?.register?.({
        name: "midnightcord-cloud-demarrer",
        description: "Associer le compagnon Cloud local à cette session Sunbird",
        options: [{ name: "code", type: "text", required: true, minLength: 48, maxLength: 48, description: "Code de session du compagnon local" }],
        async execute(_args, context) {
            if (!canPair(resolveSunbirdCommandAccount(host.ui, context))) return status("Compte Discord indisponible.");
            if (isActive() || !canBegin()) return status("Une opération Cloud est déjà en cours.");
            const code = context.options?.code;
            if (typeof code !== "string" || !codePattern.test(code)) return status("Le code du compagnon local est invalide.");
            const canWrite = code.startsWith("mcl2.");

            const ticket = {};
            pairing = ticket;
            try {
                const choice = await host.ui.showSheet({
                    title,
                    text: canWrite
                        ? "La première lecture applique les réglages Cloud compatibles. Les changements effectués ensuite peuvent être envoyés au Cloud pendant cette session."
                        : "Recevoir pendant cette session les réglages Cloud compatibles. Tes changements locaux sont conservés et la sauvegarde en ligne reste intacte.",
                    options: ["Démarrer", "Annuler"]
                });
                if (pairing !== ticket || !canBegin() || choice !== 0) return;
                session = { code, deadline: Date.now() + lifetime, baseline: capture(), canWrite };
                const current = session;
                void poll(current);
            } catch {
                if (pairing === ticket) status("Impossible de démarrer la synchronisation Cloud.");
            } finally {
                if (pairing === ticket) pairing = undefined;
            }
        }
    });

    return {
        isActive,
        stop,
        stopButton: {
            label: "Arrêter la synchro Cloud",
            onPress() {
                if (!session && !pairing) return status("Aucune synchronisation Cloud en cours.");
                stop();
                status("Synchronisation Cloud arrêtée.");
            }
        }
    };
}
