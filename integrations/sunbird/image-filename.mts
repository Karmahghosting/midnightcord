/*
 * Midnightcord port of ImageFilename using the native message menu.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface MessageContext {
    messageId: string;
    currentUserId: string | null;
    message?: {
        id: string;
        attachments?: { filename?: string; content_type?: string; url?: string; }[];
        embeds?: {
            url?: string;
            image?: { url?: string; };
            thumbnail?: { url?: string; };
        }[];
    };
}
interface Host {
    settings: {
        define(schema: Record<string, { type: "switch"; title: string; default: boolean; }>): Record<string, boolean>;
    };
    ui: {
        addMessageAction(options: { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; }): void;
        showSheet(options: { title: string; text: string; options: string[]; }): Promise<number>;
        copy(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (id: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const imageExtension = /\.(?:png|jpe?g|gif|webp|avif)$/i;
const imageMime = /^image\/(?:png|jpeg|gif|webp|avif)(?:\s*;|$)/i;
const gifHost = /(?:^|\.)(?:tenor\.com|giphy\.com|imgur\.com)$/i;
const maxItems = 12;

function imageAddress(value: unknown) {
    if (typeof value !== "string" || value.length > 2048 || /[\s\\\u0000-\u0020\u007f]/.test(value)) return;
    const match = /^https:\/\/([a-z0-9.-]+)\/([^?#]+)(?:[?#].*)?$/i.exec(value);
    if (!match || !match[1].includes(".")) return;
    const [, host, path] = match;
    // Leave out authorization hashes and other query values from the original media.
    return { host, path, address: "https://" + host + "/" + path };
}

function imageName(value: unknown) {
    if (typeof value !== "string") return;
    const basename = value.split(/[/\\]/).pop()?.trim();
    if (basename && basename.length <= 180 && !/[\p{C}]/u.test(basename)) return basename;
}

function details(message: NonNullable<MessageContext["message"]>, showAddress: boolean) {
    const items = new Set<string>();
    for (const attachment of Array.isArray(message.attachments) ? message.attachments.slice(0, maxItems) : []) {
        const name = imageName(attachment?.filename);
        if (!name || (!imageExtension.test(name) && !imageMime.test(attachment?.content_type ?? ""))) continue;
        const url = showAddress ? imageAddress(attachment.url) : undefined;
        items.add(url?.address ?? name);
    }
    for (const embed of Array.isArray(message.embeds) ? message.embeds.slice(0, maxItems) : []) {
        if (items.size >= maxItems) break;
        const page = imageAddress(embed?.url);
        const image = imageAddress(embed?.image?.url ?? embed?.thumbnail?.url);
        if (!image) continue;
        const gif = page && gifHost.test(page.host) ? page : gifHost.test(image.host) ? image : undefined;
        if (gif) items.add(gif.address);
        else if (imageExtension.test(image.path)) {
            const name = imageName(image.path);
            if (name) items.add(showAddress ? image.address : name);
        }
    }
    return [...items];
}

export function registerImageFilename(host: Host, defaults: { enabled?: boolean; showFullUrl?: boolean; } = {}) {
    const settings = host.settings.define({
        imageFilenameEnabled: {
            type: "switch", title: "Afficher le nom des images dans le menu des messages", default: defaults.enabled === true
        },
        imageFilenameShowAddress: {
            type: "switch", title: "Afficher l’adresse des images sans leurs paramètres", default: defaults.showFullUrl === true
        }
    });
    let generation = 0;
    let active = true;
    let pending = false;
    let account: string | undefined;
    host.onAccountSwitch?.(id => { account = id; generation++; });
    host.onUnload?.(() => { active = false; generation++; });

    function selected(context: MessageContext) {
        return active && settings.imageFilenameEnabled && /^[1-9]\d{16,19}$/.test(context.messageId) && context.message?.id === context.messageId
            && (account === undefined || account === context.currentUserId) ? context.message : undefined;
    }

    host.ui.addMessageAction({
        label: "Noms des images",
        visible(context) {
            const message = selected(context);
            return Boolean(message && details(message, false).length);
        },
        async onPress(context) {
            const message = selected(context);
            if (!message || pending) return;
            const values = details(message, settings.imageFilenameShowAddress);
            if (!values.length) return;
            const expected = generation;
            pending = true;
            try {
                const text = values.join("\n");
                const choice = await host.ui.showSheet({ title: "Images et GIF du message", text, options: ["Copier", "Fermer"] });
                if (choice === 0 && generation === expected && selected(context)) host.ui.copy(text);
            } catch {
                if (generation === expected && active) host.ui.toast?.("Impossible d’afficher les informations des images.");
            } finally { pending = false; }
        }
    });

    return { title: "Noms des images", description: "Consulte les noms et adresses des images visibles depuis le menu de leur message." };
}
