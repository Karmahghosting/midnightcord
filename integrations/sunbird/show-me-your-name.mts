/*
 * Midnightcord port of the ShowMeYourName plugin's chat names.
 * Copyright (c) 2023 rini
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type SettingKey = "showMeYourNameEnabled" | "showMeYourNameDiscriminators" | "showMeYourNameRemoveDuplicates";
type Switch = { type: "switch"; title: string; default: boolean; };

interface MessageContext {
    messageId: string;
    message?: {
        id: string;
        webhook_id?: string | null;
        author?: { id: string; username?: string; global_name?: string | null; discriminator?: string; bot?: boolean; };
    };
}

interface Host {
    settings: { define(schema: Record<SettingKey, Switch>): Readonly<Record<SettingKey, boolean>>; };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): Promise<void>;
        }): void;
        showSheet?(sheet: { title: string; text: string; highlight: boolean; options: string[]; }): Promise<number>;
    };
    onUnload?(cleanup: () => void): void;
}

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && value.length >= 17 && value.length <= 20 && value[0] !== "0"
        && !/\D/.test(value) && (value.length < 20 || value <= "18446744073709551615");
}

function name(value: unknown) {
    if (typeof value !== "string" || value.length > 128 || /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(value)) return;
    return value.trim() || undefined;
}

export function registerShowMeYourName(host: Host, defaults: {
    enabled?: boolean;
    messages?: boolean;
    discriminators?: boolean;
    removeDuplicates?: boolean;
} = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.showSheet !== "function") return;
    let active = true;
    let pending = false;
    const settings = host.settings.define({
        showMeYourNameEnabled: {
            type: "switch", title: "Ajouter les noms de l’auteur au menu des messages",
            default: defaults.enabled === true && defaults.messages !== false
        },
        showMeYourNameDiscriminators: {
            type: "switch", title: "Afficher le suffixe des bots", default: defaults.discriminators !== false
        },
        showMeYourNameRemoveDuplicates: {
            type: "switch", title: "Masquer les noms d’affichage identiques", default: defaults.removeDuplicates !== false
        }
    });
    host.onUnload?.(() => { active = false; });

    function names({ messageId, message }: MessageContext) {
        if (!active || settings.showMeYourNameEnabled !== true || !isSnowflake(messageId)
            || message?.id !== messageId || message.webhook_id != null) return;
        const { author } = message;
        if (!author || !isSnowflake(author.id)) return;
        const username = name(author.username);
        if (!username) return;
        const { discriminator } = author;
        const tag = settings.showMeYourNameDiscriminators === true && author.bot === true && typeof discriminator === "string"
            && discriminator.length === 4 && !/\D/.test(discriminator) && discriminator !== "0000" ? `#${discriminator}` : "";
        const display = name(author.global_name);
        const showDisplay = display && (settings.showMeYourNameRemoveDuplicates !== true || display.toLowerCase() !== username.toLowerCase());
        return `Nom d’utilisateur · @${username}${tag}` + (showDisplay ? `\nNom d’affichage · ${display}` : "");
    }

    ui.addMessageAction({
        label: "Afficher les noms de l’auteur",
        visible: context => names(context) !== undefined,
        async onPress(context) {
            if (pending) return;
            const text = names(context);
            if (text === undefined) return;
            pending = true;
            try { await ui.showSheet?.({ title: "Noms de l’auteur", text, highlight: false, options: ["Fermer"] }); }
            catch { }
            finally { pending = false; }
        }
    });

    return {
        title: "Noms des auteurs",
        description: "Affiche à la demande le nom d’utilisateur et le nom d’affichage mis en cache, depuis le menu d’un message."
    };
}
