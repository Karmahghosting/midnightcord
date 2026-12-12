/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as stateModule from "../../src/midnightcordplugins/messageReminders/state.js";
import type { Reminder, ReminderSource } from "../../src/midnightcordplugins/messageReminders/state.js";

import { resolveSunbirdCommandAccount } from "./command-account.mts";

const fallback: Pick<typeof stateModule, "localDateTime" | "MAX_DELAY" | "ReminderService" | "tomorrowMorning"> | undefined = Reflect.get(stateModule, "default");
const { localDateTime, MAX_DELAY, ReminderService, tomorrowMorning } = fallback ?? stateModule;
const title = "Rappels de messages";
const hour = 60 * 60_000;
const pollInterval = 15_000;
const pageSize = 8;
const customDateCommand = "midnightcord-rappel-date";
const customDateWindow = 5 * 60_000;

interface AccountContext {
    currentUserId?: string | null;
}

interface MessageContext extends AccountContext {
    channelId?: string | null;
    messageId: string;
    message?: { id: string; channel_id: string; guild_id?: string; channel_type?: number; };
}

interface Button { label: string; onPress(): void; }
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; title?: string; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
interface Page { title: string; sections: Section[]; }
interface PageHandle { close(): void; }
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
    settings: {
        define(schema: { messageRemindersEnabled: {
            type: "switch"; title: string; description: string; default: boolean; onChange(value: boolean): void;
        }; messageRemindersManage: { type: "button"; title: string; onPress(): void; }; }): { messageRemindersEnabled: boolean; };
    };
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
        notify(options: { title: string; body?: string; onPress?(): void; }): () => void;
        currentPlace?(): { channelId?: string | null; currentUserId?: string | null; };
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    sleep(milliseconds: number): Promise<void>;
    onAccountSwitch(listener: (userId: string) => void): void;
    onUnload(cleanup: () => void): void;
}

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && value.length >= 5 && value.length <= 22 && !/\D/.test(value);
}

function reminderSource({ message, messageId }: MessageContext): ReminderSource | undefined {
    if (!message || message.id !== messageId || !isSnowflake(messageId) || !isSnowflake(message.channel_id)) return;
    const guildId = isSnowflake(message.guild_id) ? message.guild_id : null;
    const privateChannel = message.guild_id === undefined && (message.channel_type === 1 || message.channel_type === 3);
    if (!guildId && !privateChannel) return;
    return {
        channelId: message.channel_id,
        messageId,
        guildId,
        preview: "",
        author: ""
    };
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
    const openDatePicker = ui.supportsRevocablePageInput === true && typeof ui.openRevocablePage === "function"
        && typeof ui.currentPlace === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    let unloaded = false;
    let account: string | null = null;
    let accountKnown = false;
    let generation = 0;
    let view = 0;
    let page: PageHandle | undefined;
    let activation = Promise.resolve();
    let waiting = false;
    let sequence = 0;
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
        return enabled() && account !== null && generation === expected && service.accountId === account;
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

    function renderPage(sections: (expectedView: number) => Section[], openInput?: typeof openDatePicker) {
        closePage();
        const expectedView = view;
        try {
            const spec = { title, sections: sections(expectedView) };
            let shown: PageHandle;
            if (openInput) {
                const native = openInput(spec);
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
            if (current(expected)) await service.tick();
        } catch {
            if (current(expected)) toast("Impossible de vérifier les rappels.");
        } finally {
            waiting = false;
            if (woke || generation !== expected) scheduleCheck();
        }
    }

    function restart() {
        generation++;
        customDate = undefined;
        closePage();
        for (const dismiss of dismissNotices.splice(0)) {
            try { dismiss(); } catch { }
        }
        activation = Promise.resolve();
        if (!enabled() || !account) {
            service.stop();
            return;
        }
        const expected = generation;
        activation = service.activate(account).then(async () => {
            if (!current(expected)) return;
            try { await service.tick(); }
            catch { if (current(expected)) toast("Impossible de vérifier les rappels."); }
            if (current(expected)) scheduleCheck();
        }).catch(() => {
            if (current(expected)) toast("Impossible de charger les rappels.");
        });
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

    function eligible(context: MessageContext) {
        return enabled() && isSnowflake(context.currentUserId)
            && (!accountKnown || account === context.currentUserId) && Boolean(reminderSource(context));
    }

    async function change(expected: number, expectedView: number, update: () => Promise<void>, after: () => void) {
        if (!current(expected) || view !== expectedView) return;
        try {
            await update();
            if (!current(expected) || view !== expectedView) return;
            scheduleCheck();
            after();
        } catch {
            if (current(expected) && view === expectedView) toast("Impossible d’enregistrer le rappel.");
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
                sections.push({ type: "text", title: due, text: record.notifiedAt === null ? "À venir" : "Notification affichée" });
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
            return sections;
        });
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
        const source = reminderSource(context);
        if (!source || !eligible(context)) return;
        observeAccount(context);
        const expected = generation;
        await activation;
        if (!current(expected) || !eligible(context)) return;
        if (!service.ready) {
            toast(service.loadError ?? "Rappels indisponibles pour ce compte.");
            return;
        }

        customDate = undefined;
        const commandChannel = context.channelId;
        const owner = account;
        const nativeScope = () => owner !== null
            && resolveSunbirdCommandAccount(ui, { currentUserId: owner, channelId: source.channelId }) === owner;
        const nativeDate = openDatePicker && nativeScope() ? openDatePicker : undefined;
        renderPage(expectedView => [
            { type: "text", text: "Quand veux-tu revenir à ce message ?" },
            { type: "buttons", buttons: [
                { label: "Dans une heure", onPress() {
                    void change(expected, expectedView, () => service.add(source, now() + hour), () => {
                        closePage();
                        toast("Rappel programmé.");
                    });
                } },
                { label: "Demain à 9 h", onPress() {
                    void change(expected, expectedView, () => service.add(source, tomorrowMorning(now())), () => {
                        closePage();
                        toast("Rappel programmé.");
                    });
                } },
                ...(nativeDate || (commands && isSnowflake(commandChannel)) ? [{
                    label: "Choisir une date…",
                    onPress() {
                        if (!current(expected) || view !== expectedView) return;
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
            await service.add(selected.source, dueAt);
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
        visible: eligible,
        onPress(context) { void openSchedule(context); }
    });
    host.onAccountSwitch(userId => setAccount(isSnowflake(userId) ? userId : null));
    host.onUnload(() => {
        unloaded = true;
        restart();
        try { removeAction(); } catch { }
    });
    return {
        title,
        description: "Programme des rappels privés depuis le menu d’un message.",
        buttons: [{ label: "Mes rappels", onPress() { void openManager(); } }],
        observeAccount
    };
}
