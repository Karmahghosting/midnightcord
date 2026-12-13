/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as stateModule from "../../src/midnightcordplugins/messageReminders/state.js";
import type { Reminder, ReminderSource } from "../../src/midnightcordplugins/messageReminders/state.js";

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { logCacheDocument, logCacheKey, nonVisibleLogMessageFlags, type MessageLogStores } from "./message-log-cache-scope.mts";
import { encodeReminderBackup, planReminderImport, readReminderBackup, reminderBackupLimit } from "./message-reminder-transfer.mts";
import { isSnowflake } from "./portable-settings.mjs";

const fallback: Pick<typeof stateModule, "localDateTime" | "MAX_DELAY" | "ReminderService" | "storageKey" | "tomorrowMorning"> | undefined = Reflect.get(stateModule, "default");
const { localDateTime, MAX_DELAY, ReminderService, storageKey, tomorrowMorning } = fallback ?? stateModule;
const title = "Rappels de messages";
const hour = 60 * 60_000;
const pollInterval = 15_000;
const foregroundCheckDelays = [500, 1_000, 2_000, 4_000, 8_000];
const pageSize = 8;
const customDateCommand = "midnightcord-rappel-date";
const customDateWindow = 5 * 60_000;

interface AccountContext {
    currentUserId?: string | null;
}

interface MessageContext extends AccountContext {
    channelId?: string | null;
    messageId: string;
    message?: {
        id: string;
        channel_id: string;
        guild_id?: string | null;
        channel_type?: number;
        flags?: number;
        deleted?: boolean;
        deleted_at?: string | null;
        redacted?: boolean;
    };
}

interface Button { label: string; onPress(): void; }
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; title?: string; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
interface Page { title: string; sections: Section[]; onClose?(): void; }
interface PageHandle { close(): void; }
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
interface CustomDateContext extends AccountContext {
    channelId?: string | null;
    options?: { date?: unknown; };
    reply(message: string): void;
}
interface CustomDateSelection {
    source: ReminderSource;
    channelId: string;
    expiresAt: number;
    saving: boolean;
}

interface Host {
    gateway?: { ready?: unknown; };
    on?(signal: unknown, handler: () => void): void;
    settings: {
        define(schema: { messageRemindersEnabled: {
            type: "switch"; title: string; description: string; default: boolean; onChange(value: boolean): void;
        }; messageRemindersManage: { type: "button"; title: string; onPress(): void; }; }): { messageRemindersEnabled: boolean; };
    };
    stores?: MessageLogStores;
    storage: {
        get(key: string): unknown;
        set(key: string, value: unknown): void;
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: [{ name: string; description: string; type: "text"; required: true; minLength: number; maxLength: number; }];
            execute(args: string, context: CustomDateContext): Promise<void>;
        }): void;
    };
    ui: {
        addMessageAction(action: {
            label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void;
        }): () => void;
        openPage(page: Page): PageHandle;
        openRevocablePage?(page: Page): { revoke(): void; };
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        notify(options: { title: string; body?: string; onPress?(): void; }): () => void;
        currentPlace?(): { channelId?: string | null; currentUserId?: string | null; guildId?: string | null; };
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    sleep(milliseconds: number): Promise<void>;
    onAccountSwitch(listener: (userId: string) => void): void;
    onUnload(cleanup: () => void): void;
}

