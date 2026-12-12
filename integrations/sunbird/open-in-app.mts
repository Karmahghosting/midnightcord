/* Midnightcord port of the Spotify action from OpenInApp. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type SpotifyKind = "track" | "album" | "artist" | "playlist" | "episode" | "show";
type Resource = { kind: SpotifyKind; id: string; };
type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Scope = { account: string; channel: string; guild: string | null; };
type Message = {
    id?: unknown; channel_id?: unknown; guild_id?: unknown; type?: unknown; flags?: unknown; content?: unknown;
    deleted?: unknown; deleted_at?: unknown; redacted?: unknown;
};
type Context = Place & { messageId: string; message?: Message | null; };
type Selection = Scope & { message: string; content: string; resources: Resource[]; };
type MessageChange = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    settings: { define(schema: { openInAppEnabled: Switch; openInAppSpotify: Switch; }): {
        readonly openInAppEnabled: boolean; readonly openInAppSpotify: boolean;
    }; };
    ui?: {
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(context: Context): boolean; onPress(context: Context): void; }): () => void;
        openSpotifyResource?(kind: SpotifyKind, id: string): void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (change: MessageChange) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const label = "Ouvrir dans Spotify";
const maxMessage = 4_000;
const maxResources = 5;
const hiddenFlags = nonVisibleLogMessageFlags | (1 << 2) | (1 << 13);
const unsafeText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Surrogate}]/u;
const resourceUrl = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}\/)?(track|album|artist|playlist|episode|show)\/([A-Za-z0-9]{22})\/?(?:\?[A-Za-z0-9%&=+_.~:/-]{1,256})?(?:#[A-Za-z0-9%&=+_.~:/-]{1,128})?$/u;
const resourceLabels = {
    track: "Morceau", album: "Album", artist: "Artiste", playlist: "Playlist", episode: "Épisode", show: "Podcast"
} satisfies Record<SpotifyKind, string>;

function visibleSpotifyResources(content: string): Resource[] {
    if (content.length > maxMessage || unsafeText.test(content)) return [];
    // Discord's raw text can place links inside hidden Markdown. Decline ambiguous markup
    // instead of treating a match in the markup source as a visible link.
    const normalized = content.normalize("NFKC").replace(/\p{Cf}/gu, "");
    if (/[\x60]|\|\||\]\s*\(|(?:^|\n) {4}/u.test(normalized)) return [];

    const resources = new Map<string, Resource>();
    for (const token of content.split(/\s+/u)) {
        let address = token.replace(/[.,!;]+$/u, "");
        if ((address.startsWith("<") && address.endsWith(">")) || (address.startsWith("(") && address.endsWith(")"))) {
            address = address.slice(1, -1);
        }
        const match = resourceUrl.exec(address);
        if (!match) continue;
        const kind = match[1] as SpotifyKind;
        const id = match[2];
        resources.set(kind + ":" + id, { kind, id });
        if (resources.size === maxResources) break;
    }
    return [...resources.values()];
}

function visibleMessage(message: Message, scope: Scope, id: string): message is Message & { content: string; } {
    if (message.id !== id || message.channel_id !== scope.channel
        || (message.guild_id != null && message.guild_id !== scope.guild)
        || (message.type !== undefined && message.type !== 0 && message.type !== 19)
        || (message.deleted != null && message.deleted !== false) || message.deleted_at != null
        || (message.redacted != null && message.redacted !== false) || typeof message.content !== "string") return false;
    const { flags } = message;
    return flags === undefined || (typeof flags === "number" && Number.isInteger(flags)
        && flags >= 0 && flags <= 0xffffffff && (flags & hiddenFlags) === 0);
}

function sameScope(left: Scope, right: Scope | undefined) {
    return left.account === right?.account && left.channel === right.channel && left.guild === right.guild;
}

export function registerOpenInApp(host: Host, defaults: { enabled?: boolean; spotify?: boolean; } = {}) {
    const { ui, gateway } = host;
    if (typeof ui?.openSpotifyResource !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.addMessageAction !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.on !== "function"
        || gateway?.messageUpdate == null || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;

    const currentPlace = ui.currentPlace.bind(ui);
    const openSpotify = ui.openSpotifyResource.bind(ui);
    const choose = typeof ui.choose === "function" ? ui.choose.bind(ui) : undefined;
    let active = true;
    let account: string | null | undefined;
    let offered: Selection | undefined;
    let pending: Selection | undefined;
    const settings = host.settings.define({
        openInAppEnabled: { type: "switch", title: "Activer OpenInApp", default: defaults.enabled === true, onChange: invalidate },
        openInAppSpotify: { type: "switch", title: "Proposer Spotify dans le menu des messages", default: defaults.spotify !== false, onChange: invalidate }
    });

    function invalidate() {
        offered = undefined;
        pending = undefined;
    }

    function foreground(): Scope | undefined {
        if (!active || settings.openInAppEnabled !== true || settings.openInAppSpotify !== true) return;
        try {
            const { currentUserId, channelId, guildId } = currentPlace();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && (guildId == null || isSnowflake(guildId))
                && (account === undefined || account === currentUserId)) {
                return { account: currentUserId, channel: channelId, guild: guildId ?? null };
            }
        } catch { }
    }

    function select(context: Context): Selection | undefined {
        const scope = foreground();
        const { message, messageId } = context;
        if (!scope || context.currentUserId !== scope.account || context.channelId !== scope.channel
            || (context.guildId != null && context.guildId !== scope.guild)
            || !isSnowflake(messageId) || !message || !visibleMessage(message, scope, messageId)) return;
        const resources = visibleSpotifyResources(message.content);
        if (resources.length === 1 || (choose && resources.length > 1)) return { ...scope, message: messageId, content: message.content, resources };
    }

    function changed(change: MessageChange) {
        const affects = (selection: Selection | undefined) => selection && change?.channel_id === selection.channel
            && (change.guild_id == null || change.guild_id === selection.guild)
            && (change.id === selection.message || (Array.isArray(change.ids)
                && (change.ids.length > 100 || change.ids.includes(selection.message))));
        if (affects(offered)) offered = undefined;
        if (affects(pending)) pending = undefined;
    }

    async function open(selection: Selection) {
        const current = () => pending === selection && sameScope(selection, foreground());
        try {
            // The context-menu click itself confirms a single link, and a picker click confirms a selection.
            const index = selection.resources.length === 1 ? 0 : await choose?.({
                title: label,
                options: selection.resources.map(({ kind, id }) => resourceLabels[kind] + " · " + id)
            });
            if (typeof index !== "number" || !Number.isInteger(index) || !current()) return;
            const resource = selection.resources[index];
            if (resource) openSpotify(resource.kind, resource.id);
        } catch {
            if (current()) {
                try { ui?.toast?.("Impossible d’ouvrir ce lien dans Spotify."); } catch { }
            }
        } finally {
            if (pending === selection) pending = undefined;
        }
    }

    const remove = ui.addMessageAction({
        label,
        visible(context) {
            offered = select(context);
            return offered !== undefined;
        },
        onPress(context) {
            const previous = offered;
            offered = undefined;
            const selected = select(context);
            if (!previous || !selected || pending || !sameScope(previous, selected)
                || previous.message !== selected.message || previous.content !== selected.content) return;
            pending = selected;
            void open(selected);
        }
    });
    host.on(gateway.messageUpdate, changed);
    host.on(gateway.messageDelete, changed);
    host.on(gateway.messageDeleteBulk, changed);
    host.onAccountSwitch(next => { account = isSnowflake(next) ? next : null; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); try { remove(); } catch { } });
    return { title: "OpenInApp", description: "Ouvre sur demande les liens Spotify d’un message dans l’application Spotify." };
}
