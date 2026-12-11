/*
 * Midnightcord port of the ReverseImageSearch plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface MessageContext {
    messageId: string;
    currentUserId: string | null;
    message?: {
        id: string;
        content?: string;
        flags?: number;
        embeds?: { type?: string; url?: string; image?: { url?: string; }; }[];
    };
}

interface Host {
    settings: {
        define(schema: { reverseImageSearchEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }): {
            readonly reverseImageSearchEnabled: boolean;
        };
    };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const engines = [
    ["Google Lens", "https://lens.google.com/uploadbyurl?url="],
    ["Yandex", "https://yandex.com/images/search?rpt=imageview&url="],
    ["SauceNAO", "https://saucenao.com/search.php?url="],
    ["IQDB", "https://iqdb.org/?url="],
    ["Bing", "https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:"],
    ["TinEye", "https://www.tineye.com/search?url="],
    ["ImgOps", "https://imgops.com/start?url="]
] as const;

const bareImageAddress = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)(\/[^?#]*)$/i;
const privateDomains = /(?:^|\.)(?:discord\.com|discordapp\.com|discordapp\.net|local|localhost|internal|onion)$/i;
const suppressEmbeds = 1 << 2;

function imageAddress({ messageId, message }: MessageContext) {
    if (message?.id !== messageId || (typeof message.flags === "number" && (message.flags & suppressEmbeds))
        || typeof message.content !== "string" || message.content.length > 2048 || !Array.isArray(message.embeds)) return;
    const url = message.content.trim();
    if (/[\s\\<>|\u0000-\u001f\u007f]/.test(url)) return;
    const address = bareImageAddress.exec(url);
    if (!address || address[1].length > 253 || privateDomains.test(address[1])) return;
    const visibleImage = message.embeds.slice(0, 10).some(embed => embed?.type === "image"
        && (embed.url === url || embed.image?.url === url));
    if (visibleImage) return url;
}

export function registerReverseImageSearch(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.choose !== "function" || typeof ui.openUrl !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const choose = ui.choose.bind(ui);
    const openUrl = ui.openUrl.bind(ui);
    let active = true;
    let currentUserId: string | undefined;
    let pending: object | undefined;
    const settings = host.settings.define({
        reverseImageSearchEnabled: {
            type: "switch", title: "Ajouter la recherche inversée au menu des images", default: defaults.enabled === true,
            onChange() { pending = undefined; }
        }
    });

    function source(context: MessageContext) {
        if (active && settings.reverseImageSearchEnabled === true && context.currentUserId
            && (currentUserId === undefined || context.currentUserId === currentUserId)) return imageAddress(context);
    }

    async function search(context: MessageContext) {
        const url = source(context);
        if (!url || pending) return;
        const ticket = {};
        pending = ticket;
        try {
            const selected = await choose({
                title: "Transmettre l’adresse de l’image à un moteur de recherche",
                options: engines.map(([name]) => name)
            });
            const engine = engines[selected];
            if (pending === ticket && engine && source(context) === url) openUrl(engine[1] + encodeURIComponent(url));
        } catch {
            if (pending === ticket) ui.toast?.("Impossible d’ouvrir le moteur de recherche.");
        } finally {
            if (pending === ticket) pending = undefined;
        }
    }

    const remove = ui.addMessageAction({
        label: "Rechercher l’image sur le Web",
        visible: context => source(context) !== undefined,
        onPress(context) { void search(context); }
    });
    host.onAccountSwitch(userId => {
        currentUserId = userId;
        pending = undefined;
    });
    host.onUnload(() => {
        active = false;
        pending = undefined;
        remove();
    });

    return {
        title: "Recherche d’image inversée",
        description: "Choisis un moteur de recherche dans le menu d’un message qui contient un lien vers une image externe."
    };
}
