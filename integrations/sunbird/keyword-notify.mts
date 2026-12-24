/* SPDX-License-Identifier: GPL-3.0-or-later */

import { createKeywordNotifyRuleEditor, type KeywordNotifyPageSection, keywordRuleEditorTitle } from "./keyword-notify-editor.mts";
import { keywordEmbedText, matchingKeywordText, parseKeywordRules, readableKeywordText } from "./keyword-notify-rules.mts";
import { isSnowflake } from "./portable-settings.mjs";
import type { AllowMessageAlert } from "./quiet-hours-alerts.mts";
import type { SuppressMentionAlert } from "./smart-ping-filters.mts";
import { hasVisibleMessageFlags } from "./uncompressed-images.mjs";

type Settings = { keywordNotifyEnabled: boolean; keywordNotifyRules: string; keywordNotifyIgnoreBots: boolean; keywordNotifyAmount: number; };
type SettingSpec = { title: string; onChange(): void; } & (
    { type: "switch"; default: boolean; } | { type: "text"; default: string; } | { type: "number"; default: number; }
);
type Incoming = { id?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Entry = { id: string; channelId: string; guildId?: string; author: string; snippet: string; };
type Row = { authorId?: unknown; author?: unknown; bot?: unknown; content?: unknown; embeds?: unknown; flags?: unknown; channelKind?: unknown; };
type Button = { label: string; onPress(): void; };

interface Host {
    settings: { define(schema: Record<keyof Settings, SettingSpec> & {
        keywordNotifyOpen?: { type: "button"; title: string; onPress(): void; };
    }): Settings; };
    gateway?: { messageCreate?: unknown; messageUpdate?: unknown; };
    on?(signal: unknown, handler: (message: Incoming) => void): void;
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    ui: {
        currentPlace?(): { currentUserId: string | null; };
        supportsRevocablePageInput?: true;
        notify?(options: { title: string; body: string; onPress(): void; }): () => void;
        openRevocablePage?(options: { title: string; sections: KeywordNotifyPageSection[]; }): { revoke(): void; };
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        toast?(message: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Alertes par mots-clés";
const pageSize = 5;
const maxInFlight = 5;
const maxNotifications = 4;
const maxHistory = 200;
const obfuscatedChannelFlag = 1 << 17;

const visibleMessage = `
WITH message AS (
    SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM messages WHERE k = ?1
), channel AS (
    SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM channels WHERE k = ?2
)
SELECT
    json_extract(channel.doc, '$.type') AS channelKind,
    CAST(json_extract(message.doc, '$.author.id') AS TEXT) AS authorId,
    substr(COALESCE(json_extract(message.doc, '$.author.global_name'), json_extract(message.doc, '$.author.username')), 1, 120) AS author,
    COALESCE(json_extract(message.doc, '$.author.bot'), 0) AS bot,
    substr(json_extract(message.doc, '$.content'), 1, 4097) AS content,
    substr(json_extract(message.doc, '$.embeds'), 1, 12289) AS embeds,
    json_extract(message.doc, '$.flags') AS flags
FROM message CROSS JOIN channel
WHERE CAST(json_extract(message.doc, '$.id') AS TEXT) = ?3 AND CAST(json_extract(message.doc, '$.channel_id') AS TEXT) = ?4
    AND CAST(json_extract(channel.doc, '$.id') AS TEXT) = ?4
    AND COALESCE(json_extract(message.doc, '$.type'), -1) IN (0, 19)
    AND COALESCE(json_type(message.doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(json_type(message.doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(json_type(message.doc, '$.flags'), 'integer') = 'integer'
    AND (json_type(channel.doc, '$.flags') IS NULL OR (json_type(channel.doc, '$.flags') = 'integer'
        AND json_extract(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(channel.doc, '$.flags') & ${obfuscatedChannelFlag}) = 0))
    AND ((?5 = '' AND json_extract(channel.doc, '$.type') IN (1, 3) AND json_extract(channel.doc, '$.guild_id') IS NULL)
        OR (?5 <> '' AND json_extract(channel.doc, '$.type') IN (0, 2, 5, 10, 11, 12, 13)
            AND (json_type(channel.doc, '$.guild_id') IS NULL OR CAST(json_extract(channel.doc, '$.guild_id') AS TEXT) = ?5)))
    AND (json_extract(message.doc, '$.guild_id') IS NULL OR CAST(json_extract(message.doc, '$.guild_id') AS TEXT) = ?5)
    AND EXISTS (SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))
        THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) END = ?6)
LIMIT 1`;

function historyLimit(value: unknown) {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= maxHistory ? value : 50;
}

function readEntry(value: unknown): Entry | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const { id, channelId, guildId, author, snippet } = value as Record<string, unknown>;
    if (!isSnowflake(id) || !isSnowflake(channelId) || (guildId !== undefined && !isSnowflake(guildId))) return;
    const clean = readableKeywordText(snippet, 241);
    if (!clean) return;
    return { id, channelId, guildId, author: readableKeywordText(author, 121) || "Utilisateur Discord", snippet: clean };
}

export function registerKeywordNotify(host: Host, defaults: { enabled?: boolean; amountToKeep?: number; ignoreBots?: boolean; } = {},
    allowAlert?: AllowMessageAlert, suppressMention?: SuppressMentionAlert) {
    const { gateway, stores, storage, ui } = host;
    if (!gateway?.messageCreate || typeof host.on !== "function" || typeof stores?.sql !== "function"
        || typeof storage?.get !== "function" || typeof storage.set !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.notify !== "function" || typeof ui.openRevocablePage !== "function" || typeof ui.showSheet !== "function"
        || typeof ui.copy !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const sql = stores.sql.bind(stores);
    const historyStore = storage;
    const open = ui.openRevocablePage.bind(ui);
    const show = ui.showSheet.bind(ui);
    const notify = ui.notify.bind(ui);
    const copy = ui.copy.bind(ui);
    const notices = new Map<string, () => void>();
    const pending = new Map<string, object>();
    let active = true;
    let generation = 0;
    let expectedAccount: string | undefined;
    let page: { revoke(): void; } | undefined;
    let ruleSource: string | undefined;
    let ruleIgnoreBots: boolean | undefined;
    let config: ReturnType<typeof parseKeywordRules> = { rules: [], rejected: 0 };
    let editor: ReturnType<typeof createKeywordNotifyRuleEditor> | undefined;
    const manageRules = { type: "button" as const, title: keywordRuleEditorTitle, onPress: openRuleEditor };
    const canEdit = ui.supportsRevocablePageInput === true;

    const settings = host.settings.define({
        keywordNotifyEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: invalidate },
        keywordNotifyRules: { type: "text", title: "Règles de mots-clés au format JSON", default: "[]", onChange: invalidate },
        keywordNotifyIgnoreBots: { type: "switch", title: "Ignorer les bots par défaut", default: defaults.ignoreBots !== false, onChange: invalidate },
        keywordNotifyAmount: { type: "number", title: "Nombre maximum d’alertes conservées", default: historyLimit(defaults.amountToKeep), onChange: invalidate },
        ...(canEdit && { keywordNotifyOpen: manageRules })
    });
    if (canEdit) editor = createKeywordNotifyRuleEditor(settings, open, foreground, status, invalidate);

    function openRuleEditor() {
        const account = foreground();
        if (!account) return status(settings.keywordNotifyEnabled !== true
            ? "Active les alertes par mots-clés dans les réglages Midnightcord." : "Compte Discord actif indisponible.");
        closePage();
        editor?.open(account);
    }

    function foreground() {
        if (!active || settings.keywordNotifyEnabled !== true) return;
        try {
            const id = ui.currentPlace?.().currentUserId;
            if (isSnowflake(id) && (expectedAccount === undefined || id === expectedAccount)) return id;
        } catch { }
    }

    function rules() {
        const { keywordNotifyRules: source, keywordNotifyIgnoreBots: ignoreBots } = settings;
        if (source !== ruleSource || ignoreBots !== ruleIgnoreBots) {
            ruleSource = source;
            ruleIgnoreBots = ignoreBots;
            config = parseKeywordRules(source, ignoreBots !== false);
        }
        return config;
    }

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function dismiss(id: string) {
        const cancel = notices.get(id);
        notices.delete(id);
        try { cancel?.(); } catch { }
    }

    function invalidate() {
        generation++;
        pending.clear();
        closePage();
        editor?.close();
        for (const id of notices.keys()) dismiss(id);
    }

    function status(text: string) { try { ui.toast?.(text); } catch { } }
    const historyKey = (account: string) => "midnightcord.keywordNotify.history.v1." + account;
    function history(account: string) {
        const items = historyStore.get(historyKey(account));
        if (!Array.isArray(items) || items.length > maxHistory) return [];
        return items.slice(0, historyLimit(settings.keywordNotifyAmount)).flatMap(value => {
            const row = readEntry(value);
            return row ? [row] : [];
        });
    }

    async function receive(event: Incoming) {
        const { id, channel_id: channelId, guild_id: guildId } = event ?? {};
        if (!isSnowflake(id) || !isSnowflake(channelId) || (guildId != null && !isSnowflake(guildId))
            || pending.has(id) || pending.size >= maxInFlight) return;
        const account = foreground();
        if (!account || !rules().rules.length) return;
        const started = generation;
        const token = {};
        const current = () => generation === started && foreground() === account;
        const paddedChannel = channelId.padStart(20, "0");
        const storageChannel = (guildId ?? "0").padStart(20, "0") + ":" + paddedChannel;
        pending.set(id, token);
        try {
            const [row] = await sql<Row>(visibleMessage, paddedChannel + ":" + id.padStart(20, "0"), storageChannel, id, channelId, guildId ?? "", account);
            if (!current() || !row || !isSnowflake(row.authorId) || row.authorId === account
                || (row.flags != null && (typeof row.flags !== "number" || !hasVisibleMessageFlags(row.flags)))) return;
            const matched = matchingKeywordText(rules().rules, {
                authorId: row.authorId, channelId, guildId: guildId ?? undefined, bot: row.bot === 1 || row.bot === true
            }, [readableKeywordText(row.content), ...keywordEmbedText(row.embeds)]);
            if (!matched) return;
            const previous = history(account);
            if (previous.some(item => item.id === id)) return;
            const author = readableKeywordText(row.author, 120) || "Utilisateur Discord";
            let snippet = "";
            for (const character of matched.replace(/\s+/gu, " ")) {
                if (snippet.length + character.length > 240) break;
                snippet += character;
            }
            historyStore.set(historyKey(account), [{ id, channelId, guildId: guildId ?? undefined, author, snippet }, ...previous]
                .slice(0, historyLimit(settings.keywordNotifyAmount)));
            if (suppressMention && (await suppressMention({ accountId: account, channelId, guildId: guildId ?? null }, id, row.authorId, row.channelKind) || !current())) return;
            if (allowAlert?.(account, row.authorId, id) === false) return;
            const dismissNotification = notify({
                title, body: "Un message reçu correspond à tes règles.",
                onPress() {
                    if (!notices.has(id) || !current()) return;
                    dismiss(id);
                    showHistory(account, id);
                }
            });
            notices.set(id, dismissNotification);
            if (notices.size > maxNotifications) dismiss(notices.keys().next().value!);
        } catch { }
        finally { if (pending.get(id) === token) pending.delete(id); }
    }

    function showHistory(account: string, selected?: string, offset = 0) {
        if (foreground() !== account) return;
        editor?.close();
        closePage();
        try {
            const items = history(account);
            const selectedIndex = selected ? items.findIndex(item => item.id === selected) : -1;
            const index = selectedIndex < 0 ? Math.min(offset, Math.max(0, Math.ceil(items.length / pageSize) - 1)) : Math.floor(selectedIndex / pageSize);
            const sections: KeywordNotifyPageSection[] = [];
            const started = generation;
            const body = rules().rejected ? "Certaines règles sont invalides." : "Historique conservé sur cet appareil.";
            sections.push({ type: "text", text: items.length ? body : body + "\nAucun message enregistré." });
            const stillOpen = () => page === opened && generation === started && foreground() === account;
            for (const entry of items.slice(index * pageSize, (index + 1) * pageSize)) {
                sections.push({ type: "text", text: entry.author + "\n" + entry.snippet });
                sections.push({
                    type: "buttons", buttons: [{ label: "Copier le lien", onPress() {
                        if (!stillOpen() || !history(account).some(row => row.id === entry.id)) return;
                        copy("https://discord.com/channels/" + (entry.guildId ?? "@me") + "/" + entry.channelId + "/" + entry.id);
                        status("Lien du message copié.");
                    } }]
                });
            }
            const controls: Button[] = [];
            if (index > 0) controls.push({ label: "Plus récent", onPress() { if (stillOpen()) showHistory(account, undefined, index - 1); } });
            if (items.length > (index + 1) * pageSize) {
                controls.push({ label: "Plus ancien", onPress() { if (stillOpen()) showHistory(account, undefined, index + 1); } });
            }
            if (items.length) controls.push({ label: "Effacer l’historique", onPress() { if (stillOpen()) void erase(); } });
            if (controls.length) sections.push({ type: "buttons", buttons: controls });
            const opened = open({ title, sections });
            page = opened;

            async function erase() {
                try {
                    const chosen = await show({ title, text: "Supprimer les alertes enregistrées sur cet appareil ?", options: ["Effacer", "Annuler"] });
                    if (chosen === 0 && stillOpen()) {
                        historyStore.set(historyKey(account), []);
                        invalidate();
                        showHistory(account);
                    }
                } catch { if (stillOpen()) status("Impossible d’effacer les alertes locales."); }
            }
        } catch { status("Impossible d’ouvrir les alertes locales."); }
    }

    host.onAccountSwitch(id => { expectedAccount = id; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); });
    try {
        host.on(gateway.messageCreate, message => { void receive(message); });
        if (gateway.messageUpdate) host.on(gateway.messageUpdate, message => { void receive(message); });
    } catch { active = false; invalidate(); return; }

    return {
        title,
        description: "Détecte les mots-clés et expressions des messages visibles dans le compte actif.",
        buttons: [
            { label: "Voir les alertes par mots-clés", onPress() { const account = foreground(); if (account) showHistory(account); } },
            ...(canEdit ? [{ label: keywordRuleEditorTitle, onPress: openRuleEditor }] : [])
        ]
    };
}
