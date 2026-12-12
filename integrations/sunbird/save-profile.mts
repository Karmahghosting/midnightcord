/* SPDX-License-Identifier: GPL-3.0-or-later */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { profileExportBytes, profileFieldLabels, profileForAccount, usableProfile, type ProfileFields } from "./save-profile-fields.mts";
import { createSaveProfilePresets, type ProfilePresetHost } from "./save-profile-presets.mts";

type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Context = { currentUserId: string | null; channelId?: string | null; reply(text: string): void; };
interface Host extends ProfilePresetHost {
    platform?: string;
    settings: { define(schema: {
        saveProfileEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        saveProfileManage?: { type: "button"; title: string; onPress(): void; };
    }): { readonly saveProfileEnabled: boolean; }; };
    discord?: { me?(): Promise<unknown>; };
    commands?: { register(command: { name: string; description: string; execute(text: string, context: Context): Promise<void>; }): (() => void) | void; };
    ui: ProfilePresetHost["ui"] & {
        currentPlace?(): { currentUserId: string | null; channelId?: string | null; };
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Sauvegarder mon profil";

export function registerSaveProfile(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui, discord, commands } = host;
    if ((host.platform !== undefined && host.platform !== "windows") || typeof ui.currentPlace !== "function"
        || typeof ui.showSheet !== "function" || typeof discord?.me !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const offer = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const register = typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const cachedUser = discord.me.bind(discord);
    let active = true;
    let owner: string | null | undefined;
    let pending: object | undefined;
    const presets = createSaveProfilePresets(host, {
        foreground: () => settings.saveProfileEnabled ? foreground() : undefined,
        cacheProfile, confirm, offer, now
    });
    if (!presets && (!offer || !register)) return;
    const settings: { readonly saveProfileEnabled: boolean; } = host.settings.define({
        saveProfileEnabled: { type: "switch", default: defaults.enabled === true, title, onChange: invalidate },
        ...(presets && { saveProfileManage: { type: "button" as const, title: "Gérer mes profils sauvegardés", onPress: presets.openManager } })
    });

    function foreground() {
        if (!active) return;
        try {
            const id = place()?.currentUserId;
            if (isSnowflake(id) && (owner === undefined || owner === id)) return id;
        } catch { }
    }

    function invalidate() {
        pending = undefined;
        presets?.revoke();
    }

    async function cacheProfile(accountId: string, current: () => boolean) {
        const profile = await cachedUser();
        if (current()) return profileForAccount(profile, accountId);
    }

    const removeCommand = offer && register?.({
        name: "midnightcord-sauvegarder-profil",
        description: "Enregistrer les champs de profil disponibles sur cet appareil",
        async execute(_args, context) {
            const accountId = resolveSunbirdCommandAccount(ui, context);
            if (!accountId || accountId !== foreground()) return;
            const reply = (value: string) => { try { context.reply(value); } catch { } };
            if (!settings.saveProfileEnabled) return reply("Active la sauvegarde du profil dans les réglages Midnightcord.");
            if (pending) return reply("Une sauvegarde du profil est déjà en cours.");
            const ticket = pending = {};
            const current = () => settings.saveProfileEnabled && pending === ticket && foreground() === accountId;
            const snapshot = async () => {
                if (current()) return cacheProfile(accountId, current);
            };
            let bytes: Uint8Array | undefined;
            try {
                const profile = await snapshot();
                if (!current()) return;
                if (!usableProfile(profile)) return reply("Le profil en cache ne contient aucun champ utilisable pour cette sauvegarde.");
                const listed = (Object.keys(profile) as (keyof ProfileFields)[]).map(field =>
                    profileFieldLabels[field] + (profile[field] === null ? " (absent)" : ""));
                const choice = await confirm({
                    title,
                    text: "Champs inclus dans le fichier JSON local\n\n" + listed.join("\n"),
                    options: ["Continuer vers l’enregistrement", "Annuler"]
                });
                if (choice !== 0 || !current()) return;
                const latest = await snapshot();
                if (!current()) return;
                if (!latest || JSON.stringify(latest) !== JSON.stringify(profile)) return reply("Le profil en cache a changé. Relance la sauvegarde.");
                const exportedAt = new Date(now()).toISOString();
                bytes = profileExportBytes({ version: 1, source: "sunbird-current-user-cache", accountId, exportedAt, profile: latest });
                if (!current()) return;
                const result = await offer({ filename: "midnightcord-profil-" + exportedAt.slice(0, 10) + ".json", data: bytes });
                if (!current() || result === "cancelled") return;
                if (result === "saved") reply("Sauvegarde du profil enregistrée.");
                else if (result === "exists") reply("Ce fichier existe déjà. Choisis un autre nom.");
                else reply("Impossible d’enregistrer la sauvegarde avec le sélecteur Sunbird.");
            } catch {
                if (current()) reply("Impossible de sauvegarder le profil en cache.");
            } finally {
                bytes?.fill(0);
                if (pending === ticket) pending = undefined;
            }
        }
    });
    host.onAccountSwitch(id => { owner = isSnowflake(id) ? id : null; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); removeCommand?.(); });
    return {
        title, description: "Enregistre les champs publics disponibles du profil du compte actif.",
        ...(presets && { buttons: [{ label: "Mes profils sauvegardés", onPress: presets.openManager }] })
    };
}
