/* Midnightcord port of the EventLogs direct-mention journal. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Scope = { accountId: string; guildId: string; channelId: string; };
type Place = { currentUserId: string | null; guildId?: string | null; channelId: string | null; };
type Incoming = { id?: unknown; guild_id?: unknown; channel_id?: unknown; author?: { id?: unknown; }; mentions?: unknown; };
type Context = Place & { reply(text: string): void; subcommand?: string[]; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type Entry = { id: string; receivedAt: number; };
type Session = { scope: Scope; expiresAt: number; pending: Set<string>; entries: Map<string, Entry>; };

interface Host {
    settings: { define(schema: { eventLogsMentionsEnabled: {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }; }): { readonly eventLogsMentionsEnabled: boolean; }; };
    commands?: { register(command: {
        name: string; description: string; subcommands: { name: string; description: string; }[];
        execute(args: string, context: Context): void;
    }): void | (() => void); };
    gateway?: { messageCreate?: unknown; };
    hook?(signal: unknown, hooks: { after(payload: Incoming, ok: boolean): void; }): void;
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    sleep?(milliseconds: number): Promise<void>;
    ui: {
        currentPlace?(): Place;
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Journal des mentions";
const durationMs = 30 * 60_000;
const maxEntries = 80;
const maxPending = 8;
const pageSize = 3;
const maxCacheDocumentBytes = 256 * 1024;
const hiddenChannel = 1 << 17;
const hiddenMessage = (1 << 6) | (1 << 7) | (1 << 14) | (1 << 15);

const document = `CASE WHEN LENGTH(CAST(v AS BLOB)) <= ${maxCacheDocumentBytes}
    AND JSON_VALID(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END`;
const cacheScope = `WITH owner AS (
    SELECT ${document} AS doc FROM meta WHERE k = 'me'
), channel AS (
    SELECT ${document} AS doc FROM channels WHERE k = ?2
), scope AS (
    SELECT 1 FROM owner CROSS JOIN channel
    WHERE CAST(JSON_EXTRACT(owner.doc, '$.id') AS TEXT) = ?1
        AND CAST(JSON_EXTRACT(channel.doc, '$.id') AS TEXT) = ?3
        AND (JSON_EXTRACT(channel.doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(channel.doc, '$.guild_id') AS TEXT) = ?4)
        AND JSON_TYPE(channel.doc, '$.type') = 'integer' AND JSON_EXTRACT(channel.doc, '$.type') = 0
        AND COALESCE(JSON_TYPE(channel.doc, '$.nsfw'), 'false') = 'false'
        AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & ${hiddenChannel}) = 0))
)`;

// The host's cache returns a match marker only. Event payload text is never consulted.
const verifiedChannel = cacheScope + "\nSELECT 'verified' AS result FROM scope LIMIT 1";
const verifiedMention = cacheScope + `, message AS (
    SELECT ${document} AS doc FROM messages WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
)
SELECT 'verified' AS result FROM message
WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?6
    AND CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = ?3
    AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?4)
    AND (CASE WHEN ?7 <> '' THEN CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) = ?7
        ELSE CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) <> ?1 END)
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${hiddenMessage}) = 0))
    AND EXISTS (
        SELECT 1 FROM JSON_EACH(CASE WHEN JSON_TYPE(doc, '$.mentions') = 'array'
            AND JSON_ARRAY_LENGTH(doc, '$.mentions') BETWEEN 1 AND 100 THEN JSON_EXTRACT(doc, '$.mentions') END) AS recipient
        WHERE CAST(JSON_EXTRACT(CASE WHEN recipient.type = 'object' THEN recipient.value END, '$.id') AS TEXT) = ?1
    )
LIMIT 1`;

function key(left: string, right: string) {
    return left.padStart(20, "0") + ":" + right.padStart(20, "0");
}

function sameScope(left: Scope, right: Scope | undefined) {
    return left.accountId === right?.accountId && left.guildId === right.guildId && left.channelId === right.channelId;
}

export function registerEventLogsMentions(host: Host) {
    const { gateway, ui, commands, stores } = host;
    if (!gateway?.messageCreate || typeof host.hook !== "function" || typeof stores?.sql !== "function"
        || typeof commands?.register !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const copy = ui.copy.bind(ui);
    const sql = stores.sql.bind(stores);
    const sleep = host.sleep.bind(host);
    let account: string | null | undefined;
    let active = true;
    let session: Session | undefined;
    let consent: object | undefined;
    let page: Page | undefined;
    let copyInFlight: object | undefined;
    let view = 0;
    const settings = host.settings.define({
        eventLogsMentionsEnabled: { type: "switch", title: "Autoriser un journal local des mentions", default: false, onChange: stop }
    });

    function selected(): Scope | undefined {
        if (!active || settings.eventLogsMentionsEnabled !== true) return;
        try {
            const { currentUserId, channelId, guildId } = getPlace();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (account === undefined || account === currentUserId)) return { accountId: currentUserId, channelId, guildId };
        } catch { }
    }

    function close() {
        view++;
        copyInFlight = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function stop() {
        consent = undefined;
        const previous = session;
        session = undefined;
        previous?.entries.clear();
        previous?.pending.clear();
        close();
    }

    function current(expected: Session) {
        if (session !== expected) return false;
        if (Date.now() >= expected.expiresAt || !sameScope(expected.scope, selected())) {
            stop();
            return false;
        }
        return true;
    }

    async function verify({ accountId, guildId, channelId }: Scope, id?: string, authorId = "") {
        try {
            const args = [accountId, key(guildId, channelId), channelId, guildId];
            if (id !== undefined) args.push(key(channelId, id), id, authorId);
            const rows = await sql<{ result?: unknown; }>(id === undefined ? verifiedChannel : verifiedMention, ...args);
            return rows.length === 1 && rows[0].result === "verified";
        } catch {
            return false;
        }
    }

    async function watch(expected: Session) {
        try {
            while (current(expected)) await sleep(Math.min(1_000, Math.max(1, expected.expiresAt - Date.now())));
        } catch {
            if (session === expected) stop();
        }
    }

    async function acquire(scope: Scope) {
        if (session && current(session)) return display(session);
        if (consent) return;
        const ticket = consent = {};
        const stillSelected = () => consent === ticket && sameScope(scope, selected());
        try {
            if (!await verify(scope) || !stillSelected()) return;
            const choice = await confirm({
                title, text: "Garder les liens des mentions directes de ce salon pendant 30 minutes ? "
                    + "Le journal reste en mémoire et s’efface si tu quittes le salon, changes de compte ou arrêtes le plugin.",
                options: ["Démarrer pour ce salon", "Annuler"]
            });
            if (choice !== 0 || !stillSelected()) return;
            const next: Session = { scope, expiresAt: Date.now() + durationMs, entries: new Map(), pending: new Set() };
            session = next;
            void watch(next);
            display(next);
        } catch { }
        finally { if (consent === ticket) consent = undefined; }
    }

    async function record(expected: Session, id: string, authorId: string) {
        const receivedAt = Date.now();
        expected.pending.add(id);
        try {
            if (!await verify(expected.scope, id, authorId) || !current(expected)) return;
            expected.entries.set(id, { id, receivedAt });
            if (expected.entries.size > maxEntries) expected.entries.delete(expected.entries.keys().next().value!);
        } finally { expected.pending.delete(id); }
    }

    async function copySource(expected: Session, entry: Entry, isVisible: () => boolean) {
        const permitted = () => isVisible() && current(expected) && expected.entries.get(entry.id) === entry;
        if (copyInFlight || !permitted()) return;
        const ticket = copyInFlight = {};
        try {
            const confirmed = await verify(expected.scope, entry.id);
            if (copyInFlight !== ticket || !permitted()) return;
            if (!confirmed) {
                ui.toast?.("Ce message n’est plus disponible dans le salon actif.");
                return;
            }
            const { guildId, channelId } = expected.scope;
            copy(`https://discord.com/channels/${guildId}/${channelId}/${entry.id}`);
        } catch { }
        finally { if (copyInFlight === ticket) copyInFlight = undefined; }
    }

    function display(expected: Session, index = 0) {
        if (!current(expected)) return;
        close();
        const generation = view;
        const isVisible = () => view === generation;
        const entries = Array.from(expected.entries.values()).sort((left, right) => right.receivedAt - left.receivedAt
            || right.id.length - left.id.length || (right.id > left.id ? 1 : -1));
        const last = Math.max(0, Math.ceil(entries.length / pageSize) - 1);
        const position = Math.min(index, last);
        const sections: Section[] = [];
        if (!entries.length) sections.push({ type: "text", text: "Aucune mention directe enregistrée." });
        if (last > 0) sections.push({ type: "text", text: `Page ${position + 1} sur ${last + 1}` });
        for (const entry of entries.slice(position * pageSize, (position + 1) * pageSize)) {
            const timestamp = new Date(entry.receivedAt).toISOString().replace("T", " ").slice(0, 19);
            sections.push({ type: "text", text: `Mention directe · ${timestamp} UTC` });
            sections.push({ type: "buttons", buttons: [{ label: "Copier le lien", onPress() { void copySource(expected, entry, isVisible); } }] });
        }
        const navigate = (next: number) => { if (isVisible() && current(expected)) display(expected, next); };
        const navigation: Button[] = [{ label: "Actualiser", onPress() { navigate(0); } }];
        if (position > 0) navigation.push({ label: "Page précédente", onPress() { navigate(position - 1); } });
        if (position < last) navigation.push({ label: "Page suivante", onPress() { navigate(position + 1); } });
        sections.push({ type: "buttons", buttons: navigation });
        try {
            const shown = open({ title, sections });
            if (isVisible() && current(expected)) page = shown;
            else shown.revoke();
        } catch { }
    }

    try {
        host.hook(gateway.messageCreate, { after(message, ok) {
            const expected = session;
            if (ok !== true || !expected || !current(expected)) return;
            const { id, channel_id: channelId, guild_id: guildId, author, mentions } = message ?? {};
            const authorId = author?.id;
            if (channelId !== expected.scope.channelId || guildId !== expected.scope.guildId
                || !isSnowflake(id) || !isSnowflake(authorId) || authorId === expected.scope.accountId
                || expected.pending.size >= maxPending || expected.pending.has(id) || expected.entries.has(id)
                || !Array.isArray(mentions) || mentions.length > 100
                || !mentions.some(item => item && typeof item === "object" && item.id === expected.scope.accountId)) return;
            void record(expected, id, authorId);
        } });
    } catch { return; }

    const removeCommand = commands.register({
        name: "midnightcord-mentions", description: "Gérer le journal des mentions directes du salon actif",
        subcommands: [
            { name: "demarrer", description: "Démarrer le journal du salon actif" },
            { name: "afficher", description: "Afficher les mentions de ce salon" },
            { name: "effacer", description: "Arrêter et effacer le journal des mentions" }
        ],
        execute(_args, context) {
            const scope = selected();
            if (!scope || context.channelId !== scope.channelId
                || resolveSunbirdCommandAccount(ui, context) !== scope.accountId) return;
            switch (context.subcommand?.[0]) {
                case "demarrer": void acquire(scope); break;
                case "afficher":
                    if (session && current(session)) display(session);
                    else context.reply("Démarre le journal des mentions pour ce salon.");
                    break;
                case "effacer":
                    stop();
                    context.reply("Journal des mentions effacé.");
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
        title, description: "Garde les liens des mentions directes du salon actif pendant 30 minutes, après confirmation.",
        buttons: [{ label: "Ouvrir le journal des mentions", onPress() {
            const scope = selected();
            if (scope) void acquire(scope);
            else ui.toast?.("Active le journal puis ouvre un salon textuel de serveur.");
        } }]
    };
}
