/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & { messageId: string; message?: { guild_id?: unknown; channel_id?: unknown; id?: unknown; } | null; };
type Action = { label: string; visible(value: Context): boolean; onPress(value: Context): void; };
type Ui = { currentPlace?(): Place; addMessageAction?(action: Action): () => void; };

// On Windows, build_message_context omits guildId even in a guild. Resolve it
// independently on display and click, never from a previous menu or another channel.
export function withMenuPlace<T extends { ui: Ui; }>(host: T): T {
    const { ui } = host;
    if (!ui.addMessageAction || !ui.currentPlace) return host;
    const add = ui.addMessageAction.bind(ui);
    const current = ui.currentPlace.bind(ui);
    function resolve(context: Context): Context | undefined {
        if (context.guildId !== undefined) return context;
        const { currentUserId, channelId, messageId, message } = context;
        if (!isSnowflake(currentUserId) || !isSnowflake(channelId) || !isSnowflake(messageId)
            || message?.id !== messageId || message.channel_id !== channelId) return;
        let place: Place;
        try { place = current(); } catch { return; }
        if (place?.currentUserId !== currentUserId || place.channelId !== channelId) return;
        const guildId = place.guildId ?? null;
        if (guildId !== null && !isSnowflake(guildId)) return;
        if (message.guild_id != null && message.guild_id !== guildId) return;
        return { ...context, guildId };
    }
    const addMessageAction = (action: Action) => add({
        ...action,
        visible(context) {
            const resolved = resolve(context);
            return resolved ? action.visible(resolved) : false;
        },
        onPress(context) {
            const resolved = resolve(context);
            if (resolved) action.onPress(resolved);
        }
    });
    const adapter = new Proxy(Object.create(null), {
        get(_, key) { return key === "addMessageAction" ? addMessageAction : Reflect.get(ui, key); }
    });
    return { ...host, ui: adapter };
}
