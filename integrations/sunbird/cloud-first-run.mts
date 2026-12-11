/*
 * Offer the same optional first-install Cloud setup on Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as onboardingModule from "../../src/api/SettingsSync/cloudOnboardingFlow.ts";

const { createCloudOnboarding } = (Reflect.get(onboardingModule, "default") as typeof onboardingModule | undefined) ?? onboardingModule;
const storageKey = "cloudOnboarding.v1";

interface Host {
    storage?: {
        get?(key: string): unknown;
        set?(key: string, value: unknown): void;
    };
    sleep(ms: number): Promise<void>;
    showSheet(options: { title: string; text: string; options: string[]; }): Promise<number>;
}

interface Context {
    canPresent(): boolean;
    isCloudActive(): boolean;
    hasIdentity(): boolean;
    openSettings(): Promise<void>;
}

export function registerSunbirdCloudFirstRun(host: Host, context: Context) {
    if (typeof host.storage?.get !== "function" || typeof host.storage.set !== "function") return;
    const read = host.storage.get.bind(host.storage);
    const write = host.storage.set.bind(host.storage);
    let active = true;

    function markHandled() {
        write(storageKey, "handled");
        if (read(storageKey) !== "handled") throw new Error("Impossible d’enregistrer la proposition Cloud.");
    }

    async function prompt(configure: () => void) {
        if (!active || !context.canPresent()) return;
        const answer = await host.showSheet({
            title: "Activer Midnightcord Cloud ?",
            text: "Garde une copie chiffrée de tes réglages et de ton QuickCSS. Tu peux configurer le Cloud maintenant ou revenir plus tard dans Backpack.",
            options: ["Configurer le Cloud", "Plus tard"]
        });
        if (answer === 0 && active && context.canPresent() && !context.isCloudActive()) configure();
    }

    const offer = createCloudOnboarding({
        getState: () => read(storageKey) === undefined ? "pending" : "handled",
        saveState: async () => {
            if (!active || !context.canPresent()) throw new Error("Proposition Cloud annulée.");
            markHandled();
        },
        isCloudEnabled: () => !active || !context.canPresent() || context.isCloudActive(),
        hasIdentity: async () => context.hasIdentity(),
        showPrompt(configure) { void prompt(configure).catch(() => { }); },
        openSettings() { void context.openSettings().catch(() => { }); },
        onError() { }
    });

    return {
        async start() {
            try {
                if (read(storageKey) !== undefined) return;
                await host.sleep(4_000);
                if (active && context.canPresent()) await offer();
            } catch { }
        },
        stop() { active = false; },
        markHandled
    };
}
