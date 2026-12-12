/*
 * Midnightcord port of NoReplyMention by DustyAngel47, rae, pylix and outfoxxed.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logCacheKey, nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import type { MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake, parseReplyMentionIds } from "./portable-settings.mjs";
import { type QuickReplyScope, verifiedReplyChannel } from "./quick-reply-cache.mts";

type DraftScope = Pick<QuickReplyScope, "accountId" | "channelId">;
type ReplyAuthor = QuickReplyScope & { authorId: string; };
type Selection = ReplyAuthor & { messageId: string; };
type Rules = { users: Set<string>; roles: Set<string>; shouldPingListed: boolean; inverseShift: boolean; };
type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & {
    messageId: string;
    message?: {
        id: string; channel_id: string; guild_id?: string | null; author?: { id: string; }; type?: number; flags?: number;
        deleted?: boolean; redacted?: boolean; ephemeral?: boolean; deleted_at?: string | null;
    };
};
type Preferences = { enabled?: boolean; userList?: string; roleList?: string; shouldPingListed?: boolean; inverseShiftReply?: boolean; };
type Setting<T, K extends "switch" | "text"> = { type: K; title: string; default: T; onChange(): void; };
type Link = { label: string; onPress(context: Context): void; };

interface Host {
    settings: { define(schema: {
        noReplyMentionEnabled: Setting<boolean, "switch">;
        noReplyMentionUserList: Setting<string, "text">;
        noReplyMentionRoleList: Setting<string, "text">;
        noReplyMentionShouldPingListed: Setting<boolean, "switch">;
        noReplyMentionInverseShiftReply: Setting<boolean, "switch">;
    }): {
        readonly noReplyMentionEnabled: boolean;
        readonly noReplyMentionUserList: string;
        readonly noReplyMentionRoleList: string;
        readonly noReplyMentionShouldPingListed: boolean;
        readonly noReplyMentionInverseShiftReply: boolean;
    }; };
    stores?: MessageLogStores;
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: {
            label: string; visible(context: Context): boolean; children: Link[]; onPress(context: Context): void;
        }): () => void;
        replyDraftForForeground?(scope: DraftScope): Promise<string | null>;
        setReplyDraftForForeground?(change: DraftScope & { expectedMessageId: string | null; messageId: string; mention: boolean; }): Promise<boolean>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const roleMembershipQuery = verifiedReplyChannel + `,
member AS (
    SELECT ${logCacheDocument} AS doc FROM members WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
)
SELECT EXISTS (
    SELECT 1 FROM JSON_EACH(member.doc, '$.roles') AS role
    JOIN JSON_EACH(?7) AS selected ON role.type = 'text' AND role.value = selected.value
) AS listed
FROM member
WHERE JSON_TYPE(doc) = 'object'
    AND (JSON_EXTRACT(doc, '$.user_id') = ?6 OR JSON_EXTRACT(doc, '$.user.id') = ?6)
    AND COALESCE(JSON_EXTRACT(doc, '$.user_id'), ?6) = ?6
    AND COALESCE(JSON_EXTRACT(doc, '$.user.id'), ?6) = ?6
    AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4
    AND JSON_TYPE(doc, '$.roles') = 'array'
    AND JSON_ARRAY_LENGTH(doc, '$.roles') <= 250
    AND NOT EXISTS (SELECT 1 FROM JSON_EACH(doc, '$.roles') WHERE type <> 'text'
        OR LENGTH(CAST(value AS BLOB)) NOT BETWEEN 17 AND 20 OR value GLOB '*[^0-9]*'
        OR INSTR(CAST(value AS BLOB), X'00') <> 0 OR SUBSTR(value, 1, 1) = '0'
        OR (LENGTH(value) = 20 AND value > '18446744073709551615'))
LIMIT 1`;

function sameScope(a: QuickReplyScope, b: QuickReplyScope | undefined) {
    return a.accountId === b?.accountId && a.channelId === b.channelId && a.guildId === b.guildId;
}

function sameSelection(a: Selection, b: Selection | undefined) {
    return b !== undefined && sameScope(a, b) && a.messageId === b.messageId && a.authorId === b.authorId;
}

async function memberIsListed(stores: MessageLogStores, selection: ReplyAuthor, guild: string, roles: ReadonlySet<string>) {
    const { accountId, channelId, authorId } = selection;
    const rows = await stores.sql<{ listed: unknown; }>(roleMembershipQuery, accountId, logCacheKey(guild, channelId),
        channelId, guild, logCacheKey(guild, authorId), authorId, JSON.stringify([...roles]));
    if (Array.isArray(rows) && rows.length === 1 && (rows[0]?.listed === 0 || rows[0]?.listed === 1)) return rows[0].listed === 1;
}

export function registerNoReplyMention(host: Host, defaults: Preferences = {}) {
    const { stores, ui } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof ui.replyDraftForForeground !== "function" || typeof ui.setReplyDraftForForeground !== "function"
        || typeof stores?.sql !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const cache = stores;
    const userList = defaults.userList ?? "";
    const roleList = defaults.roleList ?? "";
    const place = ui.currentPlace.bind(ui);
    const readDraft = ui.replyDraftForForeground.bind(ui);
    const writeDraft = ui.setReplyDraftForForeground.bind(ui);
    let active = true;
    let observed: string | null | undefined;
    let revision = 0;
    let pending = false;
    let offered: Selection | undefined;
    const settings = host.settings.define({
        noReplyMentionEnabled: { type: "switch", title: "Règles de mention dans les réponses", default: defaults.enabled === true, onChange: invalidate },
        noReplyMentionUserList: {
            type: "text", title: "Identifiants des comptes, séparés par des virgules ou espaces",
            default: parseReplyMentionIds(userList) ? userList : "", onChange: invalidate
        },
        noReplyMentionRoleList: {
            type: "text", title: "Identifiants des rôles, séparés par des virgules ou espaces",
            default: parseReplyMentionIds(roleList) ? roleList : "", onChange: invalidate
        },
        noReplyMentionShouldPingListed: {
            type: "switch", title: "Mentionner uniquement les comptes ou rôles de la liste",
            default: defaults.shouldPingListed !== false, onChange: invalidate
        },
        noReplyMentionInverseShiftReply: {
            type: "switch", title: "Inverser le résultat dans la variante Maj",
            default: defaults.inverseShiftReply === true, onChange: invalidate
        }
    });

    function invalidate() {
        offered = undefined;
        revision += 1;
    }

    function foreground(): QuickReplyScope | undefined {
        if (!active || settings.noReplyMentionEnabled !== true) return;
        try {
            const { currentUserId: accountId, channelId, guildId } = place();
            if (isSnowflake(accountId) && isSnowflake(channelId) && (guildId == null || isSnowflake(guildId))
                && (observed === undefined || observed === accountId)) return { accountId, channelId, guildId: guildId ?? null };
        } catch { }
    }

    function selected(context: Context): Selection | undefined {
        const scope = foreground();
        const { message, messageId } = context;
        if (!scope || !isSnowflake(messageId) || message?.id !== messageId || context.channelId !== scope.channelId
            || message.channel_id !== scope.channelId || (message.guild_id != null && message.guild_id !== scope.guildId)
            || (context.guildId != null && context.guildId !== scope.guildId)
            || (context.currentUserId != null && context.currentUserId !== scope.accountId)
            || message.deleted || message.redacted || message.ephemeral || message.deleted_at != null
            || (message.type !== 0 && message.type !== 19) || !isSnowflake(message.author?.id)
            || (message.flags !== undefined && (!Number.isInteger(message.flags) || message.flags < 0
                || message.flags > 0xffffffff || (message.flags & nonVisibleLogMessageFlags) !== 0))) return;
        return { ...scope, messageId, authorId: message.author.id };
    }

    function notify(text: string) { try { ui.toast?.(text); } catch { } }

    function readRules(): Rules | undefined {
        const users = parseReplyMentionIds(settings.noReplyMentionUserList);
        const roles = parseReplyMentionIds(settings.noReplyMentionRoleList);
        if (users && roles) return {
            users, roles, shouldPingListed: settings.noReplyMentionShouldPingListed !== false,
            inverseShift: settings.noReplyMentionInverseShiftReply === true
        };
    }

    async function evaluateMention(author: ReplyAuthor, rules: Rules, shift: boolean) {
        const { accountId, guildId, authorId } = author;
        if (authorId === accountId) return false;
        let listed = rules.users.has(authorId);
        if (guildId && rules.roles.size && !listed) {
            const matched = await memberIsListed(cache, author, guildId, rules.roles);
            if (matched === undefined) return;
            listed = matched;
        }
        const permitted = rules.shouldPingListed === listed;
        return rules.inverseShift ? shift !== permitted : !shift && permitted;
    }

    async function defaultMention(scope: QuickReplyScope, authorId: string) {
        if (!sameScope(scope, foreground()) || !isSnowflake(authorId)) return;
        const ticket = revision;
        const rules = readRules();
        if (!rules) return false;
        try {
            const mention = await evaluateMention({ ...scope, authorId }, rules, false);
            return revision === ticket && sameScope(scope, foreground()) && mention === true;
        } catch { return false; }
    }

    async function apply(selection: Selection, context: Context, shift: boolean) {
        const ticket = revision;
        const current = () => revision === ticket && sameSelection(selection, selected(context));
        const rules = readRules();
        if (!rules) return notify("Vérifie les identifiants dans les réglages de mention.");
        const { accountId, channelId, messageId } = selection;
        const scope = { accountId, channelId };
        pending = true;
        try {
            const expectedMessageId = await readDraft(scope);
            if (!current() || (expectedMessageId !== null && !isSnowflake(expectedMessageId))) return;
            if (expectedMessageId === messageId) return notify("Ce brouillon répond déjà à ce message. Utilise le réglage de mention du brouillon.");
            const mention = await evaluateMention(selection, rules, shift);
            if (!current()) return;
            if (mention === undefined) return notify("Impossible de vérifier les rôles de cet auteur dans ce salon.");
            const applied = await writeDraft({ ...scope, expectedMessageId, messageId, mention });
            if (current() && applied !== true) notify("Le brouillon a changé ou n’a pas pu être préparé.");
        } catch {
            if (current()) notify("Impossible de préparer la réponse dans ce salon.");
        } finally { pending = false; }
    }

    function press(context: Context, shift: boolean) {
        const selection = offered;
        offered = undefined;
        if (!pending && selection && sameSelection(selection, selected(context))) void apply(selection, context, shift);
    }

    const remove = ui.addMessageAction({
        label: "Répondre avec mes règles de mention",
        visible(context) {
            offered = selected(context);
            return offered !== undefined;
        },
        onPress(context) { press(context, false); },
        children: [
            { label: "Répondre", onPress(context) { press(context, false); } },
            { label: "Répondre avec la variante Maj", onPress(context) { press(context, true); } }
        ]
    });
    host.onAccountSwitch(account => { observed = account; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); try { remove(); } catch { } });
    return { title: "NoReplyMention", description: "Prépare une réponse native selon tes règles de mention par compte et par rôle.", defaultMention };
}
