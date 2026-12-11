/*
 * Midnightcord port of Signature using the native pre-send callback.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface ComposerContext { currentUserId?: string | null; channelId?: string | null; }
interface ButtonRemover { (): void; update?(options: { label?: string; tint?: number | null; }): void; }
interface Host {
    settings: {
        define(schema: {
            signatureEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            signatureName: { type: "text"; title: string; default: string; };
            signatureHeader: { type: "text"; title: string; default: string; };
        }): { readonly signatureEnabled: boolean; readonly signatureName: string; readonly signatureHeader: string; };
    };
    ui: {
        addComposerButton(options: { label: string; icon: string; onPress(context: ComposerContext): void; }): ButtonRemover;
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: readonly { name: string; description: string; type: "boolean"; }[];
            execute(args: string, context: ComposerContext & { options?: Record<string, unknown>; reply(text: string): string; }): void;
        }): void;
    };
    onAccountSwitch?(handler: (id: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const signatureIcon = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 19h18M5 15l3.5-.7L20 3l2 2-11.5 11.3L7 17z"/></svg>';
const runningLabel = "Mettre la signature en pause";
const pausedLabel = "Reprendre la signature";
const standardMessageLength = 2000;

function account(context?: ComposerContext | null) {
    const { currentUserId, channelId } = context ?? {};
    if (currentUserId && channelId && /^[1-9]\d{16,19}$/.test(currentUserId) && /^[1-9]\d{16,19}$/.test(channelId)) {
        return currentUserId;
    }
}

export function registerSignature(host: Host, defaults: { enabled?: boolean; } = {}) {
    let active = true;
    let activeAccount: string | undefined;
    let pausedFor: string | undefined;
    let button: ButtonRemover | undefined;
    const settings = host.settings.define({
        signatureEnabled: { type: "switch", title: "Ajouter une signature aux messages envoyés", default: defaults.enabled === true, onChange: refresh },
        signatureName: { type: "text", title: "Texte de la signature", default: "" },
        signatureHeader: { type: "text", title: "Préfixe de la signature", default: ">" }
    });

    function pause(userId: string, paused: boolean) {
        pausedFor = paused ? userId : undefined;
        button?.update?.({ label: paused ? pausedLabel : runningLabel, tint: paused ? 0xfff0a933 : null });
    }

    function currentAccount(context?: ComposerContext | null) {
        const userId = account(context);
        if (userId && active && (activeAccount === undefined || activeAccount === userId)) return userId;
    }

    function refresh() {
        if (!active) return;
        if (settings.signatureEnabled && !button) {
            button = host.ui.addComposerButton({
                label: runningLabel,
                icon: signatureIcon,
                onPress(context) {
                    const userId = currentAccount(context);
                    if (settings.signatureEnabled && userId) pause(userId, pausedFor !== userId);
                }
            });
        }
        if (!settings.signatureEnabled) {
            pausedFor = undefined;
            button?.();
            button = undefined;
        }
    }

    host.onAccountSwitch?.(id => {
        activeAccount = id;
        if (pausedFor) pause(pausedFor, false);
    });
    host.onUnload?.(() => { active = false; pausedFor = undefined; });
    host.commands?.register?.({
        name: "midnightcord-signature",
        description: "Mettre en pause ou reprendre ta signature pour cette session",
        options: [{ name: "pause", type: "boolean", description: "Mettre la signature en pause" }],
        execute(_args, context) {
            const userId = currentAccount(context);
            if (!userId) return;
            if (!settings.signatureEnabled) {
                context.reply("Active Signature dans les réglages Midnightcord.");
                return;
            }
            const value = context.options?.pause;
            pause(userId, typeof value === "boolean" ? value : pausedFor !== userId);
            context.reply(pausedFor ? "Signature en pause." : "Signature active.");
        }
    });

    return {
        module: { title: "Signature", description: "Ajoute ton texte de signature à l’envoi. Le bouton du composeur le met en pause pour la session." },
        refresh,
        transform(text: string, context?: ComposerContext | null) {
            const userId = currentAccount(context);
            if (!settings.signatureEnabled || !userId || pausedFor === userId || !text.trim()) return text;
            const name = settings.signatureName;
            const header = settings.signatureHeader;
            if (typeof name !== "string" || !name.trim() || name.length > 256 || typeof header !== "string" || header.length > 32) return text;
            const suffix = "\n" + (header ? header + " " : "") + name;
            if (text.endsWith(suffix) || text.length + suffix.length > standardMessageLength) return text;
            return text + suffix;
        }
    };
}
