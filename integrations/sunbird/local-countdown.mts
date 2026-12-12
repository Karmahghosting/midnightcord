/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";

interface CommandContext {
    currentUserId?: string | null;
    channelId: string | null;
    options?: Record<string, unknown>;
    reply(text: string): string;
}

export interface CountdownCommand {
    name: string;
    description: string;
    options: {
        name: string;
        description: string;
        type: "integer";
        required: true;
        minValue: number;
        maxValue: number;
    }[];
    execute(args: string, context: CommandContext): Promise<void>;
}

interface Host {
    commands?: {
        register(command: CountdownCommand): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    ui?: { currentPlace?(): { currentUserId?: string | null; channelId?: string | null; }; };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

export const maximumCountdownSeconds = 10;

export function registerLocalCountdown(host: Host, isEnabled: () => boolean, native = false) {
    const sleep = host.sleep?.bind(host);
    const ui = typeof host.ui?.currentPlace === "function" ? host.ui : undefined;
    const register = typeof host.commands?.register === "function" ? host.commands.register.bind(host.commands) : undefined;
    if (!sleep || (!register && !native)
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const wait = sleep;

    let activeJob: { inScope(): boolean; } | undefined;
    let unloaded = false;
    function cancel() {
        activeJob = undefined;
    }

    host.onAccountSwitch(cancel);
    host.onUnload(() => {
        unloaded = true;
        cancel();
    });
    async function start(seconds: unknown, inScope: () => boolean, report: (text: string, finished: boolean) => void) {
        if (unloaded || !inScope()) return;
        if (!isEnabled()) {
            report("Active MoreCommands dans les réglages Midnightcord pour utiliser le compte à rebours.", true);
            return;
        }
        if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > maximumCountdownSeconds) {
            report("Choisis une durée entière comprise entre 1 et 10 secondes.", true);
            return;
        }
        if (activeJob?.inScope()) {
            report("Un compte à rebours est déjà en cours.", true);
            return;
        }

        const job = { inScope };
        activeJob = job;
        try {
            report(`Compte à rebours · ${seconds}…`, false);
            for (let remaining = seconds - 1; remaining >= 0; remaining--) {
                if (!inScope()) return;
                await wait(1_000);
                if (activeJob !== job || !isEnabled() || !inScope()) return;
                report(remaining === 0 ? "🎉 Go !" : `${remaining}…`, remaining === 0);
            }
        } finally {
            if (activeJob === job) cancel();
        }
    }

    register?.({
        name: "midnightcord-compte-a-rebours",
        description: "Lancer un compte à rebours visible uniquement par toi",
        options: [{
            name: "duree", description: "Durée du compte à rebours en secondes", type: "integer", required: true,
            minValue: 1, maxValue: maximumCountdownSeconds
        }],
        async execute(_args, context) {
            if (!context.channelId) return;
            const account = ui && resolveSunbirdCommandAccount(ui, context);
            if (ui && !account) return;
            const current = () => !ui || resolveSunbirdCommandAccount(ui, context) === account;
            await start(context.options?.duree, current, text => { context.reply(text); });
        }
    });
    return { cancel, start };
}
