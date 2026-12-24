/* SPDX-License-Identifier: GPL-3.0-or-later */
import { isSnowflake } from "./portable-settings.mjs";

type Message = {
    id?: string; channel_id?: string; guild_id?: string | null; author?: { id?: string; };
    type?: number; flags?: number; mentions?: { id?: string; }[]; mention_everyone?: boolean; content?: unknown;
};
type State = { accountId: string; kind: 1 | 3; hasUnread: boolean | null; };
type Host = {
    stores?: { privateMessageState?(channel: string, message: string): State | null; };
    gateway?: { messageCreate?: unknown; };
    hook?(signal: unknown, handler: { suppressNotification(message: Message): boolean; }): void;
};
export type PrivateNotificationFilter = {
    enabled(): boolean;
    suppress(state: State, message: Message, author: string): boolean;
};

/** Run once before Discord handles a new message. No history edits or network requests. */
export function registerPrivateNotifications(host: Host, ...filters: (PrivateNotificationFilter | undefined)[]) {
    const signal = host.gateway?.messageCreate;
    const lookup = host.stores?.privateMessageState?.bind(host.stores);
    if (!host.hook || signal == null || !lookup) return;
    host.hook(signal, {
        suppressNotification(message) {
            const author = message?.author?.id;
            if (!isSnowflake(author) || message.guild_id != null || !isSnowflake(message.channel_id) || !isSnowflake(message.id)
                || ![0, 19].includes(message.type ?? 0) || ((message.flags ?? 0) & (1 << 12)) !== 0
                || !filters.some(filter => filter?.enabled())) return false;
            try {
                const state = lookup(message.channel_id, message.id);
                if (!state || !isSnowflake(state.accountId) || state.accountId === author || ![1, 3].includes(state.kind)) return false;
                return filters.some(filter => filter?.enabled() && filter.suppress(state, message, author));
            } catch { return false; }
        }
    });
}