const verifiedPrivateMessage = `
WITH owner AS (SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'),
conversation AS (SELECT ${logCacheDocument} AS doc FROM channels WHERE k = ?2),
selected AS (SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?3)
SELECT 1 AS verified FROM owner CROSS JOIN conversation CROSS JOIN selected
WHERE JSON_EXTRACT(owner.doc, '$.id') = ?1
  AND JSON_EXTRACT(conversation.doc, '$.id') = ?4
  AND JSON_EXTRACT(conversation.doc, '$.guild_id') IS NULL
  AND JSON_TYPE(conversation.doc, '$.type') = 'integer'
  AND JSON_EXTRACT(conversation.doc, '$.type') IN (1, 3)
  AND COALESCE(JSON_TYPE(conversation.doc, '$.deleted'), 'null') IN ('null', 'false')
  AND COALESCE(JSON_TYPE(conversation.doc, '$.deleted_at'), 'null') = 'null'
  AND (JSON_TYPE(conversation.doc, '$.flags') IS NULL OR (JSON_TYPE(conversation.doc, '$.flags') = 'integer'
       AND JSON_EXTRACT(conversation.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(conversation.doc, '$.flags') & 131072) = 0))
  AND JSON_EXTRACT(selected.doc, '$.id') = ?5
  AND JSON_EXTRACT(selected.doc, '$.channel_id') = ?4
  AND JSON_EXTRACT(selected.doc, '$.guild_id') IS NULL
  AND COALESCE(JSON_TYPE(selected.doc, '$.deleted'), 'null') IN ('null', 'false')
  AND COALESCE(JSON_TYPE(selected.doc, '$.deleted_at'), 'null') = 'null'
  AND COALESCE(JSON_TYPE(selected.doc, '$.redacted'), 'null') IN ('null', 'false')
  AND (JSON_TYPE(selected.doc, '$.flags') IS NULL OR (JSON_TYPE(selected.doc, '$.flags') = 'integer'
       AND JSON_EXTRACT(selected.doc, '$.flags') BETWEEN 0 AND 4294967295
       AND (JSON_EXTRACT(selected.doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
LIMIT 1`;

function visibleMessageContext({ message, messageId }: MessageContext) {
    if (!message || message.id !== messageId || !isSnowflake(messageId) || !isSnowflake(message.channel_id)
        || (message.guild_id != null && !isSnowflake(message.guild_id))
        || message.deleted || message.redacted || message.deleted_at != null) return;
    const { flags } = message;
    if (flags !== undefined && (!Number.isInteger(flags) || flags < 0 || flags > 0xffffffff || (flags & nonVisibleLogMessageFlags))) return;
    return message;
}

function messageUrl(source: ReminderSource) {
    if (!isSnowflake(source.channelId) || !isSnowflake(source.messageId)
        || (source.guildId !== null && !isSnowflake(source.guildId))) return;
    return "https://discord.com/channels/" + (source.guildId ?? "@me") + "/" + source.channelId + "/" + source.messageId;
}

function reminderDate(value: unknown, now: number) {
    if (typeof value !== "string" || value.length !== 16 || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)) return;
    const local = value.replace(" ", "T");
    const timestamp = new Date(local).getTime();
    if (timestamp > now && timestamp <= now + MAX_DELAY && localDateTime(timestamp) === local) return timestamp;
}

