/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type SettingKey = "copyUserMentionEnabled" | "copyUserUrlsEnabled" | "showIdEnabled";
type Preferences = Partial<Record<"CopyUserMention" | "CopyUserURLs" | "ShowID", { enabled?: boolean; }>>;
type SwitchSettings = Partial<Record<SettingKey, { type: "switch"; title: string; default: boolean; }>>;

interface UserMenuContext {
    target: "user" | "channel" | "guild";
    id: string;
    userId?: string;
}

interface Host {
    settings: { define(schema: SwitchSettings): Partial<Record<SettingKey, boolean>>; };
    ui: {
        addMenuAction?(options: {
            target: "user";
            label: string;
            visible(context: UserMenuContext): boolean;
            onPress(context: UserMenuContext): void;
        }): void;
        addProfileSection?(options: {
            title: string;
            render(context: { userId?: string | null; }): string | null;
        }): void;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
}

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && value.length >= 17 && value.length <= 20
        && value[0] !== "0" && !/\D/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function userFromMenu({ target, id, userId }: UserMenuContext) {
    if (target === "user" && isSnowflake(id) && (userId === undefined || userId === id)) return id;
}

export function registerUserContextTools(host: Host, preferences: Preferences = {}) {
    const { ui } = host;
    const hasUserActions = typeof ui.addMenuAction === "function" && typeof ui.copy === "function";
    const hasProfileSection = typeof ui.addProfileSection === "function";
    if (!hasUserActions && !hasProfileSection) return [];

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
    if (hasProfileSection) {
        schema.showIdEnabled = {
            type: "switch", title: "Afficher l’identifiant Discord sur les profils",
            default: preferences.ShowID?.enabled === true
        };
    }
    const settings = host.settings.define(schema);
    const modules: { title: string; description: string; enabledSetting: SettingKey; }[] = [];
    let active = true;
    host.onUnload?.(() => { active = false; });

    function addCopyAction(key: SettingKey, label: string, value: (id: string) => string, feedback: string) {
        ui.addMenuAction?.({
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
        });
    }

    if (hasUserActions) {
        addCopyAction("copyUserMentionEnabled", "Copier la mention", id => `<@${id}>`, "Mention copiée.");
        addCopyAction("copyUserUrlsEnabled", "Copier le lien du profil", id => `<https://discord.com/users/${id}>`, "Lien du profil copié.");
        modules.push(
            { title: "Mentions", description: "Copie une mention Discord depuis le menu d’un utilisateur.", enabledSetting: "copyUserMentionEnabled" },
            { title: "Liens de profils", description: "Copie le lien Discord d’un profil depuis le menu utilisateur.", enabledSetting: "copyUserUrlsEnabled" }
        );
    }
    if (hasProfileSection) {
        ui.addProfileSection?.({
            title: "Identifiant Discord",
            render: ({ userId }) => active && settings.showIdEnabled === true && isSnowflake(userId) ? userId : null
        });
        if (hasUserActions) addCopyAction("showIdEnabled", "Copier l’identifiant du profil", id => id, "Identifiant Discord copié.");
        modules.push({
            title: "Identifiant Discord",
            description: "Affiche l’identifiant dans l’onglet principal du profil quand Sunbird le fournit.",
            enabledSetting: "showIdEnabled"
        });
    }
    return modules;
}
