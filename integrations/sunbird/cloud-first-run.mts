/*
 * Offer the same optional first-install Cloud setup on Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as onboardingModule from "../../src/api/SettingsSync/cloudOnboardingFlow.ts";
import { isCloudAccountId } from "./cloud-remembered.mts";

const { createCloudOnboarding } = (Reflect.get(onboardingModule, "default") as typeof onboardingModule | undefined) ?? onboardingModule;
const storageKey = "cloudOnboarding.v1";
const accountCheckDelays = [4_000, 2_000, 4_000, 8_000];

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
    foregroundAccount(): string | undefined;
    isCloudActive(): boolean;
    hasIdentity(): boolean;
    openSettings(account: string): Promise<void>;
}

export function registerSunbirdCloudFirstRun(host: Host, context: Context) {
    if (typeof host.storage?.get !== "function" || typeof host.storage.set !== "function") return;
    const read = host.storage.get.bind(host.storage);
    const write = host.storage.set.bind(host.storage);
    let active = true;
    let generation = 0;
    let scheduled: Promise<void> | undefined;
    let reschedule = false;

    function markHandled() {
        write(storageKey, "handled");
        if (read(storageKey) !== "handled") throw new Error("Impossible d’enregistrer la proposition Cloud.");
    }

    async function prompt(current: () => boolean, configure: () => void) {
        if (!current()) return;
        const answer = await host.showSheet({
            title: "Activer Midnightcord Cloud ?",
            text: "Garde une copie chiffrée de tes réglages et de ton QuickCSS. Tu peux configurer le Cloud maintenant ou revenir plus tard dans Backpack.",
            options: ["Configurer le Cloud", "Plus tard"]
        });
        if (answer === 0 && current() && !context.isCloudActive()) configure();
    }

    async function offerForAccount(account: string) {
        const version = generation;
        const current = () => active && version === generation && context.canPresent() && context.foregroundAccount() === account;
        const offer = createCloudOnboarding({
            getState: () => read(storageKey) === undefined ? "pending" : "handled",
            saveState: async () => {
                if (!current()) throw new Error("Proposition Cloud annulée.");
                markHandled();
            },
            isCloudEnabled: () => !current() || context.isCloudActive(),
            hasIdentity: async () => context.hasIdentity(),
            showPrompt(configure) { void prompt(current, configure).catch(() => { }); },
            openSettings() {
                if (current()) void context.openSettings(account).catch(() => { });
            },
            onError() { }
        });
        await offer();
    }

    async function watchForeground() {
        try {
            for (const delay of accountCheckDelays) {
                if (!active || read(storageKey) !== undefined) return;
                await host.sleep(delay);
                if (!active || read(storageKey) !== undefined || !context.canPresent()) return;
                const account = context.foregroundAccount();
                if (isCloudAccountId(account)) return await offerForAccount(account);
            }
        } catch { }
    }

    function start() {
        scheduled ??= watchForeground().finally(() => {
            scheduled = undefined;
            if (reschedule) {
                reschedule = false;
                if (active) void start();
            }
        });
        return scheduled;
    }

    return {
        start,
        accountChanged() {
            generation++;
            if (!active) return;
            if (scheduled) reschedule = true;
            else void start();
        },
        stop() { active = false; },
        markHandled
    };
}
