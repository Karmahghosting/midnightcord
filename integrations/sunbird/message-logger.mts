/*
 * Midnightcord port of the MessageLogger plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { messageLogCacheRetryMs, sameLogScope, verifyMessageLogScope, type MessageLogScope } from "./message-log-cache-scope.mts";
import { createMessageLoggerCache } from "./message-logger-cache.mts";
import {
    filteredMessageLoggerHistoryPage, messageLoggerMaxQueryLength, messageLoggerRedactedText, normalizeMessageLoggerQuery,
    type MessageLogEntry, type MessageLoggerHistoryFilter, type MessageLogSection
} from "./message-logger-page.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

type Place = { currentUserId: string | null; guildId?: string | null; channelId: string | null; };
type MessageEvent = {
    id?: unknown;
    ids?: unknown;
    channel_id?: unknown;
    guild_id?: unknown;
    author?: { id?: unknown; };
    edited_timestamp?: unknown;
};
type GatewayEventKind = "create" | "edit" | "delete";
type JournalEvent = { kind: "create" | "edit"; id: string; author: string; edited: string | null; }
    | { kind: "watch"; id: string; author: string; }
    | { kind: "delete"; id: string; };
type Tracked = { author: string; text: string; edited: string | null; };
type Journal = {
    scope: MessageLogScope;
    until: number;
    tracked: Map<string, Tracked>;
    events: MessageLogEntry[];
    pending: JournalEvent[];
    processing: boolean;
    revision: number;
};
type Context = Place & { reply(text: string): void; subcommand?: string[]; options?: Record<string, unknown>; };
type MessageContext = Place & { messageId: string; message?: MessageEvent & { type?: number; flags?: number; webhook_id?: string | null; }; };
type CommandOption = { name: string; description: string; type: "text"; maxLength: number; choices?: { name: string; value: string; }[]; };
type HistoryView = { filter: MessageLoggerHistoryFilter; messageId?: string; };
type LoggerPreferences = Partial<Record<
    "enabled" | "logDeletes" | "logEdits" | "ignoreSelf" | "ignoreSelfEdits" | "showEditDiffs" | "separatedDiffs", boolean
>>;
type SettingKey = "messageLoggerEnabled" | "messageLoggerLogDeletes" | "messageLoggerLogEdits"
    | "messageLoggerIgnoreSelf" | "messageLoggerIgnoreSelfEdits" | "messageLoggerShowEditDiffs" | "messageLoggerSeparatedDiffs";
type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
type SettingButton = { type: "button"; title: string; onPress(): void; };
type HistoryPage = {
    title: string;
    sections: (MessageLogSection | { type: "input"; label: string; maxLength: number; onSubmit(text: string): void; })[];
};
interface Host {
    settings: { define(schema: Record<SettingKey, Switch> & Record<"messageLoggerOpen" | "messageLoggerClear", SettingButton>):
        Readonly<Record<SettingKey, boolean>>; };
    commands?: { register(command: {
        name: string; description: string; subcommands: { name: string; description: string; options?: CommandOption[]; }[];
        execute(args: string, context: Context): void;
    }): void | (() => void); };
    gateway?: Partial<Record<"messageCreate" | "messageUpdate" | "messageDelete" | "messageDeleteBulk", unknown>>;
    hook?(signal: unknown, hooks: { after(payload: MessageEvent, ok: boolean): void; }): void;
    stores?: Parameters<typeof createMessageLoggerCache>[0];
    sleep?(milliseconds: number): Promise<void>;
    ui: {
        currentPlace?(): Place;
        openRevocablePage?(options: HistoryPage): { revoke(): void; };
        addMessageAction?(options: {
            label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void;
        }): void | (() => void);
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Journal des messages";
const lifetime = 30 * 60_000;
const maxTracked = 128;
const maxEntries = 80;
const maxPending = 64;
const maxBatch = 100;
const eventFilters = [
    { name: "Tout", value: "all" },
    { name: "Modifications", value: "edit" },
    { name: "Suppressions", value: "delete" }
] as const;
const defaultView: HistoryView = { filter: { kind: "all" } };

function safeText(value: string) {
    const secrets = inspectSecretText(value);
    if (secrets === "tooLong" || secrets.length) return messageLoggerRedactedText;
    return value.replace(/[\p{Bidi_Control}\uD800-\uDFFF]/gu, "").slice(0, 4_000).replace(/[\uD800-\uDBFF]$/u, "");
}

export function registerMessageLogger(host: Host, preferences: LoggerPreferences = {}) {
    const { gateway, ui, commands, stores } = host;
    if (!gateway?.messageCreate || !gateway.messageUpdate || !gateway.messageDelete || !commands
        || typeof commands.register !== "function" || typeof stores?.sql !== "function"
        || typeof host.hook !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.sleep !== "function") return;
    const cache = stores;
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const sleep = host.sleep.bind(host);
    const read = createMessageLoggerCache(cache);
    let account: string | null | undefined;
    let active = true;
    let journal: Journal | undefined;
    let consent: object | undefined;
    let page: { revoke(): void; } | undefined;
    let view = 0;
    const settings = host.settings.define({
        messageLoggerEnabled: {
            type: "switch", title: "Autoriser un journal local des messages", default: preferences.enabled === true, onChange: stop
        },
        messageLoggerLogEdits: { type: "switch", title: "Consigner les modifications", default: preferences.logEdits !== false },
        messageLoggerLogDeletes: { type: "switch", title: "Consigner les suppressions", default: preferences.logDeletes !== false },
        messageLoggerIgnoreSelf: { type: "switch", title: "Ignorer mes messages", default: preferences.ignoreSelf === true },
        messageLoggerIgnoreSelfEdits: { type: "switch", title: "Ignorer mes propres modifications", default: preferences.ignoreSelfEdits === true },
        messageLoggerShowEditDiffs: {
            type: "switch", title: "Mettre en évidence le texte ajouté et retiré", default: preferences.showEditDiffs === true, onChange: close
        },
        messageLoggerSeparatedDiffs: {
            type: "switch", title: "Séparer les ajouts et les retraits", default: preferences.separatedDiffs === true, onChange: close
        },
        messageLoggerOpen: { type: "button", title: "Ouvrir le journal des messages", onPress: openJournal },
        messageLoggerClear: {
            type: "button", title: "Arrêter et effacer le journal des messages", onPress() {
                stop();
                ui.toast?.("Journal des messages effacé.");
            }
        }
    });

    function selected(): MessageLogScope | undefined {
        if (!active || !settings.messageLoggerEnabled) return;
        try {
            const place = getPlace();
            const { currentUserId, channelId, guildId } = place;
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (account === undefined || account === currentUserId)) return { accountId: currentUserId, channelId, guildId };
        } catch { }
    }

    function close() {
        view++;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function stop() {
        consent = undefined;
        const previous = journal;
        journal = undefined;
        if (previous) {
            previous.tracked.clear();
            previous.pending.length = 0;
            previous.events.length = 0;
        }
        close();
    }

    function current(expected: Journal) {
        if (journal !== expected) return false;
        if (Date.now() >= expected.until || !sameLogScope(expected.scope, selected())) {
            stop();
            return false;
        }
        return true;
    }

    function display(expected: Journal, position = 0, selection = defaultView) {
        if (!current(expected)) return;
        close();
        const generation = view;
        try {
            const isCurrent = () => view === generation && current(expected);
            const navigate = (next: number) => {
                if (isCurrent()) display(expected, next, selection);
            };
            const entries = selection.messageId ? expected.events.filter(entry => entry.messageId === selection.messageId) : expected.events;
            const rendered = filteredMessageLoggerHistoryPage(entries, selection.filter, position, navigate, {
                showEditDiffs: settings.messageLoggerShowEditDiffs,
                separatedDiffs: settings.messageLoggerSeparatedDiffs
            });
            const spec: HistoryPage = { ...rendered };
            spec.sections.push({
                type: "input", label: "Rechercher dans le journal", maxLength: messageLoggerMaxQueryLength,
                onSubmit(value) {
                    if (!isCurrent()) return;
                    const query = normalizeMessageLoggerQuery(value);
                    if (query === undefined) { ui.toast?.("Ce filtre est indisponible."); return; }
                    display(expected, 0, { ...selection, filter: { ...selection.filter, query } });
                }
            });
            if (!selection.messageId) {
                spec.sections.push({ type: "buttons", buttons: eventFilters.map(({ name, value }) => ({
                    label: name, onPress() {
                        if (isCurrent()) display(expected, 0, { filter: { ...selection.filter, kind: value } });
                    }
                })) });
            }
            const controls = [{ label: "Actualiser", onPress: () => navigate(0) }];
            if (selection.filter.query) controls.push({ label: "Effacer la recherche", onPress() {
                if (isCurrent()) display(expected, 0, { ...selection, filter: { kind: selection.filter.kind } });
            } });
            spec.sections.push({ type: "buttons", buttons: controls });
            const shown = open(spec);
            if (view === generation && current(expected)) page = shown;
            else shown.revoke();
        } catch { }
    }

    function openJournal() {
        const scope = selected();
        if (scope) void start(scope);
        else ui.toast?.("Active le journal puis ouvre un salon textuel de serveur.");
    }

    async function start(scope: MessageLogScope) {
        if (journal && current(journal)) return display(journal);
        if (consent) return;
        const ticket = consent = {};
        const stillSelected = () => consent === ticket && sameLogScope(scope, selected());
        try {
            if (!await verifyMessageLogScope(cache, scope)) {
                if (stillSelected()) ui.toast?.("Le journal est disponible dans les salons textuels de serveur pris en charge.");
                return;
            }
            if (!stillSelected()) return;
            const choice = await confirm({
                title, text: "Suivre les modifications et suppressions des nouveaux messages de ce salon pendant 30 minutes ? "
                    + "Le journal reste en mémoire et s’efface si tu quittes le salon, changes de compte ou arrêtes le plugin.",
                options: ["Démarrer pour ce salon", "Annuler"]
            });
            if (choice !== 0 || !stillSelected()) return;
            const next: Journal = {
                scope, until: Date.now() + lifetime, tracked: new Map(), events: [], pending: [], processing: false, revision: 0
            };
            journal = next;
            const monitor = async () => {
                while (current(next)) {
                    try { await sleep(Math.min(1_000, Math.max(1, next.until - Date.now()))); }
                    catch { if (journal === next) stop(); return; }
                }
            };
            void monitor();
            display(next);
        } catch { }
        finally { if (consent === ticket) consent = undefined; }
    }

    function ignoresAuthor(expected: Journal, author: string) {
        return settings.messageLoggerIgnoreSelf && author === expected.scope.accountId;
    }

    async function consume(expected: Journal, event: JournalEvent) {
        const previous = expected.tracked.get(event.id);
        const author = event.kind === "delete" ? previous?.author : event.author;
        if (author && ignoresAuthor(expected, author)) {
            expected.tracked.delete(event.id);
            return;
        }
        if (event.kind === "delete" && !previous) return;
        if ((event.kind === "watch" || event.kind === "create") && previous) return;
        if (event.kind === "edit" && (previous?.author !== event.author
            || previous.edited === event.edited || (previous.edited && Date.parse(previous.edited) > Date.parse(event.edited ?? "")))) return;
        const revision = expected.revision;
        const activeRead = () => current(expected) && expected.revision === revision;
        let witness = await read(expected.scope, event.id);
        if (!activeRead()) return;

        // The gateway callback can precede the cache commit. Retry only an absent row or the verified old version.
        const oldVersion = witness?.state === "present" && witness.authorId === author
            && (event.kind === "delete" || (event.kind === "edit" && witness.editedTimestamp === previous?.edited));
        if (oldVersion || (event.kind !== "delete" && witness?.state === "absent")) {
            await sleep(messageLogCacheRetryMs);
            if (!activeRead()) return;
            witness = await read(expected.scope, event.id);
            if (!activeRead()) return;
        }
        if (author && ignoresAuthor(expected, author)) {
            expected.tracked.delete(event.id);
            return;
        }
        if (event.kind === "delete") {
            if (witness?.state !== "absent" || !previous) return;
            expected.tracked.delete(event.id);
            if (settings.messageLoggerLogDeletes) {
                append(expected, { kind: "delete", messageId: event.id, timestamp: Date.now(), before: previous.text });
            }
            return;
        }
        if (witness?.state !== "present" || witness.authorId !== event.author
            || (event.kind !== "watch" && witness.editedTimestamp !== event.edited)) {
            if (event.kind === "edit") expected.tracked.delete(event.id);
            return;
        }
        const text = safeText(witness.content);
        expected.tracked.delete(event.id);
        expected.tracked.set(event.id, { author: event.author, text, edited: witness.editedTimestamp });
        if (expected.tracked.size > maxTracked) expected.tracked.delete(expected.tracked.keys().next().value!);
        if (event.kind === "watch") ui.toast?.("Ce message est suivi pendant la session du journal.");
        if (event.kind === "edit" && previous && text !== previous.text && settings.messageLoggerLogEdits
            && (!settings.messageLoggerIgnoreSelfEdits || event.author !== expected.scope.accountId)) {
            append(expected, { kind: "edit", messageId: event.id, timestamp: Date.now(), before: previous.text, after: text });
        }
    }

    function append(expected: Journal, entry: MessageLogEntry) {
        expected.events.unshift(entry);
        if (expected.events.length > maxEntries) expected.events.pop();
    }

    async function drain(expected: Journal) {
        if (expected.processing) return;
        expected.processing = true;
        try {
            while (current(expected)) {
                const event = expected.pending.shift();
                if (!event) return;
                try { await consume(expected, event); } catch { }
            }
        } finally { expected.processing = false; }
    }

    function observe(kind: GatewayEventKind, message: MessageEvent, ok: boolean) {
        const expected = journal;
        if (ok !== true || !expected || !current(expected) || message?.channel_id !== expected.scope.channelId
            || message.guild_id !== expected.scope.guildId) return;
        if (kind === "delete") {
            const ids = Array.isArray(message.ids) ? message.ids : [message.id];
            if (ids.length > maxBatch) return;
            for (const id of new Set(ids)) {
                if (expected.pending.length >= maxPending) break;
                if (isSnowflake(id)) expected.pending.push({ kind, id });
            }
        } else {
            const id = message.id;
            const author = message.author?.id;
            const edited = message.edited_timestamp ?? null;
            if (!isSnowflake(id) || !isSnowflake(author) || expected.pending.length >= maxPending
                || (kind === "edit" && (typeof edited !== "string" || edited.length > 40 || !Number.isFinite(Date.parse(edited))))
                || (kind === "create" && edited !== null)) return;
            expected.pending.push({ kind, id, author, edited: kind === "edit" ? edited as string : null });
        }
        void drain(expected);
    }

    try {
        host.hook(gateway.messageCreate, { after(message, ok) { observe("create", message, ok); } });
        host.hook(gateway.messageUpdate, { after(message, ok) { observe("edit", message, ok); } });
        host.hook(gateway.messageDelete, { after(message, ok) { observe("delete", message, ok); } });
        if (gateway.messageDeleteBulk) host.hook(gateway.messageDeleteBulk, { after(message, ok) { observe("delete", message, ok); } });
    } catch { return; }
    function messageInScope(context: MessageContext) {
        const expected = journal;
        if (!expected || !current(expected)) return;
        const { messageId, message, channelId, guildId } = context;
        const { scope } = expected;
        if (!isSnowflake(messageId) || message?.id !== messageId || channelId !== scope.channelId
            || message.channel_id !== scope.channelId || (guildId != null && guildId !== scope.guildId)
            || (message.guild_id != null && message.guild_id !== scope.guildId)
            || resolveSunbirdCommandAccount(ui, context) !== scope.accountId
            || (message.type !== 0 && message.type !== 19) || !isSnowflake(message.author?.id)
            || message.webhook_id != null || !hasVisibleMessageFlags(message.flags)
            || ignoresAuthor(expected, message.author.id)) return;
        return { expected, messageId, author: message.author.id };
    }

    function hasHistory(expected: Journal, id: string) {
        return expected.events.some(entry => entry.messageId === id);
    }

    const messageActions = [
        ui.addMessageAction?.({
            label: "Suivre ce message dans le journal",
            visible(context) {
                const found = messageInScope(context);
                return Boolean(found && !found.expected.tracked.has(found.messageId));
            },
            onPress(context) {
                const found = messageInScope(context);
                if (!found || found.expected.pending.length >= maxPending) return;
                const { expected, messageId, author } = found;
                expected.pending.push({ kind: "watch", id: messageId, author });
                void drain(expected);
            }
        }),
        ui.addMessageAction?.({
            label: "Historique de ce message",
            visible(context) {
                const found = messageInScope(context);
                return Boolean(found && hasHistory(found.expected, found.messageId));
            },
            onPress(context) {
                const found = messageInScope(context);
                if (found && hasHistory(found.expected, found.messageId)) {
                    display(found.expected, 0, { filter: { kind: "all" }, messageId: found.messageId });
                }
            }
        }),
        ui.addMessageAction?.({
            label: "Effacer l’historique de ce message",
            visible(context) {
                const found = messageInScope(context);
                return Boolean(found && hasHistory(found.expected, found.messageId));
            },
            onPress(context) {
                const found = messageInScope(context);
                if (!found || !hasHistory(found.expected, found.messageId)) return;
                const { expected, messageId } = found;
                expected.revision++;
                expected.events = expected.events.filter(entry => entry.messageId !== messageId);
                expected.pending = expected.pending.filter(event => event.id !== messageId);
                expected.tracked.delete(messageId);
                close();
                ui.toast?.("Historique de ce message effacé.");
            }
        })
    ];

    const removeCommand = commands.register({
        name: "midnightcord-journal", description: "Gérer le journal local du salon actif",
        subcommands: [
            { name: "demarrer", description: "Démarrer le journal du salon actif" },
            { name: "afficher", description: "Afficher le journal de ce salon", options: [
                { name: "type", description: "Afficher un type d’événement", type: "text", maxLength: 6, choices: [...eventFilters] },
                { name: "recherche", description: "Chercher dans le texte du journal", type: "text", maxLength: messageLoggerMaxQueryLength }
            ] },
            { name: "effacer", description: "Arrêter et effacer le journal" }
        ],
        execute(_args, context) {
            const scope = selected();
            if (!scope || context.channelId !== scope.channelId
                || resolveSunbirdCommandAccount(ui, context) !== scope.accountId) return;
            switch (context.subcommand?.[0]) {
                case "demarrer": void start(scope); break;
                case "afficher": {
                    if (!journal || !current(journal)) { context.reply("Démarre le journal pour ce salon."); break; }
                    const kind = context.options?.type ?? "all";
                    const query = normalizeMessageLoggerQuery(context.options?.recherche ?? "");
                    if ((kind !== "all" && kind !== "edit" && kind !== "delete") || query === undefined) {
                        context.reply("Ce filtre est indisponible.");
                        break;
                    }
                    display(journal, 0, { filter: { kind, query } });
                    break;
                }
                case "effacer":
                    stop();
                    context.reply("Journal effacé.");
                    break;
            }
        }
    });
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        stop();
    });
    host.onUnload(() => {
        active = false;
        stop();
        for (const remove of messageActions) remove?.();
        removeCommand?.();
    });

    return {
        title, description: "Suit les modifications et suppressions observées dans le salon actif, après confirmation.",
        buttons: [{ label: "Ouvrir le journal", onPress: openJournal }]
    };
}
