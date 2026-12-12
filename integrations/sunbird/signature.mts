/*
 * Midnightcord port of Signature using the native pre-send callback.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { isSignatureHeader, isSignatureName } from "./signature-options.mjs";

interface ComposerContext { currentUserId?: string | null; channelId?: string | null; }
interface ButtonRemover { (): void; update?(options: { label?: string; tint?: number | null; }): void; }
interface Switch { type: "switch"; title: string; default: boolean; onChange(): void; }
interface Defaults { enabled?: boolean; showIcon?: boolean; isEnabled?: boolean; name?: string; textHeader?: string; }
interface Host {
    settings: {
        define(schema: {
            signatureEnabled: Switch;
            signatureShowIcon: Switch;
            signatureActive: Switch;
            signatureName: { type: "text"; title: string; default: string; };
            signatureHeader: { type: "text"; title: string; default: string; };
        }): {
            readonly signatureEnabled: boolean;
            readonly signatureShowIcon: boolean;
            readonly signatureActive: boolean;
            readonly signatureName: string;
            readonly signatureHeader: string;
        };
    };
    ui: {
        currentPlace?(): ComposerContext;
        addComposerButton(options: {
            label: string; icon: string; backpackId?: string; backpackLabel?: string; onPress(context: ComposerContext): void;
        }): ButtonRemover;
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

export function registerSignature(host: Host, defaults: Defaults = {}) {
    let active = true;
    let activeAccount: string | undefined;
    let session: { account: string; paused: boolean; } | undefined;
    let button: ButtonRemover | undefined;
    const settings = host.settings.define({
        signatureEnabled: { type: "switch", title: "Ajouter une signature aux messages envoyés", default: defaults.enabled === true, onChange: refresh },
        signatureShowIcon: { type: "switch", title: "Afficher le bouton dans le composeur", default: defaults.showIcon !== false, onChange: refresh },
        signatureActive: { type: "switch", title: "Activer la signature au démarrage", default: defaults.isEnabled !== false,
            onChange() { session = undefined; refresh(); } },
        signatureName: { type: "text", title: "Texte de la signature", default: isSignatureName(defaults.name) ? defaults.name : "" },
        signatureHeader: { type: "text", title: "Préfixe de la signature", default: isSignatureHeader(defaults.textHeader) ? defaults.textHeader : ">" }
    });

    function paused(userId?: string) {
        return session && (userId === undefined || session.account === userId) ? session.paused : settings.signatureActive === false;
    }

    function redrawButton() {
        const resting = paused(activeAccount);
        button?.update?.({ label: resting ? pausedLabel : runningLabel, tint: resting ? 0xfff0a933 : null });
    }

    function pause(userId: string, paused: boolean) {
        session = { account: userId, paused };
        redrawButton();
    }

    function currentAccount(context?: ComposerContext | null) {
        if (!context || !isSnowflake(context.channelId)) return;
        const userId = resolveSunbirdCommandAccount(host.ui, context);
        if (userId && active && (activeAccount === undefined || activeAccount === userId)) return userId;
    }

    function refresh() {
        if (!active) return;
        if (!settings.signatureEnabled) session = undefined;
        if (!settings.signatureEnabled || settings.signatureShowIcon === false) {
            removeButton();
            return;
        }
        if (!button) {
            const mounted = host.ui.addComposerButton({
                backpackId: "Signature",
                backpackLabel: "Signature",
                label: paused(activeAccount) ? pausedLabel : runningLabel,
                icon: signatureIcon,
                onPress(context) {
                    const userId = currentAccount(context);
                    if (button === mounted && settings.signatureEnabled && settings.signatureShowIcon !== false && userId) {
                        pause(userId, !paused(userId));
                    }
                }
            });
            button = mounted;
        }
        redrawButton();
    }

    function removeButton() {
        const previous = button;
        button = undefined;
        previous?.();
    }

    host.onAccountSwitch?.(id => {
        activeAccount = id;
        session = undefined;
        redrawButton();
    });
    host.onUnload?.(() => {
        active = false;
        session = undefined;
        removeButton();
    });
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
            pause(userId, typeof value === "boolean" ? value : !paused(userId));
            context.reply(paused(userId) ? "Signature en pause." : "Signature active.");
        }
    });

    return {
        module: { title: "Signature", description: "Ajoute ton texte de signature à l’envoi. Le bouton du composeur le met en pause pour la session." },
        refresh,
        transform(text: string, context?: ComposerContext | null) {
            const userId = currentAccount(context);
            if (!settings.signatureEnabled || !userId || paused(userId) || !text.trim()) return text;
            const name = settings.signatureName;
            const header = settings.signatureHeader;
            if (!isSignatureName(name) || !name.trim() || !isSignatureHeader(header)) return text;
            const suffix = "\n" + (header ? header + " " : "") + name;
            if (text.endsWith(suffix) || text.length + suffix.length > standardMessageLength) return text;
            return text + suffix;
        }
    };
}
