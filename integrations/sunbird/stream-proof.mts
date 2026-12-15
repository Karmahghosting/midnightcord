/*
 * Native protection for the current Discord window on Windows.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sunbirdAccountLocation } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Library = { url: string; sha256: string; };
type Button = { type: "button"; title: string; onPress(): void; };
type Ticket = { library: number; token: string; };
type Approval = { account: string; ticket?: Ticket; };

interface Host {
    platform?: string;
    discord?: { foregroundUser?(): string | null; };
    native?: {
        load?(url: string, hash: string): Promise<number>;
        call?(id: number, entry: string, argument?: string): string | undefined;
    };
    settings: { define(schema: { streamProofProtect: Button; streamProofRestore: Button; }): unknown; };
    ui?: {
        currentPlace?(): { currentUserId?: string | null; };
        choose?(options: { title: string; message: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Protection de la fenêtre Discord";
const statuses = new Map([
    ["active", "Cette fenêtre est exclue des captures compatibles avec la protection Windows."],
    ["restored", "Le réglage de capture précédent a été rétabli pour cette fenêtre."],
    ["cancelled", "Protection de la fenêtre annulée."],
    ["inactive", "La protection Midnightcord est désactivée."],
    ["already_protected", "Cette fenêtre est déjà exclue des captures Windows."],
    ["unsupported", "Windows n’a pas confirmé la prise en charge de l’exclusion des captures (Windows 10, version 2004 ou ultérieure)."],
    ["unavailable", "Impossible de vérifier le réglage de capture de la fenêtre Discord au premier plan."],
    ["changed", "La fenêtre ou son réglage de capture a changé."],
    ["restore_failed", "Windows n’a pas confirmé le rétablissement du réglage de capture."],
    ["busy", "Une protection de fenêtre est déjà en cours."]
]);

export function registerStreamProof(host: Host, library: Library | null | undefined) {
    const { native, ui } = host;
    if (!ui) return;
    const accountLocation = sunbirdAccountLocation({ ui, discord: host.discord });
    if (host.platform !== "windows" || !library
        || !/^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-native-stream-proof-x64\.dll(?![\s\S])/i.test(library.url)
        || !/^[a-f0-9]{64}(?![\s\S])/.test(library.sha256)
        || typeof native?.load !== "function" || typeof native.call !== "function"
        || typeof accountLocation.currentPlace !== "function" || typeof ui.choose !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const choose = ui.choose.bind(ui);
    const load = native.load.bind(native);
    const call = native.call.bind(native);
    const { url, sha256 } = library;
    let active = true;
    let observed: string | null | undefined;
    let approval: Approval | undefined;
    let retry: Ticket | undefined;
    let libraryId: Promise<number> | undefined;

    function account() {
        try {
            const id = accountLocation.currentPlace?.().currentUserId;
            if (isSnowflake(id) && (observed === undefined || observed === id)) return id;
        } catch { }
    }

    function current(state: Approval) {
        return active && approval === state && account() === state.account;
    }

    function report(status: string | undefined) {
        try { ui?.toast?.(statuses.get(status ?? "") ?? "Impossible de vérifier la protection de la fenêtre Discord."); } catch { }
    }

    function restore(ticket: Ticket, show: boolean) {
        try {
            const status = call(ticket.library, "midnightcord_stream_proof_restore", ticket.token);
            if (status === "restore_failed") {
                if (active) retry = ticket;
                report(status);
            } else if (show) report(status);
        } catch {
            if (active) retry = ticket;
            if (show) report(undefined);
        }
    }

    function release(show = false) {
        const ticket = approval?.ticket ?? retry;
        approval = undefined;
        retry = undefined;
        if (ticket) restore(ticket, show);
        else if (show) report("inactive");
    }

    function loadLibrary() {
        return libraryId ??= load(url, sha256).then(id => {
            if (!Number.isSafeInteger(id) || id < 0) throw new Error();
            return id;
        }).catch(error => {
            libraryId = undefined;
            throw error;
        });
    }

    async function protect() {
        const owner = account();
        if (!active || !owner || approval || retry) return;
        const state: Approval = approval = { account: owner };
        let protectedWindow = false;
        try {
            const id = await loadLibrary();
            if (!current(state)) return;
            const status = call(id, "midnightcord_stream_proof_prepare");
            const token = /^ready:([a-f0-9]{16})(?![\s\S])/.exec(status ?? "")?.[1];
            if (!token) {
                if (current(state)) report(status);
                return;
            }
            const ticket = { library: id, token };
            if (!current(state)) {
                restore(ticket, false);
                return;
            }
            state.ticket = ticket;
            const choice = await choose({
                title,
                message: "Exclure cette fenêtre Discord des outils de capture compatibles avec la protection Windows ? Le réglage précédent sera rétabli quand tu retires la protection, changes de compte ou désactives le module.",
                options: ["Protéger la fenêtre Discord", "Annuler"]
            });
            if (choice !== 0 || !current(state)) return;
            const result = call(id, "midnightcord_stream_proof_apply", token);
            if (!current(state)) return;
            protectedWindow = result === "active";
            report(result);
        } catch {
            if (current(state)) report(undefined);
        } finally {
            if (!protectedWindow && approval === state) release();
        }
    }

    const buttons = {
        streamProofProtect: { type: "button", title: "Protéger la fenêtre Discord", onPress: () => { void protect(); } },
        streamProofRestore: { type: "button", title: "Rétablir la capture de cette fenêtre", onPress: () => release(true) }
    } as const;
    host.settings.define(buttons);
    host.onAccountSwitch(id => {
        observed = isSnowflake(id) ? id : null;
        release();
    });
    host.onUnload(() => {
        active = false;
        release();
    });
    return {
        title: "StreamProof",
        description: "Protège la fenêtre Discord des captures Windows compatibles jusqu’au rétablissement du réglage.",
        buttons: Object.values(buttons).map(({ title: label, onPress }) => ({ label, onPress }))
    };
}
