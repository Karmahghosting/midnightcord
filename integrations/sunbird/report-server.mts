/*
 * Midnightcord port of the ReportServer help flow for Sunbird.
 * Copyright (c) 2026 Midnightcord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type MenuContext = { target: string; id: string; guildId?: string; currentUserId: string | null; };

interface Host {
    settings: {
        define(schema: { reportServerEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly reportServerEnabled: boolean; };
    };
    ui: {
        addMenuAction?(options: {
            target: "guild";
            label: string;
            visible(context: MenuContext): boolean;
            onPress(context: MenuContext): Promise<void>;
        }): () => void;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Aide au signalement d’un serveur";
const reportGuide = "https://discord.com/safety/360044103651-reporting-abusive-behavior-to-discord";

export function registerReportServer(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.addMenuAction !== "function" || typeof ui.showSheet !== "function" || typeof ui.copy !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const showSheet = ui.showSheet.bind(ui);
    const copy = ui.copy.bind(ui);
    const openGuide = typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    const options = openGuide ? ["Copier l’identifiant", "Guide officiel Discord", "Fermer"] : ["Copier l’identifiant", "Fermer"];

    let active = true;
    let account: string | undefined;
    let pending: object | undefined;
    const settings = host.settings.define({
        reportServerEnabled: {
            type: "switch", title: "Afficher l’aide au signalement dans le menu des serveurs", default: defaults.enabled !== false,
            onChange() { pending = undefined; }
        }
    });

    function selected({ target, id, guildId, currentUserId }: MenuContext) {
        return active && settings.reportServerEnabled === true && target === "guild" && isSnowflake(id)
            && (guildId === undefined || guildId === id) && isSnowflake(currentUserId)
            && (account === undefined || account === currentUserId) ? id : undefined;
    }

    const removeAction = ui.addMenuAction({
        target: "guild",
        label: title,
        visible: context => selected(context) !== undefined,
        async onPress(context) {
            const guildId = selected(context);
            if (!guildId || pending) return;
            const ticket = pending = {};
            const isCurrent = () => pending === ticket && selected(context) === guildId;
            try {
                const choice = await showSheet({
                    title,
                    text: `Identifiant du serveur · ${guildId}\nOuvre le guide Discord pour suivre la procédure de signalement.`,
                    options
                });
                if (!isCurrent()) return;
                if (choice === 0) copy(guildId);
                else if (choice === 1) openGuide?.(reportGuide);
            } catch {
                if (isCurrent()) ui.toast?.("Impossible d’ouvrir l’aide au signalement.");
            } finally {
                if (pending === ticket) pending = undefined;
            }
        }
    });

    host.onAccountSwitch(userId => { account = userId; pending = undefined; });
    host.onUnload(() => {
        active = false;
        pending = undefined;
        removeAction();
    });
    return {
        title,
        description: "Retrouve l’identifiant du serveur sélectionné et le guide de signalement de Discord depuis son menu."
    };
}