export function registerMessageReminders(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui } = host;
    const commands = typeof host.commands?.register === "function" ? host.commands : undefined;
    const openPrivatePage = typeof ui.openRevocablePage === "function" && typeof ui.currentPlace === "function"
        ? ui.openRevocablePage.bind(ui) : undefined;
    const openDatePicker = ui.supportsRevocablePageInput === true ? openPrivatePage : undefined;
    const dismissiblePage = ui.supportsRevocablePageOnClose === true ? openPrivatePage : undefined;
    const chooseFile = dismissiblePage && typeof ui.chooseLocalFile === "function" ? ui.chooseLocalFile.bind(ui) : undefined;
    const saveFile = dismissiblePage && typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    let unloaded = false;
    let account: string | null = null;
    let accountKnown = false;
    let generation = 0;
    let view = 0;
    let page: PageHandle | undefined;
    let activation = Promise.resolve();
    let updateQueue: Promise<unknown> = Promise.resolve();
    let fileDialogOpen = false;
    let waiting = false;
    let waitingForAccount = false;
    let sequence = 0;
    let scheduleRequest = 0;
    let customDate: CustomDateSelection | undefined;
    const dismissNotices: (() => void)[] = [];

    const settings = host.settings.define({
        messageRemindersEnabled: {
            type: "switch",
            title: "Activer les rappels de messages",
            description: "Conserve les liens et dates de rappel dans le stockage local de Sunbird.",
            default: defaults.enabled === true,
            onChange: restart
        },
        messageRemindersManage: { type: "button", title: "Mes rappels de messages", onPress() {
            observeAccount({ currentUserId: resolveSunbirdCommandAccount(ui, {}) });
            void openManager();
        } }
    });
    const service = new ReminderService({
        async get(key) { return host.storage.get(key); },
        async set(key, value) { host.storage.set(key, value); }
    }, () => {
        if (account === null || typeof host.ui.currentPlace !== "function") return account;
        return resolveSunbirdCommandAccount(host.ui, { currentUserId: account });
    }, notify, now, () => {
        let id: string;
        do id = "sunbird-" + now() + "-" + ++sequence;
        while (service.snapshot.some(reminder => reminder.id === id));
        return id;
    });

    function enabled() {
        return !unloaded && settings.messageRemindersEnabled === true;
    }

    function current(expected: number) {
        return enabled() && account !== null && generation === expected && service.accountId === account
            && (typeof ui.currentPlace !== "function" || resolveSunbirdCommandAccount(ui, {}) === account);
    }

    function updateInOrder<T>(operation: () => Promise<T>) {
        const result = updateQueue.then(operation);
        updateQueue = result.catch(() => {});
        return result;
    }

    function tick(expected: number) {
        return updateInOrder(async () => {
            if (current(expected)) await service.tick();
        });
    }

    function toast(text: string) {
        try { host.ui.toast?.(text); } catch { }
    }

    function closePage() {
        const previous = page;
        page = undefined;
        view++;
        try { previous?.close(); } catch { }
    }

    function renderPage(sections: (expectedView: number) => Section[], openNativePage?: typeof openPrivatePage) {
        closePage();
        const expectedView = view;
        try {
            const spec = { title, sections: sections(expectedView) };
            let shown: PageHandle;
            if (openNativePage) {
                const native = openNativePage({ ...spec, onClose() {
                    if (view === expectedView) {
                        page = undefined;
                        view++;
                    }
                } });
                shown = { close() { native.revoke(); } };
            } else shown = ui.openPage(spec);
            if (view === expectedView) page = shown;
            else shown.close();
        } catch { toast("Impossible d’afficher les rappels."); }
    }

    function notify(reminders: readonly Reminder[], owner: string) {
        const expected = generation;
        if (owner !== account || !current(expected)) return;
        const first = reminders[0];
        const multiple = reminders.length > 1;
        const dismiss = host.ui.notify({
            title: multiple ? reminders.length + " rappels Midnightcord" : "Rappel Midnightcord",
            body: multiple ? "Tes rappels sont prêts à consulter." : "C’est le moment de revenir à ce message.",
            onPress() {
                if (!current(expected)) return;
                const link = multiple ? undefined : messageUrl(first);
                if (link && host.ui.openUrl) openMessage(link);
                else void openManager();
            }
        });
        dismissNotices.push(dismiss);
        if (dismissNotices.length > 3) {
            try { dismissNotices.shift()?.(); } catch { }
        }
    }

    function openMessage(link: string) {
        try { host.ui.openUrl?.(link); }
        catch { toast("Impossible d’ouvrir le message."); }
    }

    function scheduleCheck() {
        if (waiting || !current(generation) || !service.ready) return;
        const next = service.snapshot.find(reminder => reminder.notifiedAt === null);
        if (!next) return;
        waiting = true;
        const expected = generation;
        const delay = Math.min(pollInterval, Math.max(1000, next.dueAt - now()));
        void checkAfterSleep(expected, delay);
    }

    async function checkAfterSleep(expected: number, delay: number) {
        let woke = false;
        try {
            await host.sleep(delay);
            woke = true;
            await tick(expected);
        } catch {
            if (current(expected)) toast("Impossible de vérifier les rappels.");
        } finally {
            waiting = false;
            if (woke || generation !== expected) scheduleCheck();
        }
    }

    function restart() {
        generation++;
        waitingForAccount = false;
        customDate = undefined;
        closePage();
        for (const dismiss of dismissNotices.splice(0)) {
            try { dismiss(); } catch { }
        }
        activation = Promise.resolve();
        if (!enabled()) {
            service.stop();
            return;
        }
        if (typeof ui.currentPlace === "function" && !confirmForeground()) {
            service.stop();
            if (!accountKnown || account !== null) {
                waitingForAccount = true;
                void waitForForeground(generation);
            }
            return;
        }
        if (!account) return;
        const expected = generation;
        activation = service.activate(account).then(async () => {
            if (!current(expected)) return;
            try { await tick(expected); }
            catch { if (current(expected)) toast("Impossible de vérifier les rappels."); }
            if (current(expected)) scheduleCheck();
        }).catch(() => {
            if (current(expected)) toast("Impossible de charger les rappels.");
        });
    }

    function confirmForeground() {
        const owner = resolveSunbirdCommandAccount(ui, {});
        if (!owner || (accountKnown && owner !== account)) return false;
        account = owner;
        accountKnown = true;
        return true;
    }

    async function waitForForeground(expected: number) {
        try {
            for (const delay of foregroundCheckDelays) {
                await host.sleep(delay);
                if (generation !== expected || !enabled()) return;
                if (confirmForeground()) {
                    restart();
                    return;
                }
            }
        } catch { }
    }

    function setAccount(next: string | null) {
        accountKnown = true;
        if (unloaded || account === next) return;
        account = next;
        restart();
    }

    function observeAccount(context?: AccountContext) {
        if (!accountKnown && isSnowflake(context?.currentUserId)) setAccount(context.currentUserId);
    }

    function foregroundPrivate(owner: string, channelId: string) {
        try {
            const place = ui.currentPlace?.();
            return place?.currentUserId === owner && place.channelId === channelId && place.guildId == null;
        } catch { return false; }
    }

    function selection(context: MessageContext) {
        if (!enabled()) return;
        const message = visibleMessageContext(context);
        if (!message) return;
        const channelId = message.channel_id;
        const guildId = message.guild_id ?? null;
        const owner = context.channelId === channelId
            ? resolveSunbirdCommandAccount(ui, context)
            : typeof ui.currentPlace !== "function" && isSnowflake(context.currentUserId) ? context.currentUserId : null;
        if (!owner || (accountKnown && account !== owner)) return;

        let verifyPrivate = false;
        if (guildId === null) {
            if (typeof ui.currentPlace === "function" && typeof host.stores?.sql === "function") {
                if (!foregroundPrivate(owner, channelId)) return;
                verifyPrivate = true;
            } else if (message.channel_type !== 1 && message.channel_type !== 3) return;
        }
        const source = { channelId, guildId, messageId: message.id, preview: "", author: "" };
        return { source, owner, verifyPrivate };
    }

    async function verifyPrivateSource(owner: string, source: ReminderSource) {
        const { channelId, messageId } = source;
        try {
            const rows = await host.stores?.sql<{ verified: unknown; }>(verifiedPrivateMessage,
                owner, logCacheKey("", channelId), logCacheKey(channelId, messageId), channelId, messageId);
            return rows?.length === 1 && rows[0].verified === 1;
        } catch { return false; }
    }

    async function change(expected: number, expectedView: number, update: () => Promise<void>, after: () => void) {
        const active = () => current(expected) && view === expectedView;
        if (!active()) return;
        try {
            await updateInOrder(async () => {
                if (active()) await update();
            });
            if (!active()) return;
            scheduleCheck();
            after();
        } catch {
            if (active()) toast("Impossible d’enregistrer le rappel.");
        }
    }

    async function importReminders(expected: number, expectedView: number, owner: string) {
        const active = (selectedView: number) => current(expected) && view === selectedView && account === owner;
        if (!chooseFile || fileDialogOpen || !active(expectedView)) return;
        let incoming: Reminder[] | undefined;
        fileDialogOpen = true;
        try {
            const file = await chooseFile({ maxBytes: reminderBackupLimit });
            if (!file) return;
            try {
                if (!active(expectedView)) return;
                incoming = readReminderBackup(file, owner, now());
            } finally { file.fill(0); }
        } catch {
            if (active(expectedView)) toast("Impossible de lire le fichier de rappels.");
            return;
        } finally { fileDialogOpen = false; }

        if (!incoming) return toast("Choisis un export DataStore Classic ou Midnightcord contenant les rappels du compte actif (8 Mio maximum).");
        const before = service.snapshot;
        const plan = planReminderImport(before, incoming, now());
        if (!plan) return toast("L’import dépasserait la limite de 200 rappels. Libère de la place puis réessaie.");
        if (plan.added === 0) return toast("Aucun nouveau rappel à ajouter.");
        const importRecords = incoming;
        renderPage(confirmationView => {
            let applying = false;
            return [
                { type: "text", title: "Importer les rappels du fichier",
                    text: `${plan.added} à ajouter · ${plan.existing} déjà présents. Les échéances passées seront consultables sans notification.` },
                { type: "buttons", buttons: [
                    { label: "Confirmer l’import", onPress() {
                        if (applying || !active(confirmationView)) return;
                        applying = true;
                        void updateInOrder(async () => {
                            if (!active(confirmationView)) return;
                            if (service.snapshot !== before) {
                                toast("La liste des rappels a changé. Relance l’import.");
                                showManager(expected, 0);
                                return;
                            }
                            const latest = planReminderImport(before, importRecords, now());
                            if (!latest) return;
                            host.storage.set(storageKey(owner), { version: 1, reminders: latest.reminders });
                            if (!active(confirmationView)) return;
                            const loaded = service.activate(owner);
                            activation = loaded.catch(() => {});
                            await loaded;
                            if (!active(confirmationView)) return;
                            scheduleCheck();
                            showManager(expected, 0);
                            toast(latest.added === 1 ? "Un rappel importé." : `${latest.added} rappels importés.`);
                        }).catch(() => {
                            if (active(confirmationView)) toast("Impossible d’enregistrer les rappels importés.");
                        }).finally(() => { applying = false; });
                    } },
                    { label: "Annuler", onPress() { if (active(confirmationView)) showManager(expected, 0); } }
                ] }
            ];
        }, dismissiblePage);
    }

    async function exportReminders(expected: number, expectedView: number, owner: string) {
        if (!saveFile || fileDialogOpen || !current(expected) || view !== expectedView || account !== owner || !service.ready) return;
        const data = encodeReminderBackup(service.snapshot, owner);
        if (!data) return toast("Impossible de préparer le fichier de rappels.");
        fileDialogOpen = true;
        try {
            const result = await saveFile({ filename: "midnightcord-rappels.json", data });
            if (!current(expected) || view !== expectedView || result === "cancelled") return;
            if (result === "saved") toast("Rappels exportés.");
            else if (result === "exists") toast("Ce fichier existe déjà. Choisis un autre nom.");
            else toast("Impossible d’enregistrer le fichier de rappels.");
        } catch {
            if (current(expected) && view === expectedView) toast("Impossible d’enregistrer le fichier de rappels.");
        } finally {
            fileDialogOpen = false;
            data.fill(0);
        }
    }

    function showManager(expected: number, requestedPage: number) {
        if (!current(expected)) return;
        if (!service.ready) {
            renderPage(() => [{ type: "text", text: service.loadError ?? "Rappels indisponibles pour ce compte." }]);
            return;
        }
        const records = service.snapshot;
        const lastPage = Math.max(0, Math.ceil(records.length / pageSize) - 1);
        const index = Math.min(requestedPage, lastPage);
        const from = index * pageSize;
        const owner = account;
        renderPage(expectedView => {
            const sections: Section[] = [];
            for (const record of records.slice(from, from + pageSize)) {
                const due = localDateTime(record.dueAt).replace("T", " à ");
                const buttons: Button[] = [
                    { label: "Reporter d’une heure", onPress: () => {
                        void change(expected, expectedView, () => service.snooze(record.id, now() + hour), () => showManager(expected, index));
                    } },
                    { label: "Demain à 9 h", onPress: () => {
                        void change(expected, expectedView, () => service.snooze(record.id, tomorrowMorning(now())), () => showManager(expected, index));
                    } },
                    { label: "Terminer le rappel", onPress: () => {
                        void change(expected, expectedView, () => service.dismiss(record.id), () => showManager(expected, index));
                    } }
                ];
                const link = messageUrl(record);
                if (link && host.ui.openUrl) buttons.unshift({ label: "Ouvrir le message", onPress() {
                    if (current(expected) && view === expectedView) openMessage(link);
                } });
                sections.push({ type: "text", title: due, text: record.notifiedAt === null ? "À venir" : "Échéance passée" });
                sections.push({ type: "buttons", buttons });
            }
            if (!sections.length) sections.push({ type: "text", text: "Aucun rappel programmé." });
            const navigation: Button[] = [];
            if (index > 0) navigation.push({ label: "Page précédente", onPress() {
                if (view === expectedView) showManager(expected, index - 1);
            } });
            if (index < lastPage) navigation.push({ label: "Page suivante", onPress() {
                if (view === expectedView) showManager(expected, index + 1);
            } });
            if (navigation.length) sections.push({ type: "buttons", title: "Page " + (index + 1) + " sur " + (lastPage + 1), buttons: navigation });
            if (owner && (chooseFile || (saveFile && records.length))) {
                sections.push({ type: "buttons", title: "Sauvegarde locale", buttons: [
                    ...(chooseFile ? [{ label: "Importer des rappels", onPress() { void importReminders(expected, expectedView, owner); } }] : []),
                    ...(saveFile && records.length ? [{ label: "Exporter les rappels", onPress() { void exportReminders(expected, expectedView, owner); } }] : [])
                ] });
            }
            return sections;
        }, chooseFile || saveFile ? dismissiblePage : undefined);
    }

    async function openManager() {
        if (!enabled()) {
            if (!unloaded) toast("Active les rappels dans les réglages Midnightcord.");
            return;
        }
        const owner = account;
        const foreground = () => owner !== null && (typeof ui.currentPlace !== "function"
            || resolveSunbirdCommandAccount(ui, { currentUserId: owner }) === owner);
        if (!foreground()) {
            toast("Ouvre une conversation pour afficher les rappels du compte actif.");
            return;
        }
        if (service.loadError) restart();
        const expected = generation;
        await activation;
        if (foreground()) showManager(expected, 0);
    }

    async function openSchedule(context: MessageContext) {
        const selected = selection(context);
        if (!selected) return;
        const { source, owner, verifyPrivate } = selected;
        const request = ++scheduleRequest;
        observeAccount({ currentUserId: owner });
        customDate = undefined;
        const expected = generation;
        const previousView = view;
        const sameSource = () => enabled() && request === scheduleRequest
            && (!verifyPrivate || foregroundPrivate(owner, source.channelId));
        const canOpen = () => current(expected) && view === previousView && sameSource();
        await activation;
        if (!canOpen()) return;
        if (verifyPrivate) {
            const verified = await verifyPrivateSource(owner, source);
            if (!canOpen()) return;
            if (!verified) {
                toast("Impossible de confirmer ce message privé dans le cache du compte actif.");
                return;
            }
        }
        if (!service.ready) {
            toast(service.loadError ?? "Rappels indisponibles pour ce compte.");
            return;
        }

        const commandChannel = context.channelId;
        const nativeScope = () =>
            resolveSunbirdCommandAccount(ui, { currentUserId: owner, channelId: source.channelId }) === owner && sameSource();
        const nativeDate = openDatePicker && nativeScope() ? openDatePicker : undefined;
        renderPage(expectedView => [
            { type: "text", text: "Quand veux-tu revenir à ce message ?" },
            { type: "buttons", buttons: [
                { label: "Dans une heure", onPress() {
                    if (!sameSource()) return;
                    void change(expected, expectedView, () => service.add(source, now() + hour), () => {
                        closePage();
                        toast("Rappel programmé.");
                    });
                } },
                { label: "Demain à 9 h", onPress() {
                    if (!sameSource()) return;
                    void change(expected, expectedView, () => service.add(source, tomorrowMorning(now())), () => {
                        closePage();
                        toast("Rappel programmé.");
                    });
                } },
                ...(nativeDate || (commands && isSnowflake(commandChannel)) ? [{
                    label: "Choisir une date…",
                    onPress() {
                        if (!current(expected) || view !== expectedView || !sameSource()) return;
                        if (nativeDate) {
                            if (!nativeScope()) return;
                            const selected = customDate = {
                                source, channelId: source.channelId, expiresAt: now() + customDateWindow, saving: false
                            };
                            renderPage(customView => {
                                const inSelection = () => current(expected) && view === customView && nativeScope();
                                return [{
                                    type: "input", label: "Date locale (AAAA-MM-JJ HH:MM)", maxLength: 16,
                                    initial: localDateTime(now() + hour).replace("T", " "),
                                    onSubmit(value) {
                                        void saveCustomDate(value, selected, inSelection, text => {
                                            if (customDate === undefined && view === customView) closePage();
                                            toast(text);
                                        });
                                    }
                                }, { type: "buttons", buttons: [{ label: "Annuler", onPress() {
                                    if (view !== customView) return;
                                    if (customDate === selected) customDate = undefined;
                                    closePage();
                                } }] }];
                            }, nativeDate);
                            return;
                        }
                        if (!isSnowflake(commandChannel)) return;
                        customDate = { source, channelId: commandChannel, expiresAt: now() + customDateWindow, saving: false };
                        renderPage(customView => [
                            { type: "text", text: "Dans ce salon, utilise /" + customDateCommand
                                + " avec une date au format AAAA-MM-JJ HH:MM. La sélection reste valable cinq minutes." },
                            { type: "buttons", buttons: [{ label: "Retour au composeur", onPress() {
                                if (current(expected) && view === customView) closePage();
                            } }] }
                        ]);
                    }
                }] : [])
            ] }
        ]);
    }

    async function saveCustomDate(
        value: unknown, selected: CustomDateSelection, stillCurrent: () => boolean, report: (text: string) => void
    ) {
        if (selected !== customDate || selected.saving || !stillCurrent()) return;
        const currentTime = now();
        if (selected.expiresAt <= currentTime) {
            customDate = undefined;
            return report("Choisis une date depuis le menu du message à rappeler.");
        }
        const dueAt = reminderDate(value, currentTime);
        if (dueAt === undefined) {
            return report("Entre une date et une heure locales valides dans les 366 prochains jours (AAAA-MM-JJ HH:MM).");
        }
        selected.saving = true;
        try {
            await updateInOrder(async () => {
                if (stillCurrent()) await service.add(selected.source, dueAt);
            });
            if (!stillCurrent()) return;
            scheduleCheck();
            if (customDate !== selected) return;
            customDate = undefined;
            report("Rappel programmé.");
        } catch {
            if (stillCurrent() && customDate === selected) report("Impossible d’enregistrer le rappel.");
        } finally { selected.saving = false; }
    }

    commands?.register({
        name: customDateCommand,
        description: "Programmer le rappel du message sélectionné",
        options: [{ name: "date", description: "Date locale AAAA-MM-JJ HH:MM", type: "text", required: true, minLength: 16, maxLength: 16 }],
        async execute(_args, context) {
            const expected = generation;
            const owner = account;
            const stillCurrent = () => current(expected) && resolveSunbirdCommandAccount(host.ui, context) === owner;
            if (!stillCurrent()) return;
            const selected = customDate;
            if (!selected || selected.expiresAt <= now()) {
                customDate = undefined;
                context.reply("Choisis une date depuis le menu du message à rappeler.");
                return;
            }
            if (context.channelId !== selected.channelId) {
                context.reply("Utilise cette commande dans le salon où tu as choisi le rappel.");
                return;
            }
            await saveCustomDate(context.options?.date, selected, stillCurrent, text => context.reply(text));
        }
    });

    const removeAction = host.ui.addMessageAction({
        label: "Me rappeler ce message",
        visible: context => selection(context) !== undefined,
        onPress(context) { void openSchedule(context); }
    });
    host.onAccountSwitch(userId => setAccount(isSnowflake(userId) ? userId : null));
    if (host.gateway?.ready != null) host.on?.(host.gateway.ready, () => {
        if (waitingForAccount && enabled() && confirmForeground()) restart();
    });
    host.onUnload(() => {
        unloaded = true;
        restart();
        try { removeAction(); } catch { }
    });
    return {
        title,
        description: "Programme des rappels privés depuis le menu d’un message.",
        buttons: [{ label: "Mes rappels", onPress() { void openManager(); } }],
        refresh: restart,
        observeAccount
    };
}
