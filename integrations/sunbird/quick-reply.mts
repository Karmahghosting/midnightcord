/*
 * Midnightcord port of QuickReply's reply shortcuts by fawn, Ven and pylix.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { recentReplyTargets, type QuickReplyScope, type QuickReplyTarget } from "./quick-reply-cache.mts";
import type { MessageLogStores } from "./message-log-cache-scope.mts";

type Mention = "0" | "1" | "2";
type Direction = "up" | "down";
type DraftScope = Pick<QuickReplyScope, "accountId" | "channelId">;
type DraftChange = DraftScope & { expectedMessageId: string | null; messageId: string | null; mention?: boolean; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Session = { scope: QuickReplyScope; directions: Direction[]; };
type ShortcutRegistration = { handles: (() => void)[]; };
type DefaultMention = (scope: QuickReplyScope, author: string) => Promise<boolean | undefined>;

interface Host {
    settings: { define(schema: {
        quickReplyEnabled: Switch;
        quickReplyIgnoreBlockedAndIgnored: Switch;
        quickReplyFollowMessage?: Switch;
        quickReplyShouldMention?: {
            type: "select"; title: string; default: Mention;
            options: readonly { label: string; value: Mention; }[]; onChange(): void;
        };
    }): {
        readonly quickReplyEnabled: boolean;
        readonly quickReplyIgnoreBlockedAndIgnored: boolean;
        readonly quickReplyShouldMention?: Mention;
        readonly quickReplyFollowMessage?: boolean;
    }; };
    stores?: MessageLogStores;
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        addShortcut?(options: { key: Direction; ctrl: true; run(): void; }): () => void;
        openUrl?(url: string): void;
        replyDraftForForeground?(scope: DraftScope): Promise<string | null>;
        setReplyDraftForForeground?(change: DraftChange): Promise<boolean>;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const directions: readonly Direction[] = ["up", "down"];
const maxQueued = 8;

function sameScope(first: QuickReplyScope, second: QuickReplyScope | undefined) {
    return first.accountId === second?.accountId && first.channelId === second.channelId && first.guildId === second.guildId;
}

function adjacent(targets: readonly QuickReplyTarget[], anchor: string | null, direction: Direction) {
    const index = anchor === null ? -1 : targets.findIndex(target => target.id === anchor);
    if (index === -1) return targets[0];
    const offset = direction === "up" ? 1 : -1;
    return targets[index + offset];
}

function mentionSetting(value: unknown): Mention {
    if (value === 0 || value === "0") return "0";
    if (value === 1 || value === "1") return "1";
    return "2";
}

export function registerQuickReply(
    host: Host, defaults: { enabled?: boolean; ignoreBlockedAndIgnored?: boolean; shouldMention?: number; } = {},
    defaultMention?: DefaultMention
) {
    const { ui, stores } = host;
    const readDraft = ui.replyDraftForForeground?.bind(ui);
    const writeDraft = ui.setReplyDraftForForeground?.bind(ui);
    const navigate = ui.openUrl?.bind(ui);
    const drafts = Boolean(readDraft && writeDraft);
    if (typeof ui.currentPlace !== "function" || typeof ui.addShortcut !== "function"
        || (!drafts && !navigate)
        || typeof stores?.sql !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const getPlace = ui.currentPlace.bind(ui);
    const addShortcut = ui.addShortcut.bind(ui);
    let active = true;
    let observedAccount: string | null | undefined;
    let pending: Session | undefined;
    let cursor: { scope: QuickReplyScope; id: string; } | undefined;
    let installed: ShortcutRegistration | undefined;
    const settings = host.settings.define({
        quickReplyEnabled: {
            type: "switch", title: drafts ? "Naviguer dans les réponses avec Ctrl et les flèches"
                : "Parcourir les messages avec Ctrl et les flèches (sans préparer de réponse)",
            default: drafts && defaults.enabled === true, onChange: refresh
        },
        quickReplyIgnoreBlockedAndIgnored: {
            type: "switch", title: "Ignorer les auteurs bloqués ou ignorés", default: defaults.ignoreBlockedAndIgnored !== false, onChange: cancel
        },
        ...(drafts && navigate && { quickReplyFollowMessage: {
            type: "switch" as const, title: "Afficher le message sélectionné dans la conversation", default: false, onChange: cancel
        } }),
        ...(drafts && { quickReplyShouldMention: {
            type: "select" as const, title: "Mention dans la réponse", default: mentionSetting(defaults.shouldMention),
            options: [
                { label: defaultMention ? "Suivre NoReplyMention si le module est actif" : "Par défaut dans Discord", value: "2" },
                { label: "Activée", value: "1" },
                { label: "Désactivée", value: "0" }
            ] as const, onChange: cancel
        } })
    });

    function cancel() { pending = cursor = undefined; }

    function foreground(): QuickReplyScope | undefined {
        if (!active || settings.quickReplyEnabled !== true || !installed) return;
        try {
            const { currentUserId: accountId, channelId, guildId } = getPlace();
            if (isSnowflake(accountId) && isSnowflake(channelId) && (guildId == null || isSnowflake(guildId))
                && (observedAccount === undefined || observedAccount === accountId)) return { accountId, channelId, guildId: guildId ?? null };
        } catch { }
    }

    async function run(store: MessageLogStores, session: Session) {
        const { scope } = session;
        const draftScope = { accountId: scope.accountId, channelId: scope.channelId };
        const current = () => pending === session && sameScope(scope, foreground());
        const mention = mentionSetting(settings.quickReplyShouldMention);
        const jump = (id: string) => navigate?.(`discord://-/channels/${scope.guildId ?? "@me"}/${scope.channelId}/${id}`);
        try {
            // Some desktop builds only support navigation. They must never emulate a reply by sending text.
            if (!readDraft || !writeDraft) {
                const recent = await recentReplyTargets(store, scope, settings.quickReplyIgnoreBlockedAndIgnored !== false);
                if (!current() || !recent?.length) return;
                let id = cursor && sameScope(scope, cursor.scope) ? cursor.id : null;
                for (const direction of session.directions) id = adjacent(recent, id, direction)?.id ?? null;
                if (id) jump(id);
                cursor = id ? { scope, id } : undefined;
                return;
            }
            while (current() && session.directions.length) {
                const direction = session.directions.shift()!;
                const expectedMessageId = await readDraft(draftScope);
                if (!current() || (expectedMessageId !== null && !isSnowflake(expectedMessageId))) return;
                const recent = await recentReplyTargets(store, scope, settings.quickReplyIgnoreBlockedAndIgnored !== false);
                if (!current() || !recent?.length) return;
                const target = adjacent(recent, expectedMessageId, direction);
                const messageId = target?.id ?? null;
                if (messageId === expectedMessageId) continue;
                let mentionAuthor: boolean | undefined;
                if (target) {
                    if (mention !== "2") mentionAuthor = mention === "1";
                    else if (defaultMention) {
                        mentionAuthor = await defaultMention(scope, target.author);
                        if (!current()) return;
                    }
                }
                const written = await writeDraft({
                    ...draftScope, expectedMessageId, messageId,
                    ...(typeof mentionAuthor === "boolean" && { mention: mentionAuthor })
                });
                if (!written) return;
                if (messageId && current() && !session.directions.length && navigate && settings.quickReplyFollowMessage === true) {
                    const selected = await readDraft(draftScope);
                    if (current() && !session.directions.length && selected === messageId) jump(messageId);
                }
            }
        } catch {
            // The cache or a native draft can briefly be unavailable. Do not retry a stale shortcut.
        } finally {
            if (pending === session) pending = undefined;
        }
    }

    function enqueue(store: MessageLogStores, direction: Direction) {
        const scope = foreground();
        if (!scope) return;
        if (pending && sameScope(pending.scope, scope)) {
            if (pending.directions.length < maxQueued) pending.directions.push(direction);
            return;
        }
        const session = pending = { scope, directions: [direction] };
        void run(store, session);
    }

    function release() {
        const previous = installed;
        installed = undefined;
        for (const remove of previous?.handles ?? []) {
            try { remove(); } catch { }
        }
    }

    function refresh() {
        cancel();
        if (!active || settings.quickReplyEnabled !== true) { release(); return; }
        if (installed || !stores) return;
        const registration: ShortcutRegistration = { handles: [] };
        installed = registration;
        try {
            for (const key of directions) {
                registration.handles.push(addShortcut({
                    key, ctrl: true, run() { if (installed === registration) enqueue(stores, key); }
                }));
            }
        } catch { release(); }
    }

    host.onAccountSwitch(account => { observedAccount = account; cancel(); });
    host.onUnload(() => { active = false; cancel(); release(); });
    refresh();
    return { title: "QuickReply", description: drafts
        ? "Prépare une réponse native à un message récent du salon avec Ctrl et les flèches."
        : "Parcourt les messages récents avec Ctrl et les flèches. Cette version ne prend pas en charge les brouillons de réponse.", refresh };
}
