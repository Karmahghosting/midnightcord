/*
 * Midnightcord port of the MessageLogger plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { createMessageLoggerCache } from "./message-logger-cache.mts";
import { messageLoggerHistoryPage, type MessageLogEntry } from "./message-logger-page.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

type Scope = { accountId: string; guildId: string; channelId: string; };
type Place = { currentUserId: string | null; guildId?: string | null; channelId: string | null; };
type MessageEvent = {
    id?: unknown;
    ids?: unknown;
    channel_id?: unknown;
    guild_id?: unknown;
    author?: { id?: unknown; };
    edited_timestamp?: unknown;
};
type JournalEvent = { kind: "create" | "edit"; id: string; author: string; edited: string | null; }
    | { kind: "delete"; id: string; };
type Tracked = { author: string; text: string; edited: string | null; };
type Journal = {
    scope: Scope;
    until: number;
    tracked: Map<string, Tracked>;
    events: MessageLogEntry[];
    pending: JournalEvent[];
    processing: boolean;
};
type Context = Place & { reply(text: string): void; subcommand?: string[]; };
interface Host {
    settings: { define(schema: { messageLoggerEnabled: {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }; }): { readonly messageLoggerEnabled: boolean; }; };
    commands?: { register(command: {
        name: string; description: string; subcommands: { name: string; description: string; }[];
        execute(args: string, context: Context): void;
    }): void | (() => void); };
    gateway?: Partial<Record<"messageCreate" | "messageUpdate" | "messageDelete" | "messageDeleteBulk", unknown>>;
    hook?(signal: unknown, hooks: { after(payload: MessageEvent, ok: boolean): void; }): void;
    stores?: Parameters<typeof createMessageLoggerCache>[0];
    sleep?(milliseconds: number): Promise<void>;
    ui: {
        currentPlace?(): Place;
        openRevocablePage?(options: ReturnType<typeof messageLoggerHistoryPage>): { revoke(): void; };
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

function sameScope(left: Scope, right: Scope | undefined) {
    return left.accountId === right?.accountId && left.guildId === right.guildId && left.channelId === right.channelId;
}

function safeText(value: string) {
    const secrets = inspectSecretText(value);
    if (secrets === "tooLong" || secrets.length) return "[texte sensible masqué]";
    return value.replace(/[\p{Bidi_Control}\uD800-\uDFFF]/gu, "").slice(0, 4_000).replace(/[\uD800-\uDBFF]$/u, "");
}

export function registerMessageLogger(host: Host) {
    const { gateway, ui, commands, stores } = host;
    if (!gateway?.messageCreate || !gateway.messageUpdate || !gateway.messageDelete || !commands
        || typeof commands.register !== "function" || typeof stores?.sql !== "function"
        || typeof host.hook !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.sleep !== "function") return;
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const sleep = host.sleep.bind(host);
    const read = createMessageLoggerCache(stores);
    let account: string | null | undefined;
    let active = true;
    let journal: Journal | undefined;
    let consent: object | undefined;
    let page: { revoke(): void; } | undefined;
    let view = 0;
    const settings = host.settings.define({
        messageLoggerEnabled: { type: "switch", title: "Autoriser un journal local des messages", default: false, onChange: stop }
    });

    function selected(): Scope | undefined {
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
        if (Date.now() >= expected.until || !sameScope(expected.scope, selected())) {
            stop();
            return false;
        }
        return true;
    }

    function display(expected: Journal, position = 0) {
        if (!current(expected)) return;
        close();
        const generation = view;
        try {
            const navigate = (next: number) => {
                if (view === generation && current(expected)) display(expected, next);
            };
            const spec = messageLoggerHistoryPage(expected.events, position, navigate);
            spec.sections.push({ type: "buttons", buttons: [{ label: "Actualiser", onPress: () => navigate(0) }] });
            const shown = open(spec);
            if (view === generation && current(expected)) page = shown;
            else shown.revoke();
        } catch { }
    }

    async function start(scope: Scope) {
        if (journal && current(journal)) return display(journal);
        if (consent) return;
        const ticket = consent = {};
        try {
            const choice = await confirm({
                title, text: "Suivre les modifications et suppressions des nouveaux messages de ce salon pendant 30 minutes ? "
                    + "Le journal reste en mémoire et s’efface si tu quittes le salon, changes de compte ou arrêtes le plugin.",
                options: ["Démarrer pour ce salon", "Annuler"]
            });
            if (choice !== 0 || consent !== ticket || !sameScope(scope, selected())) return;
            const next: Journal = {
                scope, until: Date.now() + lifetime, tracked: new Map(), events: [], pending: [], processing: false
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

    async function consume(expected: Journal, event: JournalEvent) {
        const previous = expected.tracked.get(event.id);
        if (event.kind === "delete" && !previous) return;
        if (event.kind === "edit" && (previous?.author !== event.author
            || previous.edited === event.edited || (previous.edited && Date.parse(previous.edited) > Date.parse(event.edited ?? "")))) return;
        const witness = await read(expected.scope, event.id);
        if (!current(expected)) return;
        if (event.kind === "delete") {
            if (witness?.state !== "absent" || !previous) return;
            expected.tracked.delete(event.id);
            append(expected, { kind: "delete", messageId: event.id, timestamp: Date.now(), before: previous.text });
            return;
        }
        if (witness?.state !== "present" || witness.authorId !== event.author || witness.editedTimestamp !== event.edited) {
            if (event.kind === "edit") expected.tracked.delete(event.id);
            return;
        }
        const text = safeText(witness.content);
        if (event.kind === "create" && previous) return;
        expected.tracked.delete(event.id);
        expected.tracked.set(event.id, { author: event.author, text, edited: event.edited });
        if (expected.tracked.size > maxTracked) expected.tracked.delete(expected.tracked.keys().next().value!);
        if (event.kind === "edit" && previous && text !== previous.text) {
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

    function observe(kind: JournalEvent["kind"], message: MessageEvent, ok: boolean) {
        const expected = journal;
        if (!ok || !expected || !current(expected) || message?.channel_id !== expected.scope.channelId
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
    const removeCommand = commands.register({
        name: "midnightcord-journal", description: "Gérer le journal local du salon actif",
        subcommands: [
            { name: "demarrer", description: "Démarrer le journal du salon actif" },
            { name: "afficher", description: "Afficher le journal de ce salon" },
            { name: "effacer", description: "Arrêter et effacer le journal" }
        ],
        execute(_args, context) {
            const scope = selected();
            if (!scope || context.channelId !== scope.channelId
                || resolveSunbirdCommandAccount(ui, context) !== scope.accountId) return;
            switch (context.subcommand?.[0]) {
                case "demarrer": void start(scope); break;
                case "afficher":
                    if (journal && current(journal)) display(journal);
                    else context.reply("Démarre le journal pour ce salon.");
                    break;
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
    host.onUnload(() => { active = false; stop(); removeCommand?.(); });

    return {
        title, description: "Suit les modifications et suppressions observées dans le salon actif, après confirmation.",
        buttons: [{ label: "Ouvrir le journal", onPress() {
            const scope = selected();
            if (scope) void start(scope);
            else ui.toast?.("Active le journal puis ouvre un salon textuel de serveur.");
        } }]
    };
}
