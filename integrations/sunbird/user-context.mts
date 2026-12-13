/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type SettingKey = "copyUserMentionEnabled" | "copyUserUrlsEnabled" | "showIdEnabled";
type Preferences = Partial<Record<"CopyUserMention" | "CopyUserURLs" | "ShowID", { enabled?: boolean; }>>;
type SwitchSettings = Partial<Record<SettingKey, { type: "switch"; title: string; default: boolean; onChange?(): void; }>>;
type Page = { revoke(): void; };
type Remove = () => void;

interface UserMenuContext {
    target: "user" | "channel" | "guild";
    id: string;
    userId?: string;
    currentUserId?: string | null;
}

interface Host {
    settings: { define(schema: SwitchSettings): Partial<Record<SettingKey, boolean>>; };
    ui: {
        currentPlace?(): { currentUserId?: string | null; };
        addMenuAction?(options: {
            target: "user";
            label: string;
            visible(context: UserMenuContext): boolean;
            onPress(context: UserMenuContext): void;
        }): Remove | void;
        addProfileSection?(options: {
            title: string;
            render(context: { userId?: string | null; }): string | null;
        }): Remove | void;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: {
            title: string;
            sections: [
                { type: "text"; text: string; },
                { type: "buttons"; buttons: { label: string; onPress(): void; }[]; }
            ];
            onClose(): void;
        }): Page;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(listener: () => void): void;
}

const userIdTitle = "Identifiant Discord";
const copiedId = "Identifiant Discord copié.";

function userFromMenu({ target, id, userId }: UserMenuContext) {
    if (target === "user" && isSnowflake(id) && (userId === undefined || userId === id)) return id;
}

export function registerUserContextTools(host: Host, preferences: Preferences = {}) {
    const { ui } = host;
    const hasUserActions = typeof ui.addMenuAction === "function" && typeof ui.copy === "function";
    const hasProfileSection = typeof ui.addProfileSection === "function";
    if (!hasUserActions && !hasProfileSection) return [];
    const openIdPage = hasUserActions && ui.supportsRevocablePageOnClose === true && typeof ui.currentPlace === "function"
        && typeof host.onUnload === "function" && typeof host.onAccountSwitch === "function"
        && typeof ui.openRevocablePage === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    const removers: Remove[] = [];
    let active = true;
    let idCard: { page?: Page; } | undefined;

    const schema: SwitchSettings = {};
    if (hasUserActions) {
        schema.copyUserMentionEnabled = {
            type: "switch", title: "Copier les mentions depuis le menu utilisateur",
            default: preferences.CopyUserMention?.enabled === true
        };
        schema.copyUserUrlsEnabled = {
            type: "switch", title: "Copier les liens depuis le menu utilisateur",
            default: preferences.CopyUserURLs?.enabled === true
        };
    }
    schema.showIdEnabled = {
        type: "switch", title: "Afficher l’identifiant Discord sur les profils",
        default: preferences.ShowID?.enabled === true, onChange: closeIdCard
    };
    const settings = host.settings.define(schema);
    const modules: { title: string; description: string; enabledSetting: SettingKey; }[] = [];
    if (openIdPage) host.onAccountSwitch?.(closeIdCard);
    host.onUnload?.(() => {
        if (!active) return;
        active = false;
        closeIdCard();
        for (const remove of removers) remove();
    });

    function keepRegistration(remove: Remove | void) {
        if (typeof remove === "function") removers.push(remove);
    }

    function closeIdCard() {
        const card = idCard;
        idCard = undefined;
        card?.page?.revoke();
    }

    function addCopyAction(key: SettingKey, label: string, value: (id: string) => string, feedback: string) {
        keepRegistration(ui.addMenuAction?.({
            target: "user",
            label,
            visible: context => active && settings[key] === true && userFromMenu(context) !== undefined,
            onPress(context) {
                if (!active || settings[key] !== true) return;
                const id = userFromMenu(context);
                if (id === undefined) return;
                ui.copy?.(value(id));
                ui.toast?.(feedback);
            }
        }));
    }

    if (hasUserActions) {
        addCopyAction("copyUserMentionEnabled", "Copier la mention", id => `<@${id}>`, "Mention copiée.");
        addCopyAction("copyUserUrlsEnabled", "Copier le lien du profil", id => `<https://discord.com/users/${id}>`, "Lien du profil copié.");
        addCopyAction("showIdEnabled", "Copier l’identifiant du profil", id => id, copiedId);
        modules.push(
            { title: "Mentions", description: "Copie une mention Discord depuis le menu d’un utilisateur.", enabledSetting: "copyUserMentionEnabled" },
            { title: "Liens de profils", description: "Copie le lien Discord d’un profil depuis le menu utilisateur.", enabledSetting: "copyUserUrlsEnabled" }
        );
    }
    if (hasProfileSection) {
        keepRegistration(ui.addProfileSection?.({
            title: userIdTitle,
            render: ({ userId }) => active && settings.showIdEnabled === true && isSnowflake(userId) ? userId : null
        }));
    }
    if (openIdPage) {
        function canShow(account: unknown) {
            if (!active || settings.showIdEnabled !== true || !isSnowflake(account)) return false;
            try { return ui.currentPlace?.().currentUserId === account; }
            catch { return false; }
        }

        keepRegistration(ui.addMenuAction?.({
            target: "user",
            label: "Afficher l’identifiant du profil",
            visible: context => canShow(context.currentUserId) && userFromMenu(context) !== undefined,
            onPress(context) {
                const account = context.currentUserId;
                const user = userFromMenu(context);
                if (!user || !canShow(account)) return;
                closeIdCard();
                const card: { page?: Page; } = {};
                idCard = card;
                try {
                    card.page = openIdPage({
                        title: userIdTitle,
                        sections: [
                            { type: "text", text: user },
                            { type: "buttons", buttons: [{ label: "Copier l’identifiant", onPress() {
                                if (idCard !== card || !canShow(account)) return;
                                ui.copy?.(user);
                                ui.toast?.(copiedId);
                            } }] }
                        ],
                        onClose() { if (idCard === card) idCard = undefined; }
                    });
                    if (idCard !== card) card.page.revoke();
                    else if (!canShow(account)) closeIdCard();
                } catch {
                    if (idCard !== card) return;
                    closeIdCard();
                    if (canShow(account)) ui.toast?.("Impossible d’afficher l’identifiant dans cette fenêtre.");
                }
            }
        }));
    }
    modules.push({
        title: userIdTitle,
        description: "Affiche ou copie l’identifiant Discord du profil sélectionné.",
        enabledSetting: "showIdEnabled"
    });
    return modules;
}
