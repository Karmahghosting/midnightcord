/*
 * Midnightcord port of the ShowMeYourName plugin's chat names.
 * Copyright (c) 2023 rini
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { isAuthorNameSeparator, isAuthorNameTemplate, isSafeAuthorNameText, parseAuthorNameTemplate } from "./show-me-your-name-options.mjs";
import type { NameKind, NamePart } from "./show-me-your-name-options.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

type SettingKey = "showMeYourNameEnabled" | "showMeYourNameDiscriminators" | "showMeYourNameRemoveDuplicates";
type TextKey = "showMeYourNameIncludedNames" | "showMeYourNameNameSeparator";
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type TextSetting = { type: "text"; title: string; default: string; onChange(): void; };
type Names = Partial<Record<NameKind, string>> & { user: string; };
type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Page = { revoke(): void; };

interface MessageContext extends Place {
    messageId: string;
    message?: {
        id: string;
        channel_id?: string;
        guild_id?: string;
        flags?: number;
        webhook_id?: string | null;
        author?: { id: string; username?: string; global_name?: string | null; discriminator?: string; bot?: boolean; };
        member?: { nick?: string | null; };
    };
}

interface Host {
    settings: { define(schema: Record<SettingKey, Switch> & Record<TextKey, TextSetting>):
        Readonly<Record<SettingKey, boolean> & Record<TextKey, string>>; };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): Promise<void>;
        }): (() => void) | void;
        currentPlace?(): Place;
        openRevocablePage?(options: { title: string; sections: { type: "text"; text: string; }[]; }): Page;
        showSheet?(sheet: { title: string; text: string; highlight: boolean; options: string[]; }): Promise<number>;
    };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Noms de l’auteur";
function name(value: unknown) {
    return isSafeAuthorNameText(value, 128) ? value.trim() || undefined : undefined;
}

function nameSeparator(value: unknown) {
    return isAuthorNameSeparator(value) ? value : " ";
}

function formatNames(parts: readonly NamePart[], values: Names, removeDuplicates: boolean, separator: string) {
    const entries = parts.flatMap(part => {
        const kind = part.names.find(item => values[item] !== undefined);
        return kind === undefined ? [] : [{ kind, value: values[kind]!, prefix: part.prefix, suffix: part.suffix }];
    });
    if (!entries.length) return { text: values.user, usesNickname: false };
    const unique = new Set(entries.map(entry => entry.value.toLowerCase()));
    const preferred = new Map<string, number>();
    for (const [index, entry] of entries.entries()) {
        const lower = entry.value.toLowerCase();
        if (!preferred.has(lower) || (entry.kind === "user" && unique.size > 1 && entries[preferred.get(lower)!].kind !== "user")) {
            preferred.set(lower, index);
        }
    }
    const chosen = removeDuplicates ? entries.filter((entry, index) => preferred.get(entry.value.toLowerCase()) === index) : entries;
    return { text: chosen.map(entry => entry.prefix + entry.value + entry.suffix).join(separator),
        usesNickname: chosen.some(entry => entry.kind === "nick") };
}

export function registerShowMeYourName(host: Host, defaults: {
    enabled?: boolean;
    messages?: boolean;
    discriminators?: boolean;
    removeDuplicates?: boolean;
    includedNames?: string;
    nameSeparator?: string;
} = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.showSheet !== "function") return;
    const open = typeof ui.currentPlace === "function" && typeof ui.openRevocablePage === "function"
        && typeof host.onUnload === "function" && typeof host.onAccountSwitch === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    let active = true;
    let pending = false;
    let view = 0;
    let page: Page | undefined;
    const includedNames = defaults.includedNames ?? "";
    const settings = host.settings.define({
        showMeYourNameEnabled: {
            type: "switch", title: "Ajouter les noms de l’auteur au menu des messages",
            default: defaults.enabled === true && defaults.messages !== false, onChange: close
        },
        showMeYourNameDiscriminators: {
            type: "switch", title: "Afficher le suffixe des bots", default: defaults.discriminators !== false, onChange: close
        },
        showMeYourNameRemoveDuplicates: {
            type: "switch", title: "Masquer les noms d’affichage identiques", default: defaults.removeDuplicates !== false, onChange: close
        },
        showMeYourNameIncludedNames: {
            type: "text", title: "Format des noms, par exemple {nick, display} (@{user})",
            default: isAuthorNameTemplate(includedNames) ? includedNames : "", onChange: close
        },
        showMeYourNameNameSeparator: {
            type: "text", title: "Séparateur entre les noms du format", default: nameSeparator(defaults.nameSeparator), onChange: close
        }
    });

    function close() {
        view++;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function nickname({ currentUserId, channelId, guildId, message }: MessageContext) {
        if (!open || !isSnowflake(currentUserId) || !isSnowflake(channelId) || message?.channel_id !== channelId
            || !isSnowflake(message.guild_id) || (guildId != null && guildId !== message.guild_id)) return;
        try {
            const current = ui.currentPlace?.();
            if (current?.currentUserId !== currentUserId || current.channelId !== channelId
                || (current.guildId != null && current.guildId !== message.guild_id)) return;
            return name(message.member?.nick);
        } catch { }
    }

    function names(context: MessageContext) {
        const { messageId, message } = context;
        if (!active || settings.showMeYourNameEnabled !== true || !isSnowflake(messageId)
            || message?.id !== messageId || message.webhook_id != null || !hasVisibleMessageFlags(message.flags)) return;
        const { author } = message;
        if (!author || !isSnowflake(author.id)) return;
        const username = name(author.username);
        if (!username) return;
        const { discriminator } = author;
        const tag = settings.showMeYourNameDiscriminators === true && author.bot === true && typeof discriminator === "string"
            && discriminator.length === 4 && !/\D/.test(discriminator) && discriminator !== "0000" ? `#${discriminator}` : "";
        const display = name(author.global_name);
        const nick = nickname(context);
        const removeDuplicates = settings.showMeYourNameRemoveDuplicates === true;
        const template = parseAuthorNameTemplate(settings.showMeYourNameIncludedNames);
        if (template) return formatNames(template, { user: username + tag, display, nick }, removeDuplicates,
            nameSeparator(settings.showMeYourNameNameSeparator));

        const showDisplay = display !== undefined && (!removeDuplicates || display.toLowerCase() !== username.toLowerCase());
        const showNick = nick !== undefined && (!removeDuplicates || (nick.toLowerCase() !== username.toLowerCase()
            && nick.toLowerCase() !== display?.toLowerCase()));
        return { text: `Nom d’utilisateur · @${username}${tag}` + (showDisplay ? `\nNom d’affichage · ${display}` : "")
            + (showNick ? `\nSurnom sur le serveur · ${nick}` : ""), usesNickname: showNick };
    }

    const removeAction = ui.addMessageAction({
        label: "Afficher les noms de l’auteur",
        visible: context => names(context) !== undefined,
        async onPress(context) {
            if (pending) return;
            close();
            const info = names(context);
            if (!info) return;
            if (info.usesNickname && open) {
                const ticket = view;
                const current = () => active && settings.showMeYourNameEnabled === true && view === ticket && nickname(context) !== undefined;
                if (!current()) return;
                try {
                    const shown = open({ title, sections: [{ type: "text", text: info.text }] });
                    if (current()) page = shown;
                    else shown.revoke();
                } catch { }
                return;
            }
            pending = true;
            try { await ui.showSheet?.({ title, text: info.text, highlight: false, options: ["Fermer"] }); }
            catch { }
            finally { pending = false; }
        }
    });
    host.onAccountSwitch?.(close);
    host.onUnload?.(() => { active = false; close(); removeAction?.(); });

    return {
        title: "Noms des auteurs",
        description: "Affiche les noms et le surnom serveur disponibles dans le menu d’un message."
    };
}
