/*
 * Midnightcord port of the Dearrow plugin's alternate YouTube titles.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface VideoEmbed {
    title?: string;
    provider?: { name?: string; };
    video?: { url?: string; };
}
interface MessageContext {
    currentUserId: string | null;
    messageId: string;
    message?: { id: string; flags?: number; embeds?: VideoEmbed[]; };
}
interface Video { id: string; title: string; }
type PageSection =
    | { type: "text"; title?: string; text: string; }
    | { type: "buttons"; title?: string; buttons: { label: string; onPress(): void; }[]; };

interface Host {
    settings: {
        define(schema: { dearrowEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly dearrowEnabled: boolean; };
    };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void | Promise<void>;
        }): () => void;
        openPage?(options: { title: string; sections: PageSection[]; }): { close(): void; };
    };
    fetch?(url: string): Promise<{ ok: boolean; status: number; text(): string; }>;
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const branding = "https://sponsor.ajay.app/api/branding?videoID=";
const youtubeVideo = /^https:\/\/www\.youtube\.com\/embed\/([a-zA-Z0-9_-]{11})(?:[?#][^\s]*)?$/;
const maxTitle = 256;
const maxResponse = 64 * 1024;
const suppressEmbeds = 1 << 2;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function displayTitle(value: unknown) {
    if (typeof value !== "string" || value.length > maxTitle) return;
    const title = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/gu, " ").trim();
    return title || undefined;
}

function youtubeEmbeds({ message, messageId }: MessageContext): Video[] {
    if (!isSnowflake(messageId) || message?.id !== messageId || ((message.flags ?? 0) & suppressEmbeds) !== 0
        || !Array.isArray(message.embeds)) return [];
    const videos = new Map<string, Video>();
    for (const embed of message.embeds.slice(0, 10)) {
        const url = embed?.video?.url;
        if (embed?.provider?.name !== "YouTube" || typeof url !== "string" || url.length > 2048) continue;
        const id = youtubeVideo.exec(url)?.[1];
        if (id && !videos.has(id)) videos.set(id, { id, title: displayTitle(embed.title) ?? "Vidéo YouTube" });
    }
    return [...videos.values()];
}

function communityTitle(body: string) {
    if (typeof body !== "string" || body.length > maxResponse) throw new Error();
    const payload = JSON.parse(body);
    if (!payload || !Array.isArray(payload.titles)) throw new Error();
    const top = payload.titles[0];
    if (!top || !Number.isSafeInteger(top.votes) || top.votes < 0) return;
    return displayTitle(top.title)?.replace(/(^|\s)>(\S)/g, "$1$2");
}

export function registerDearrow(host: Host, defaults: { enabled?: boolean; replaceElements?: number; } = {}) {
    if (typeof host.ui.addMessageAction !== "function" || typeof host.ui.openPage !== "function"
        || typeof host.fetch !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const openPage = host.ui.openPage.bind(host.ui);
    const fetch = host.fetch.bind(host);
    let active = true;
    let generation = 0;
    let account: string | null | undefined;
    let pending = false;
    let page: { close(): void; } | undefined;
    const settings = host.settings.define({
        dearrowEnabled: {
            type: "switch", title: "Chercher des titres YouTube avec DeArrow",
            default: defaults.enabled === true && defaults.replaceElements !== 2,
            onChange: invalidate
        }
    });

    function enabled() { return active && settings.dearrowEnabled === true; }

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.close(); } catch { }
    }

    function invalidate() {
        generation++;
        closePage();
    }

    function show(sections: PageSection[]) {
        closePage();
        try { page = openPage({ title: "DeArrow", sections }); } catch { }
    }

    function candidates(context: MessageContext) {
        const user = context.currentUserId;
        return enabled() && isSnowflake(user) && (account === undefined || account === user) ? youtubeEmbeds(context) : [];
    }

    async function lookup(video: Video, expected: number) {
        if (!enabled() || pending || generation !== expected) return;
        pending = true;
        let title: string | undefined;
        let result = "DeArrow ne propose pas encore de titre pour cette vidéo.";
        try {
            const response = await fetch(branding + video.id);
            if (response.ok) title = communityTitle(response.text());
            else if (response.status !== 404) result = "Le service DeArrow est momentanément indisponible.";
        } catch { result = "Le service DeArrow est momentanément indisponible."; }
        finally { pending = false; }
        if (!enabled() || generation !== expected) return;
        show([
            { type: "text", title: "Titre original", text: video.title },
            { type: "text", title: "Titre communautaire", text: title ?? result }
        ]);
    }

    const removeAction = host.ui.addMessageAction({
        label: "Chercher le titre DeArrow",
        visible: context => candidates(context).length > 0,
        async onPress(context) {
            if (pending) return;
            const videos = candidates(context);
            if (!videos.length) return;
            const expected = ++generation;
            if (videos.length === 1) await lookup(videos[0], expected);
            else show(videos.map(video => ({
                type: "buttons", title: video.title,
                buttons: [{ label: "Chercher ce titre", onPress: () => { void lookup(video, expected); } }]
            })));
        }
    });
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => {
        active = false;
        invalidate();
        removeAction?.();
    });

    return { title: "DeArrow", description: "Compare les titres YouTube depuis le menu d’un message. DeArrow reçoit uniquement l’identifiant de la vidéo choisie." };
}
