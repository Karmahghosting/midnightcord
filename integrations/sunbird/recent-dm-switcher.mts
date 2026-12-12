/*
 * Midnightcord port of RecentDMSwitcher by mmeta.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { readPrivateConversations } from "./private-dm-cache.mts";

type Scope = { account: string; channel: string | null; guild: string | null; };
type NativePlace = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Conversation = { id: string; label: string; };
type Button = { label: string; onPress(): void; danger?: boolean; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type View = { scope: Scope; page?: Page; };
type Cycle = { origin: Scope; destination: string; ids: string[]; at: number; };
type Shortcuts = { removers: (() => void)[]; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    settings: { define(schema: {
        recentDmSwitcherEnabled: Switch;
        recentDmSwitcherHistoryLimit: { type: "select"; title: string; options: { value: string; label: string; }[]; default: string; onChange(): void; };
        recentDmSwitcherShortcuts?: Switch;
        recentDmSwitcherOpen: { type: "button"; title: string; onPress(): void; };
    }): {
        readonly recentDmSwitcherEnabled: boolean; readonly recentDmSwitcherHistoryLimit: string;
        readonly recentDmSwitcherShortcuts?: boolean;
    }; };
    stores?: MessageLogStores;
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    ui: {
        currentPlace?(): NativePlace;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        addShortcut?(options: { key: string; ctrl: true; shift: boolean; run(): void; }): () => void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Messages privés récents";
const openLabel = "Ouvrir les messages privés récents";
const historyPrefix = "midnightcord.recent-dms.v1:";
const interval = 3_000;
const cycleWindow = 1_500;
const maxHistory = 50;
const pageSize = 8;
const limits = [10, 20, 30, 40, maxHistory].map(value => ({ value: String(value), label: String(value) }));
const missing = "Ce message privé n’est plus disponible dans le cache du compte actif.";
function historyLimit(value: unknown) {
    return limits.some(limit => limit.value === value) ? Number(value) : 20;
}

function readHistory(value: unknown) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > maxHistory || !value.every(isSnowflake) || new Set(value).size !== value.length) throw new Error();
    return value as string[];
}

function sameScope(left: Scope, right: Scope | undefined) {
    return left.account === right?.account && left.channel === right.channel && left.guild === right.guild;
}

export function registerRecentDmSwitcher(host: Host, defaults: { enabled?: boolean; amountOfUsers?: number; } = {}, now = Date.now) {
    const { ui, stores, storage } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.openUrl !== "function" || typeof storage?.get !== "function" || typeof storage.set !== "function"
        || typeof stores?.sql !== "function" || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;

    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const addShortcut = ui.addShortcut?.bind(ui);
    const navigate = ui.openUrl.bind(ui);
    const read = storage.get.bind(storage);
    const write = storage.set.bind(storage);
    const cache = stores;
    const sleep = host.sleep.bind(host);
    let active = true;
    let trackedAccount: string | null | undefined;
    let epoch = 0;
    let sampled: Scope | undefined;
    let retryScope: Scope | undefined;
    let sampling = false;
    let view: View | undefined;
    let working: { scope: Scope; } | undefined;
    let cycle: Cycle | undefined;
    let shortcuts: Shortcuts | undefined;
    let shortcutsUnavailable = false;

    const settings = host.settings.define({
        recentDmSwitcherEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: refresh },
        recentDmSwitcherHistoryLimit: {
            type: "select", title: "Nombre de conversations mémorisées", options: limits,
            default: String(historyLimit(String(defaults.amountOfUsers))), onChange: refresh
        },
        ...(addShortcut && {
            recentDmSwitcherShortcuts: {
                type: "switch" as const, title: "Basculer avec Ctrl+Tab et Ctrl+Maj+Tab", default: false,
                onChange() { shortcutsUnavailable = false; invalidate(); refreshShortcuts(); }
            }
        }),
        recentDmSwitcherOpen: { type: "button", title: openLabel, onPress: browse }
    });

    function enabled() { return active && settings.recentDmSwitcherEnabled === true; }

    function foreground(): Scope | undefined {
        if (!enabled()) return;
        try {
            const { currentUserId: account, channelId, guildId } = getPlace();
            if (isSnowflake(account) && (trackedAccount === undefined || trackedAccount === account)
                && (channelId == null || isSnowflake(channelId)) && (guildId == null || isSnowflake(guildId))) {
                return { account, channel: channelId ?? null, guild: guildId ?? null };
            }
        } catch { }
    }

    function note(text: string) { try { ui.toast?.(text); } catch { } }

    async function channels(account: string, ids: string[]) {
        const entries = await readPrivateConversations(cache, account, ids);
        return ids.flatMap(id => {
            const conversation = entries.get(id);
            return conversation ? [{ id, label: conversation.name }] : [];
        });
    }

    async function observe() {
        const scope = foreground();
        if (scope && !shortcuts) refreshShortcuts();
        else if (!scope && shortcuts) releaseShortcuts();
        if ((view && !sameScope(view.scope, scope)) || (working && !sameScope(working.scope, scope))) invalidate();
        if (!scope) { sampled = retryScope = undefined; return; }
        const retry = sameScope(scope, sampled);
        if (retry && !sameScope(scope, retryScope)) return;
        sampled = scope;
        retryScope = undefined;
        if (!scope.channel || scope.guild !== null) return;
        const expected = epoch;
        const observed = await channels(scope.account, [scope.channel]).catch(() => []);
        if (expected !== epoch || !sameScope(scope, foreground())) return;
        if (observed.length !== 1) {
            if (!retry) retryScope = scope;
            return;
        }
        const key = historyPrefix + scope.account;
        const recent = readHistory(read(key));
        const count = historyLimit(settings.recentDmSwitcherHistoryLimit);
        if (recent[0] !== scope.channel || recent.length > count) {
            write(key, [scope.channel, ...recent.filter(id => id !== scope.channel)].slice(0, count));
        }
    }

    function startObservation() {
        if (!enabled() || sampling) return;
        sampling = true;
        void observe().catch(() => { }).then(async () => {
            if (!enabled()) { sampling = false; return; }
            try { await sleep(interval); }
            catch { sampling = false; return; }
            sampling = false;
            startObservation();
        });
    }

    function revoke() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function invalidate() {
        epoch++;
        working = undefined;
        cycle = undefined;
        revoke();
    }

    function refresh() {
        sampled = retryScope = undefined;
        invalidate();
        refreshShortcuts();
        startObservation();
    }

    function run(scope: Scope, task: (current: () => boolean) => Promise<void>, expectedView?: View) {
        if (working || !sameScope(scope, foreground())) return;
        const ticket = working = { scope };
        const current = () => working === ticket && sameScope(scope, foreground()) && (!expectedView || view === expectedView);
        void task(current).catch(() => {
            if (current()) note("Impossible de vérifier les messages privés dans le cache du compte actif.");
        }).finally(() => { if (working === ticket) working = undefined; });
    }

    function show(scope: Scope, title: string, build: (guard: (action: () => void) => () => void) => Section[]) {
        revoke();
        if (!sameScope(scope, foreground())) return;
        const selected: View = view = { scope };
        const guard = (action: () => void) => () => {
            if (view !== selected || working) return;
            if (!sameScope(scope, foreground())) return revoke();
            try { action(); } catch { note("Impossible d’ouvrir les messages privés récents."); }
        };
        try {
            const page = open({ title, sections: build(guard), onClose() { if (view === selected) view = undefined; } });
            if (view === selected && sameScope(scope, foreground())) selected.page = page;
            else page.revoke();
        } catch {
            if (view === selected) revoke();
            note("Impossible d’afficher les messages privés récents.");
        }
    }

    function openConversation(scope: Scope, conversation: Conversation) {
        run(scope, async current => {
            const rows = await channels(scope.account, [conversation.id]);
            if (!current()) return;
            if (rows.length !== 1) return note(missing);
            visit(conversation.id);
        }, view);
    }

    function visit(id: string) {
        revoke();
        try {
            navigate("discord://-/channels/@me/" + id);
            return true;
        } catch { note("Impossible d’ouvrir le lien Discord de ce message privé."); }
        return false;
    }

    function candidates(scope: Scope, history: string[]) {
        const selected = scope.guild === null && scope.channel ? [scope.channel] : [];
        return [...new Set([...selected, ...history])].slice(0, historyLimit(settings.recentDmSwitcherHistoryLimit));
    }

    function consecutive(scope: Scope, previous: Cycle | undefined, at: number) {
        if (!previous || at < previous.at || at - previous.at >= cycleWindow) return;
        if (sameScope(scope, previous.origin)
            || (scope.account === previous.origin.account && scope.guild === null && scope.channel === previous.destination)) return previous;
    }

    function step(direction: 1 | -1, registration: Shortcuts) {
        const scope = foreground();
        if (!scope || working || shortcuts !== registration) return;
        run(scope, async pending => {
            const previous = consecutive(scope, cycle, now());
            const ids = previous?.ids ?? candidates(scope, readHistory(read(historyPrefix + scope.account)));
            const rows = ids.length ? await channels(scope.account, ids) : [];
            if (!pending() || shortcuts !== registration) return;
            const verified = rows.map(row => row.id);
            const previousIndex = previous ? verified.indexOf(previous.destination) : -1;
            const index = previousIndex >= 0 ? previousIndex : verified.indexOf(scope.guild === null ? scope.channel ?? "" : "");
            if (!verified.length || (verified.length === 1 && index === 0)) {
                cycle = undefined;
                return note("Aucun autre message privé récent vérifié.");
            }
            const next = index === -1
                ? (direction === 1 ? 0 : verified.length - 1)
                : (index + direction + verified.length) % verified.length;
            const destination = verified[next];
            if (visit(destination)) cycle = { origin: scope, destination, ids: verified, at: now() };
            else cycle = undefined;
        });
    }

    function releaseShortcuts() {
        const previous = shortcuts;
        shortcuts = undefined;
        cycle = undefined;
        for (const remove of previous?.removers ?? []) {
            try { remove(); } catch { }
        }
    }

    function refreshShortcuts() {
        if (!addShortcut || !foreground() || settings.recentDmSwitcherShortcuts !== true) return releaseShortcuts();
        if (shortcuts || shortcutsUnavailable) return;
        const registration: Shortcuts = shortcuts = { removers: [] };
        try {
            registration.removers.push(addShortcut({ key: "tab", ctrl: true, shift: false, run: () => step(1, registration) }));
            registration.removers.push(addShortcut({ key: "tab", ctrl: true, shift: true, run: () => step(-1, registration) }));
        } catch {
            releaseShortcuts();
            shortcutsUnavailable = true;
            note("Le raccourci Ctrl+Tab est indisponible sur cette version de Sunbird.");
        }
    }

    function showHistory(scope: Scope, recent: Conversation[], offset: number, hasHistory: boolean) {
        show(scope, title, guard => {
            const shown = recent.slice(offset, offset + pageSize);
            const buttons = shown.map(conversation => ({
                label: conversation.label + (conversation.id === scope.channel ? " · ouvert" : ""),
                onPress: guard(() => openConversation(scope, conversation))
            }));
            const sections: Section[] = buttons.length ? [{ type: "buttons", buttons }]
                : [{ type: "text", text: "Aucune conversation récente vérifiée." }];
            const controls: Button[] = [];
            if (offset > 0) controls.push({ label: "Page précédente", onPress: guard(() => showHistory(scope, recent, offset - pageSize, hasHistory)) });
            if (offset + pageSize < recent.length) controls.push({ label: "Page suivante", onPress: guard(() => showHistory(scope, recent, offset + pageSize, hasHistory)) });
            if (hasHistory) controls.push({ label: "Effacer l’historique…", onPress: guard(() => confirmClear(scope, recent, offset)), danger: true });
            if (controls.length) sections.push({ type: "buttons", buttons: controls });
            return sections;
        });
    }

    function confirmClear(scope: Scope, recent: Conversation[], offset: number) {
        show(scope, "Effacer l’historique des messages privés ?", guard => [{
            type: "buttons", buttons: [
                { label: "Effacer l’historique", danger: true, onPress: guard(() => {
                    write(historyPrefix + scope.account, []);
                    invalidate();
                    note("Historique local effacé.");
                }) },
                { label: "Annuler", onPress: guard(() => showHistory(scope, recent, offset, true)) }
            ]
        }]);
    }

    function browse() {
        if (!enabled()) return note("Active les messages privés récents dans les réglages Midnightcord.");
        const scope = foreground();
        if (!scope) return note("Compte Discord actif indisponible.");
        if (working) return;
        cycle = undefined;
        revoke();
        run(scope, async current => {
            const history = readHistory(read(historyPrefix + scope.account));
            const ids = candidates(scope, history);
            const verified = ids.length ? await channels(scope.account, ids) : [];
            if (current()) showHistory(scope, verified, 0, history.length > 0);
        });
    }

    host.onAccountSwitch(accountId => {
        trackedAccount = isSnowflake(accountId) ? accountId : null;
        refresh();
    });
    host.onUnload(() => { active = false; invalidate(); releaseShortcuts(); });
    return {
        title,
        description: "Ouvre les conversations privées vues récemment par le compte actif.",
        get buttons() { return foreground() ? [{ label: openLabel, onPress: browse }] : []; },
        refresh
    };
}
