/*
 * Midnightcord port of cached magnet link labels and clipboard access.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface MessageContext {
    messageId: string;
    currentUserId?: string | null;
    message?: { id: string; content: string; };
}
interface Remover { (): void; update?(messageId?: string): void; }
interface Host {
    settings: {
        define(schema: {
            richMagnetLinksEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { readonly richMagnetLinksEnabled: boolean; };
    };
    ui: {
        addMessageAccessory?(options: {
            placement: "content";
            render(context: MessageContext): { text: string; } | null;
        }): Remover;
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): Remover;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

interface MagnetLink { uri: string; name: string; }

const maxMessage = 32_000;
const maxUri = 4_096;
const maxLinks = 5;
const maxName = 120;
const torrentHash = /^(?:urn:btih:(?:[\da-f]{40}|[a-z2-7]{32})|urn:btmh:1220[\da-f]{64})$/i;
const tokens = [
    /\\[^\r\n]|`+|\|\|/.source,
    /!?\[(?:\\.|[^\[\]\\\r\n]){0,1024}\]\((?:\\.|[^()\\\r\n]|\([^()\r\n]*\)){1,4096}\)/.source,
    /<[^<>\r\n]+>|https?:\/\/[^\s<>`]+/.source,
    /magnet:\?[^\s<>()\[\]{}|'"`]+/.source
].join("|");

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function decodeParameter(value: string) {
    try { return decodeURIComponent(value.replaceAll("+", " ")); } catch { return; }
}

function magnetLink(uri: string): MagnetLink | undefined {
    if (uri.length > maxUri || /[\p{C}\\]/u.test(uri)) return;
    let hasHash = false;
    let rawName: string | undefined;
    for (const field of uri.slice(8).split("&")) {
        const equals = field.indexOf("=");
        if (equals < 0) continue;
        const key = decodeParameter(field.slice(0, equals));
        if (key === "xt") {
            const value = decodeParameter(field.slice(equals + 1));
            if (value && torrentHash.test(value)) hasHash = true;
        } else if (key === "dn") {
            rawName ??= field.slice(equals + 1);
        }
    }
    if (!hasHash) return;
    const name = decodeParameter(rawName ?? "")?.replace(/[\p{C}]/gu, "").replace(/\s+/gu, " ").trim();
    const characters = Array.from(name ?? "");
    const label = characters.length > maxName ? characters.slice(0, maxName - 1).join("") + "…" : name;
    return { uri, name: label || "Nom inconnu" };
}

function afterCode(content: string, start: number, width: number) {
    const fences = /`+/g;
    fences.lastIndex = start;
    let close: RegExpExecArray | null;
    while ((close = fences.exec(content)) !== null) {
        if (close[0].length === width || (width >= 3 && close[0].length >= width)) return fences.lastIndex;
    }
    return content.length;
}

function afterSpoiler(content: string, start: number) {
    const delimiters = /\\[^\r\n]|\|\|/g;
    delimiters.lastIndex = start;
    let close: RegExpExecArray | null;
    while ((close = delimiters.exec(content)) !== null) {
        if (close[0] === "||") return delimiters.lastIndex;
    }
    return content.length;
}

function magnetLinks(content: string) {
    const parts = new RegExp(tokens, "gi");
    const links = new Map<string, MagnetLink>();
    let part: RegExpExecArray | null;
    while (links.size < maxLinks && (part = parts.exec(content)) !== null) {
        const token = part[0];
        if (token.startsWith("`")) {
            parts.lastIndex = afterCode(content, parts.lastIndex, token.length);
        } else if (token === "||") {
            parts.lastIndex = afterSpoiler(content, parts.lastIndex);
        } else if (/^magnet:/i.test(token) && (part.index === 0 || /[\s([{'"]/.test(content[part.index - 1]))) {
            const link = magnetLink(token);
            if (link) links.set(link.uri, link);
        }
    }
    return [...links.values()];
}

export function registerRichMagnetLinks(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAccessory !== "function") return;
    let active = true;
    let generation = 0;
    let currentUserId: string | undefined;
    let accessory: Remover | undefined;
    let action: Remover | undefined;
    const settings = host.settings.define({
        richMagnetLinksEnabled: {
            type: "switch", title: "Afficher le nom des liens magnet", default: preferences.enabled === true,
            onChange() {
                generation++;
                if (active) accessory?.update?.();
            }
        }
    });

    function selected(context: MessageContext) {
        if (!active || settings.richMagnetLinksEnabled !== true || (currentUserId !== undefined && context.currentUserId !== currentUserId)) return;
        const { message, messageId } = context;
        if (isSnowflake(messageId) && message?.id === messageId && typeof message.content === "string"
            && message.content.length <= maxMessage && /magnet:\?/i.test(message.content)) return message.content;
    }

    accessory = ui.addMessageAccessory({
        placement: "content",
        render(context) {
            const content = selected(context);
            const links = content ? magnetLinks(content) : [];
            return links.length ? { text: "Magnet · " + links.map(link => link.name).join(" · ") } : null;
        }
    });
    if (typeof ui.addMessageAction === "function" && typeof ui.copy === "function" && typeof ui.choose === "function") {
        const choose = ui.choose.bind(ui);
        const copy = ui.copy.bind(ui);
        action = ui.addMessageAction({
            label: "Copier un lien magnet",
            visible: context => magnetLinks(selected(context) ?? "").length > 0,
            async onPress(context) {
                const links = magnetLinks(selected(context) ?? "");
                if (!links.length) return;
                const openedIn = generation;
                try {
                    const index = links.length === 1 ? 0 : await choose({
                        title: "Choisir un lien magnet", options: links.map((link, index) => `${index + 1}. ${link.name}`)
                    });
                    if (openedIn !== generation || selected(context) === undefined || !Number.isInteger(index) || index < 0) return;
                    const link = links[index];
                    if (!link) return;
                    copy(link.uri);
                    ui.toast?.("Lien magnet copié.");
                } catch {
                    if (openedIn === generation && selected(context) !== undefined) ui.toast?.("Impossible de copier le lien magnet.");
                }
            }
        });
    }
    host.onAccountSwitch?.(id => {
        currentUserId = id;
        generation++;
        if (active) accessory?.update?.();
    });
    host.onUnload?.(() => {
        if (!active) return;
        active = false;
        generation++;
        accessory?.();
        action?.();
    });

    return {
        title: "Liens magnet",
        description: "Affiche le nom des liens magnet du message et permet de les copier depuis son menu.",
        refresh: () => { if (active) accessory?.update?.(); }
    };
}
