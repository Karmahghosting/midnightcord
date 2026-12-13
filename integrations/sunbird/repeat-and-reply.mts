/*
 * Midnightcord port of RepeatMessages' reply action by Tolgchu and thororen.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type DraftScope = { accountId: string; channelId: string; };
type Selection = DraftScope & { guildId: string | null; messageId: string; text: string; };
type DraftChange = DraftScope & { expectedMessageId: string | null; messageId: string | null; mention?: boolean; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type MessageContext = {
    currentUserId: string | null;
    channelId: string | null;
    messageId: string;
    message?: {
        id: string; channel_id: string; guild_id?: string | null; content?: string;
        type?: number; flags?: number; deleted?: boolean; redacted?: boolean; deleted_at?: string | null;
    } | null;
};
type MessageAction = { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; };

interface Host {
    settings: { define(schema: { repeatAndReplyEnabled: Switch; }): { readonly repeatAndReplyEnabled: boolean; }; };
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: MessageAction): () => void;
        replyDraftForForeground?(scope: DraftScope): Promise<string | null>;
        setReplyDraftForForeground?(options: DraftChange): Promise<boolean>;
        insertComposerForForeground?(options: DraftScope & { text: string; }): Promise<boolean>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

// Match the standalone RepeatMessages action's message flags and original text limit.
const excludedFlags = (1 << 3) | (1 << 6) | (1 << 7) | (1 << 9) | (1 << 13) | (1 << 14) | (1 << 15) | (1 << 17);
const hiddenCharacters = /[\p{Bidi_Control}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uD800-\uDFFF]/u;
const discordAttachment = /(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(?:(?:ephemeral-)?attachments)\//iu;
const menuLifetimeMs = 60_000;

function safeText(text: unknown): text is string {
    if (typeof text !== "string" || text.length > 2000 || !text.trim() || hiddenCharacters.test(text)) return false;
    const inspection = text.normalize("NFKC").replace(/\p{Cf}/gu, "");
    if (inspection.trimStart().startsWith("/") || /\|\||<@|@everyone|@here/iu.test(inspection)
        || discordAttachment.test(inspection)) return false;

    // The scoped insert accepts at most 4096 UTF-8 bytes, which can be fewer than 2000 characters.
    let bytes = 0;
    for (const character of text) {
        const code = character.codePointAt(0)!;
        if (code <= 0x7f) bytes += 1;
        else if (code <= 0x7ff) bytes += 2;
        else if (code <= 0xffff) bytes += 3;
        else bytes += 4;
        if (bytes > 4096) return false;
    }
    const findings = inspectSecretText(inspection);
    return findings !== "tooLong" && findings.length === 0;
}

export function registerRepeatAndReply(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof ui.replyDraftForForeground !== "function" || typeof ui.setReplyDraftForForeground !== "function"
        || typeof ui.insertComposerForForeground !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.onUnload !== "function") return;

    const place = ui.currentPlace.bind(ui);
    const read = ui.replyDraftForForeground.bind(ui);
    const write = ui.setReplyDraftForForeground.bind(ui);
    const insert = ui.insertComposerForForeground.bind(ui);
    let active = true;
    let observedAccount: string | null | undefined;
    let accountEpoch = 0;
    let intent = 0;
    let pending = false;
    let menu: { selection: Selection; expires: number; } | undefined;
    const settings = host.settings.define({
        repeatAndReplyEnabled: {
            type: "switch", title: "Ajouter « Répéter dans une réponse » au menu des messages", default: defaults.enabled === true,
            onChange() { intent++; menu = undefined; }
        }
    });

    function foreground() {
        if (!active) return;
        try {
            const { currentUserId: accountId, channelId, guildId } = place();
            if (isSnowflake(accountId) && isSnowflake(channelId) && (guildId == null || isSnowflake(guildId))
                && (observedAccount === undefined || observedAccount === accountId)) return { accountId, channelId, guildId: guildId ?? null };
        } catch { }
    }

    function selection(context: MessageContext): Selection | undefined {
        if (settings.repeatAndReplyEnabled !== true || pending) return;
        const scope = foreground();
        const { message, messageId } = context;
        if (!scope || scope.accountId !== context.currentUserId || scope.channelId !== context.channelId
            || !message || !isSnowflake(messageId) || message.id !== messageId || message.channel_id !== scope.channelId
            || (message.guild_id != null && (!isSnowflake(message.guild_id) || (scope.guildId !== null && message.guild_id !== scope.guildId)))
            || (message.type !== undefined && message.type !== 0 && message.type !== 19)
            || (message.flags !== undefined && (!Number.isInteger(message.flags) || message.flags < 0 || message.flags > 0xffffffff
                || (message.flags & excludedFlags) !== 0))
            || message.deleted || message.redacted || message.deleted_at != null || !safeText(message.content)) return;
        return { ...scope, guildId: message.guild_id ?? scope.guildId, messageId, text: message.content };
    }

    function notify(text: string) { try { ui.toast?.(text); } catch { } }

    async function prepare(selected: Selection) {
        const { accountId, channelId, guildId, messageId, text } = selected;
        const draftScope = { accountId, channelId };
        const epoch = accountEpoch;
        const start = intent;
        const samePlace = () => {
            const now = foreground();
            return accountEpoch === epoch && now?.accountId === accountId && now.channelId === channelId
                && (guildId === null || now.guildId === null || now.guildId === guildId);
        };
        const current = () => intent === start && settings.repeatAndReplyEnabled === true && samePlace();
        const failure = "Impossible de préparer la réponse dans ce salon.";
        pending = true;
        let restore = false;
        let inserting = false;
        try {
            const previous = await read(draftScope);
            if (!current()) return;
            if (previous !== null) {
                notify(isSnowflake(previous) ? "Ferme la réponse en cours avant de répéter ce message." : failure);
                return;
            }
            restore = await write({ ...draftScope, expectedMessageId: null, messageId, mention: false }) === true;
            if (!current()) return;
            if (!restore) {
                notify(failure);
                return;
            }
            if (await read(draftScope) !== messageId) {
                restore = false;
                if (current()) notify(failure);
                return;
            }
            if (!current()) return;
            // If the host loses the result of an insertion, keep the reply target for the user to verify.
            inserting = true;
            restore = false;
            restore = await insert({ ...draftScope, text }) === false;
            if (restore && current()) notify("Le champ du message n’est pas disponible.");
        } catch {
            if (current()) notify(inserting ? "Vérifie le brouillon de réponse avant de l’envoyer." : failure);
        } finally {
            if (restore && samePlace()) {
                try { await write({ ...draftScope, expectedMessageId: messageId, messageId: null }); } catch { }
            }
            pending = false;
        }
    }

    const removeAction = ui.addMessageAction({
        label: "Répéter dans une réponse",
        visible(context) {
            const selected = selection(context);
            menu = selected && { selection: selected, expires: Date.now() + menuLifetimeMs };
            return menu !== undefined;
        },
        onPress(context) {
            const shown = menu;
            menu = undefined;
            if (!shown || shown.expires < Date.now()) return;
            const selected = selection(context);
            const before = shown.selection;
            if (!selected || selected.accountId !== before.accountId || selected.channelId !== before.channelId
                || selected.guildId !== before.guildId || selected.messageId !== before.messageId || selected.text !== before.text) return;
            void prepare(selected);
        }
    });

    host.onAccountSwitch(id => {
        observedAccount = isSnowflake(id) ? id : null;
        accountEpoch++;
        menu = undefined;
    });
    host.onUnload(() => {
        active = false;
        menu = undefined;
        removeAction();
    });

    return { title: "RepeatMessages", description: "Prépare le texte du message sélectionné dans une réponse sans mention automatique." };
}
