/* Midnightcord port of OnePingPerDM by ProffDea. SPDX-License-Identifier: GPL-3.0-or-later */
import { logCacheDocument, logCacheKey, logScopeArgs, verifiedPrivateLogChannel, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake, parseReplyMentionIds } from "./portable-settings.mjs";
import type { SuppressMentionAlert } from "./smart-ping-filters.mts";
import type { PrivateNotificationFilter } from "./private-notifications.mts";

type Mode = "both_dms" | "user_dm" | "group_dm";
type Defaults = { enabled?: boolean; channelToAffect?: Mode; allowMentions?: boolean; allowEveryone?: boolean; ignoreUsers?: string; };
type Host = {
    settings: { define(spec: Record<string, unknown>): {
        onePingPerDmEnabled: boolean; onePingPerDmMode: Mode; onePingPerDmMentions: boolean;
        onePingPerDmEveryone: boolean; onePingPerDmIgnoreUsers: string;
    }; };
    ui: { currentPlace?(): { currentUserId?: string | null; }; };
    stores?: MessageLogStores;
    onUnload?(callback: () => void): void;
    onAccountSwitch?(callback: () => void): void;
};

// All keys are fixed-width decimal strings. The range is strictly between the
// last acknowledged message and the incoming message, within this one channel.
const unreadQuery = verifiedPrivateLogChannel + `, incoming AS (
    SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?5
), read_state AS (
    SELECT ${logCacheDocument} AS doc FROM read_states WHERE k = ?6
), ack AS (
    SELECT json_extract(doc, '$.ack_message_id') AS id FROM read_state
    WHERE json_type(doc, '$.ack_message_id') = 'text'
)
SELECT json_extract(channel.doc, '$.type') AS kind,
    json_extract(incoming.doc, '$.mention_everyone') AS everyone,
    EXISTS (SELECT 1 FROM json_each(incoming.doc, '$.mentions') AS m
        WHERE m.type = 'object' AND json_extract(m.value, '$.id') = ?1) AS mentioned,
    (?5 <= (?6 || ':' || substr('00000000000000000000' || ack.id, -20)) OR EXISTS (
        SELECT 1 FROM messages WHERE k > (?6 || ':' || substr('00000000000000000000' || ack.id, -20))
            AND k < ?5)) AS suppress
FROM scope CROSS JOIN channel CROSS JOIN incoming CROSS JOIN ack
WHERE length(ack.id) BETWEEN 1 AND 20 AND ack.id NOT GLOB '*[^0-9]*'
    AND json_extract(incoming.doc, '$.id') = ?7 AND json_extract(incoming.doc, '$.channel_id') = ?3
    AND json_extract(incoming.doc, '$.author.id') = ?8 AND json_extract(incoming.doc, '$.guild_id') IS NULL`;

const modes = [
    { value: "both_dms", label: "Tous les MP" }, { value: "user_dm", label: "MP individuels" },
    { value: "group_dm", label: "Groupes privés" }
];

export function registerOnePingPerDm(host: Host, defaults: Defaults = {}) {
    const { stores } = host;
    if (!stores?.sql || !host.ui.currentPlace || !host.onAccountSwitch || !host.onUnload) return;
    let active = true;
    let generation = 0;
    const changed = () => { generation++; };
    const settings = host.settings.define({
        onePingPerDmEnabled: { type: "switch", title: "Une seule alerte par conversation non lue", default: defaults.enabled === true, onChange: changed },
        onePingPerDmMode: { type: "select", title: "Conversations concernées", options: modes,
            default: modes.some(m => m.value === defaults.channelToAffect) ? defaults.channelToAffect : "both_dms", onChange: changed },
        onePingPerDmMentions: { type: "switch", title: "Toujours signaler mes mentions", default: defaults.allowMentions === true, onChange: changed },
        onePingPerDmEveryone: { type: "switch", title: "Toujours signaler @everyone et @here dans les groupes privés", default: defaults.allowEveryone === true, onChange: changed },
        onePingPerDmIgnoreUsers: { type: "text", title: "Toujours signaler ces utilisateurs (identifiants Discord)",
            default: parseReplyMentionIds(defaults.ignoreUsers) ? defaults.ignoreUsers : "", onChange: changed }
    });
    host.onAccountSwitch(changed);
    host.onUnload(() => { active = false; changed(); });
    function applies(kind: number, mentioned: boolean, everyone: boolean) {
        const mode = settings.onePingPerDmMode;
        return (mode === "both_dms" || (kind === 1 && mode === "user_dm") || (kind === 3 && mode === "group_dm"))
            && !(settings.onePingPerDmMentions && mentioned) && !(kind === 3 && settings.onePingPerDmEveryone && everyone);
    }
    const native: PrivateNotificationFilter = {
        enabled: () => active && settings.onePingPerDmEnabled,
        suppress({ accountId, kind, hasUnread }, message, author) {
            if (hasUnread !== true) return false;
            const exempt = parseReplyMentionIds(settings.onePingPerDmIgnoreUsers);
            if (!exempt || exempt.has(author)) return false;
            const mentioned = message.mentions?.some(user => user.id === accountId) === true;
            return applies(kind, mentioned, message.mention_everyone === true);
        }
    };
    const suppress: SuppressMentionAlert = async (scope, message, author) => {
        if (!active || !settings.onePingPerDmEnabled || scope.guildId !== null || !isSnowflake(message) || !isSnowflake(author)
            || scope.accountId === author) return false;
        const args = logScopeArgs(scope, true);
        const exempt = parseReplyMentionIds(settings.onePingPerDmIgnoreUsers);
        if (!args || !exempt || exempt.has(author)) return false;
        const before = generation;
        try {
            if (host.ui.currentPlace?.().currentUserId !== scope.accountId) return false;
            const [row] = await stores.sql<{ kind: number; suppress: number; mentioned: number; everyone: number; }>(unreadQuery, ...args,
                logCacheKey(scope.channelId, message), scope.channelId.padStart(20, "0"), message, author);
            if (before !== generation || host.ui.currentPlace?.().currentUserId !== scope.accountId || row?.suppress !== 1) return false;
            return applies(row.kind, row.mentioned === 1, row.everyone === 1);
        } catch { return false; }
    };
    return { native, suppress, module: { title: "OnePingPerDM", description: "Limite les alertes successives jusqu’à la lecture du MP. Sur Sunbird compatible, les MP suivants sont marqués silencieux localement." } };
}
