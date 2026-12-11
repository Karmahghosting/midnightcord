/* SPDX-License-Identifier: GPL-3.0-or-later */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mjs";

type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Profile = { globalName?: string | null; avatarHash?: string | null; bannerHash?: string | null; accentColor?: number | null; };
type Context = { currentUserId: string | null; channelId?: string | null; reply(text: string): void; };
interface Host {
    platform?: string;
    settings: { define(schema: { saveProfileEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly saveProfileEnabled: boolean; }; };
    discord?: { me?(): Promise<unknown>; };
    commands?: { register(command: { name: string; description: string; execute(text: string, context: Context): Promise<void>; }): (() => void) | void; };
    ui: {
        currentPlace?(): { currentUserId: string | null; channelId?: string | null; };
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Sauvegarder mon profil";
const labels = {
    globalName: "Nom d’affichage", avatarHash: "Empreinte de l’avatar", bannerHash: "Empreinte de la bannière", accentColor: "Couleur d’accent"
} as const;
const hash = /^(?:a_)?[0-9a-f]{32}(?![\s\S])/;
const emailAddress = /[^\s@]+@[^\s@]+\.[^\s@]+/u;
const phoneLike = /\+?\d(?:[\s().-]*\d){6,}/u;

function name(value: unknown) {
    if (value === null) return null;
    if (typeof value !== "string" || !value.trim() || value.length > 128
        || /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(value)
        || emailAddress.test(value) || phoneLike.test(value)) return;
    const detected = inspectSecretText(value);
    if (detected !== "tooLong" && !detected.length) return value;
}

function asset(value: unknown) {
    if (value === null || (typeof value === "string" && hash.test(value))) return value;
}

function accent(value: unknown) {
    if (value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffff)) return value;
}

function profileForAccount(value: unknown, account: string): Profile | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "id") || Reflect.get(value, "id") !== account) return;
    const field = (key: string) => Object.hasOwn(value, key) ? Reflect.get(value, key) as unknown : undefined;
    const globalName = name(field("global_name"));
    const avatarHash = asset(field("avatar"));
    const bannerHash = asset(field("banner"));
    const accentColor = accent(field("accent_color"));
    return {
        ...(globalName !== undefined && { globalName }),
        ...(avatarHash !== undefined && { avatarHash }),
        ...(bannerHash !== undefined && { bannerHash }),
        ...(accentColor !== undefined && { accentColor })
    };
}

function utf8(text: string) {
    const spans = encodeURIComponent(text).match(/%[0-9A-F]{2}|./g) ?? [];
    return Uint8Array.from(spans, span => span.length === 3 ? Number.parseInt(span.slice(1), 16) : span.charCodeAt(0));
}

export function registerSaveProfile(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui, discord, commands } = host;
    if ((host.platform !== undefined && host.platform !== "windows") || typeof ui.currentPlace !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.offerFileDownload !== "function" || typeof discord?.me !== "function"
        || typeof commands?.register !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const offer = ui.offerFileDownload.bind(ui);
    const cachedUser = discord.me.bind(discord);
    let active = true;
    let owner: string | null | undefined;
    let pending: object | undefined;
    const settings = host.settings.define({
        saveProfileEnabled: { type: "switch", default: defaults.enabled === true, title, onChange() { pending = undefined; } }
    });

    function foreground() {
        if (!active) return;
        try {
            const id = place()?.currentUserId;
            if (isSnowflake(id) && (owner === undefined || owner === id)) return id;
        } catch { }
    }

    const removeCommand = commands.register({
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
                if (!current()) return;
                const user = await cachedUser();
                if (current()) return profileForAccount(user, accountId);
            };
            let bytes: Uint8Array | undefined;
            try {
                const profile = await snapshot();
                if (!current()) return;
                if (!profile || !Object.values(profile).some(value => value !== null)) return reply("Le profil en cache ne contient aucun champ utilisable pour cette sauvegarde.");
                const listed = (Object.keys(profile) as (keyof Profile)[]).map(field => `${labels[field]}${profile[field] === null ? " (absent)" : ""}`);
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
                bytes = utf8(JSON.stringify({ version: 1, source: "sunbird-current-user-cache", accountId, exportedAt, profile: latest }, null, 2) + "\n");
                if (!current()) return;
                const result = await offer({ filename: `midnightcord-profil-${exportedAt.slice(0, 10)}.json`, data: bytes });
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
    host.onAccountSwitch(id => { owner = isSnowflake(id) ? id : null; pending = undefined; });
    host.onUnload(() => { active = false; pending = undefined; removeCommand?.(); });
    return { title, description: "Enregistre les champs publics disponibles du profil du compte actif." };
}
