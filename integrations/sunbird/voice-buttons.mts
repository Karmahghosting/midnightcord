/*
 * Midnightcord port of VoiceButtons by nicola02nb and omaw.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createMemberVoiceCount, type MemberVoiceCountHost } from "./member-count-voice.mts";
import { logCacheDocument } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Options = "voiceButtonsEnabled" | "voiceButtonsChat" | "voiceButtonsMute" | "voiceButtonsDeafen";
type Preferences = { enabled?: boolean; showChatButton?: boolean; showMuteButton?: boolean; showDeafenButton?: boolean; };
type Context = { target?: unknown; id?: unknown; userId?: unknown; currentUserId?: unknown; guildId?: unknown; channelId?: unknown; };
type Remove = () => void;
type Action = "toggleMute" | "toggleDeafen";
type Call = { accountId: string; guildId: string; channel: string; muted: boolean; deafened: boolean; };

interface Host extends MemberVoiceCountHost {
    settings: { define(schema: Record<Options, Switch>): Readonly<Record<Options, boolean>>; };
    discord?: { foregroundUser?(): string | null; voice?(action: Action): Promise<void>; };
    ui: MemberVoiceCountHost["ui"] & {
        addMenuAction?(options: {
            target: "channel" | "user"; label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): Remove;
        openUrl?(url: string): void;
        toast?(message: string): void;
    };
}

// Only channel metadata in the active account's private cache. Never create a DM or read its messages.
const contactSql = `WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND JSON_EXTRACT(${logCacheDocument}, '$.id') = ?1
), recent AS MATERIALIZED (
    SELECT LTRIM(SUBSTR(k, 22), '0') AS id, ${logCacheDocument} AS doc FROM channels
    WHERE k >= '00000000000000000000:' AND k < '00000000000000000000;'
        AND LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*' AND EXISTS (SELECT 1 FROM owner)
    ORDER BY k DESC LIMIT 1024
)
SELECT id FROM recent
WHERE JSON_EXTRACT(doc, '$.id') = id
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 1
    AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
    AND JSON_TYPE(doc, '$.recipients') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.recipients') = 1
    AND JSON_EXTRACT(doc, '$.recipients[0].id') = ?2
    AND COALESCE(JSON_TYPE(doc, '$.recipients[0].redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.recipients[0].deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.recipients[0].deleted_at'), 'null') = 'null'
LIMIT 2`;

function object(value: unknown) {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function registerVoiceButtons(host: Host, defaults: Preferences = {}) {
    const { gateway, ui, discord, stores } = host;
    if (!gateway?.ready || !gateway.voiceStateUpdate || typeof host.hook !== "function" || !host.onAccountSwitch || !host.onUnload
        || typeof ui.addMenuAction !== "function" || typeof ui.openUrl !== "function" || typeof stores?.sql !== "function"
        || typeof discord?.voice !== "function" || typeof discord.foregroundUser !== "function") return;
    const addMenu = ui.addMenuAction.bind(ui);
    const navigate = ui.openUrl.bind(ui);
    const sql = stores.sql.bind(stores);
    const voice = discord.voice.bind(discord);
    const hook = host.hook.bind(host);
    const roster = createMemberVoiceCount(host, enabled, false);
    if (!roster) return;
    let active = true;
    let ready: { account: string; session: string; } | undefined;
    let call: Call | undefined;
    let pendingContact: Call | undefined;
    let pendingVoice: Call | undefined;
    const removers: Remove[] = [];
    const settings = host.settings.define({
        voiceButtonsEnabled: { type: "switch", title: "Commandes des menus vocaux", default: defaults.enabled === true, onChange: refresh },
        voiceButtonsChat: { type: "switch", title: "Ouvrir le MP d’un participant", default: defaults.showChatButton !== false, onChange: mount },
        voiceButtonsMute: { type: "switch", title: "Afficher la commande de mon micro", default: defaults.showMuteButton !== false, onChange: mount },
        voiceButtonsDeafen: { type: "switch", title: "Afficher la commande de mon son", default: defaults.showDeafenButton !== false, onChange: mount }
    });

    function enabled() { return active && settings.voiceButtonsEnabled === true; }
    function toast(message: string) { try { ui.toast?.(message); } catch { } }
    function foreground() {
        try {
            const place = ui.currentPlace?.();
            if (isSnowflake(place?.currentUserId) && place.currentUserId === discord?.foregroundUser?.()) return place;
        } catch { }
    }

    function valid(expected: Call, ctx: Context) {
        if (!enabled() || call !== expected || ctx.currentUserId !== expected.accountId
            || (ctx.guildId != null && ctx.guildId !== expected.guildId)) return false;
        const place = foreground();
        return place?.currentUserId === expected.accountId && place.guildId === expected.guildId
            && roster?.occupancy(expected, expected.channel)?.joined === true;
    }

    function peer(expected: Call, ctx: Context) {
        if (ctx.target !== "user" || !isSnowflake(ctx.id) || (ctx.userId != null && ctx.userId !== ctx.id)
            || !settings.voiceButtonsChat || !valid(expected, ctx)) return;
        if (roster?.joinedRoomMembers(expected, expected.channel, 512)?.includes(ctx.id)) return ctx.id;
    }

    async function openContact(expected: Call, ctx: Context) {
        const id = peer(expected, ctx);
        if (!id || pendingContact) return;
        pendingContact = expected;
        try {
            const rows = await sql<{ id: unknown; }>(contactSql, expected.accountId, id);
            if (pendingContact !== expected || peer(expected, ctx) !== id) return;
            if (rows.length !== 1 || !isSnowflake(rows[0]?.id)) return toast("Aucun MP existant vérifié pour ce participant.");
            navigate("discord://-/channels/@me/" + rows[0].id);
        } catch {
            if (peer(expected, ctx) === id) toast("Impossible d’ouvrir ce MP.");
        } finally { if (pendingContact === expected) pendingContact = undefined; }
    }

    function mount() {
        for (const remove of removers.splice(0)) try { remove(); } catch { }
        pendingContact = pendingVoice = undefined;
        if (!enabled() || !call) return;
        // Remount for each native state change so a stale “unmute” action can never become “mute”.
        const expected = call = { ...call };
        function control(action: Action, label: string) {
            const visible = (ctx: Context) => ctx.target === "channel" && ctx.id === expected.channel
                && (ctx.channelId == null || ctx.channelId === ctx.id) && valid(expected, ctx);
            removers.push(addMenu({ target: "channel", label, visible, async onPress(ctx) {
                if (pendingVoice || !visible(ctx)) return;
                pendingVoice = expected;
                // Wait for Discord to supply the next actual state. No optimistic toggle or retry.
                try { await voice(action); }
                catch {
                    if (pendingVoice !== expected) return;
                    pendingVoice = undefined;
                    if (visible(ctx)) toast("Discord n’a pas pu appliquer cette commande vocale.");
                }
            } }));
        }
        try {
            if (settings.voiceButtonsMute) control("toggleMute", expected.muted ? "Réactiver mon micro" : "Couper mon micro");
            if (settings.voiceButtonsDeafen) control("toggleDeafen", expected.deafened ? "Réactiver mon son" : "Couper mon son");
            if (settings.voiceButtonsChat) removers.push(addMenu({
                target: "user", label: "Ouvrir le MP du participant vocal",
                visible: ctx => Boolean(peer(expected, ctx)), onPress: ctx => { void openContact(expected, ctx); }
            }));
        } catch { toast("Impossible d’ajouter les commandes vocales."); }
    }

    function refresh() {
        roster?.refresh();
        if (!enabled()) call = undefined;
        mount();
    }

    function reset() { ready = undefined; call = undefined; mount(); }

    function observe(rows: unknown[], guild?: unknown) {
        if (!enabled() || !ready || foreground()?.currentUserId !== ready.account) return;
        const own = rows.map(object).filter(row => row?.user_id === ready?.account && row?.session_id === ready?.session);
        if (!own.length) return;
        const row = own.length === 1 ? own[0] : undefined;
        const guildId = row?.guild_id ?? guild;
        if (!isSnowflake(row?.channel_id) || !isSnowflake(guildId) || (guild != null && guildId !== guild)
            || typeof row.self_mute !== "boolean" || typeof row.self_deaf !== "boolean") {
            call = undefined;
        } else {
            call = { accountId: ready.account, guildId, channel: row.channel_id, muted: row.self_mute, deafened: row.self_deaf };
        }
        mount();
    }

    hook(gateway.ready, { after(payload, ok) {
        if (!active || ok !== true) return;
        reset();
        const row = object(payload);
        const account = object(row?.user)?.id;
        if (isSnowflake(account) && foreground()?.currentUserId === account && typeof row?.session_id === "string"
            && /^[!-~]{1,128}(?![\s\S])/u.test(row.session_id)) ready = { account, session: row.session_id };
    } });
    hook(gateway.voiceStateUpdate, { after(payload, ok) { if (ok === true) observe([payload]); } });
    for (const signal of [gateway.voiceStateUpdateBatch, gateway.guildCreate]) {
        if (signal == null) continue;
        hook(signal, { after(payload, ok) {
            if (ok !== true) return;
            const batch = object(payload);
            const rows = Array.isArray(payload) ? payload : batch?.voice_states;
            if (Array.isArray(rows) && rows.length <= 512) observe(rows, signal === gateway.guildCreate ? batch?.id : batch?.guild_id);
        } });
    }
    host.onAccountSwitch(reset);
    host.onUnload(() => { active = false; reset(); });
    refresh();
    return { title: "VoiceButtons", description: "Gère ton micro et ton son depuis le menu du vocal ou ouvre le MP d’un participant.", refresh };
}
