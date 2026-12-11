/*
 * Midnightcord port of the ViewIcons plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface MessageContext {
    messageId: string;
    message?: {
        id: string;
        webhook_id?: string | null;
        author?: { id: string; avatar?: string | null; discriminator?: string; };
    };
}

type SelectSetting = { type: "select"; title: string; default: string; options: { value: string; label: string; }[]; };

interface Host {
    settings: {
        define(schema: {
            viewIconsEnabled: { type: "switch"; title: string; default: boolean; };
            viewIconsFormat: SelectSetting;
            viewIconsImgSize: SelectSetting;
        }): { viewIconsEnabled: boolean; viewIconsFormat: string; viewIconsImgSize: string; };
    };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): void;
        copy?(text: string): void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
}

const cdn = "https://cdn.discordapp.com";
const formats = ["webp", "png", "jpg"];
const sizes = ["128", "256", "512", "1024", "2048", "4096"];
const avatarHash = /^(?:a_)?[0-9a-f]{32}(?![\s\S])/;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && value.length >= 17 && value.length <= 20
        && value[0] !== "0" && !/\D/.test(value) && (value.length < 20 || value <= "18446744073709551615");
}

function selectSetting(title: string, values: readonly string[], stored: unknown, fallback: string): SelectSetting {
    return {
        type: "select", title,
        default: values.find(value => value === stored) ?? fallback,
        options: values.map(value => ({ value, label: value }))
    };
}

function defaultAvatar(id: string, discriminator: unknown) {
    if (discriminator === "0") return `${cdn}/embed/avatars/${(BigInt(id) >> 22n) % 6n}.png`;
    if (typeof discriminator === "string" && discriminator.length === 4 && !/\D/.test(discriminator) && discriminator !== "0000") {
        return `${cdn}/embed/avatars/${Number(discriminator) % 5}.png`;
    }
}

function authorAvatar({ messageId, message }: MessageContext, format: string, size: string) {
    if (!isSnowflake(messageId) || message?.id !== messageId || message.webhook_id != null) return;
    const author = message.author;
    if (!author || !isSnowflake(author.id)) return;
    if (author.avatar === null) return defaultAvatar(author.id, author.discriminator);
    if (typeof author.avatar !== "string" || !avatarHash.test(author.avatar)) return;

    if (author.avatar.startsWith("a_")) return `${cdn}/avatars/${author.id}/${author.avatar}.webp?size=${size}&animated=true`;
    return `${cdn}/avatars/${author.id}/${author.avatar}.${format}?size=${size}`;
}

export function registerViewIcons(host: Host, defaults: { enabled?: boolean; format?: string; imgSize?: string; } = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || (typeof ui.copy !== "function" && typeof ui.openUrl !== "function")) return;
    let active = true;
    host.onUnload?.(() => { active = false; });
    const settings = host.settings.define({
        viewIconsEnabled: { type: "switch", title: "Ajouter les actions d’avatar au menu des messages", default: defaults.enabled === true },
        viewIconsFormat: selectSetting("Format des avatars fixes", formats, defaults.format, "webp"),
        viewIconsImgSize: selectSetting("Taille des avatars personnalisés", sizes, defaults.imgSize, "1024")
    });

    function avatar(context: MessageContext) {
        if (!active || settings.viewIconsEnabled !== true) return;
        const format = formats.includes(settings.viewIconsFormat) ? settings.viewIconsFormat : "webp";
        const size = sizes.includes(settings.viewIconsImgSize) ? settings.viewIconsImgSize : "1024";
        return authorAvatar(context, format, size);
    }

    function addAction(label: string, action: (url: string) => void) {
        ui.addMessageAction?.({
            label,
            visible: context => avatar(context) !== undefined,
            onPress(context) {
                const url = avatar(context);
                if (url !== undefined) action(url);
            }
        });
    }

    if (typeof ui.copy === "function") {
        addAction("Copier le lien de l’avatar de l’auteur", url => {
            ui.copy?.(url);
            ui.toast?.("Lien de l’avatar copié.");
        });
    }
    if (typeof ui.openUrl === "function") {
        addAction("Ouvrir l’avatar de l’auteur", url => { ui.openUrl?.(url); });
    }

    return {
        title: "Avatars des auteurs",
        description: "Ouvre ou copie l’avatar global de l’auteur depuis le menu d’un message quand Sunbird le fournit."
    };
}
