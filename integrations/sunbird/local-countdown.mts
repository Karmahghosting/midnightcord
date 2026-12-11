/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface CommandContext {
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
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maximumSeconds = 10;

export function registerLocalCountdown(host: Host, isEnabled: () => boolean) {
    const sleep = host.sleep?.bind(host);
    if (!sleep || typeof host.commands?.register !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;

    let activeJob: object | undefined;
    let unloaded = false;
    function cancel() {
        activeJob = undefined;
    }

    host.onAccountSwitch(cancel);
    host.onUnload(() => {
        unloaded = true;
        cancel();
    });
    host.commands.register({
        name: "midnightcord-compte-a-rebours",
        description: "Lancer un compte à rebours visible uniquement par toi",
        options: [{
            name: "duree", description: "Durée du compte à rebours en secondes", type: "integer", required: true,
            minValue: 1, maxValue: maximumSeconds
        }],
        async execute(_args, context) {
            if (unloaded || !context.channelId) return;
            if (!isEnabled()) {
                context.reply("Active MoreCommands dans les réglages Midnightcord pour utiliser le compte à rebours.");
                return;
            }
            const seconds = context.options?.duree;
            if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > maximumSeconds) {
                context.reply("Choisis une durée entière comprise entre 1 et 10 secondes.");
                return;
            }
            if (activeJob) {
                context.reply("Un compte à rebours est déjà en cours.");
                return;
            }

            const job = {};
            activeJob = job;
            try {
                context.reply(`Compte à rebours · ${seconds}…`);
                for (let remaining = seconds - 1; remaining >= 0; remaining--) {
                    await sleep(1_000);
                    if (activeJob !== job || !isEnabled()) return;
                    context.reply(remaining === 0 ? "🎉 Go !" : `${remaining}…`);
                }
            } finally {
                if (activeJob === job) cancel();
            }
        }
    });
    return { cancel };
}
