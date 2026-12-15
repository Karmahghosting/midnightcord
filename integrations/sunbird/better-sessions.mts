/*
 * Midnightcord port of BetterSessions for Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sha256 } from "@noble/hashes/sha2";
import { hex } from "@scure/base";

import * as classicMonitor from "../../src/midnightcordplugins/betterSessions/monitor.ts";
import { isSnowflake } from "./portable-settings.mjs";

const { SessionMonitor, checkIntervalMs, sessionKey } =
    (Reflect.get(classicMonitor, "default") as typeof classicMonitor | undefined) ?? classicMonitor;

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type NumberSetting = { type: "number"; title: string; default: number; onChange(): void; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(value: string): void; };
type Page = { revoke(): void; };
type Panel = { account: string; offset: number; edit?: string; page?: Page; };
type Response = { status: number; ok: boolean; text(): string | Promise<string>; };
type Defaults = { enabled?: boolean; backgroundCheck?: boolean; checkInterval?: number; };

interface Host {
    settings: { define(schema: {
        betterSessionsEnabled: Switch;
        betterSessionsBackgroundCheck: Switch;
        betterSessionsCheckInterval: NumberSetting;
        betterSessionsOpen: { type: "button"; title: string; onPress(): void; };
    }): Readonly<{ betterSessionsEnabled: boolean; betterSessionsBackgroundCheck: boolean; betterSessionsCheckInterval: number; }>; };
    discord?: {
        getForForeground?(account: string, path: string): Promise<Response>;
        canReadForForeground?(path: string): boolean;
    };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    ui: {
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        currentPlace?(): { currentUserId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        notify?(options: { title: string; body: string; durationMs: number; onPress(): void; }): () => void;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Appareils et sessions";
const prefix = "midnightcord.sessions.local.v1:";
const sessionsPath = "/auth/sessions";
const maxRows = 500;
const maxBody = 192_000;
const maxSaved = 112_000;
const maxName = 80;
const pageSize = 6;
const minute = 60_000;
const day = 86_400_000;
const labelControls = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/gu;
const safeHash = /^[A-Za-z0-9._+/=-]{1,256}$/;
const digestKey = /^[a-f0-9]{64}$/;

function label(value: unknown, max: number) {
    return typeof value === "string" ? value.replace(labelControls, "").trim().slice(0, max).replace(/[\uD800-\uDBFF]$/u, "") : "";
}

function pseudonym(account: string, hash: string) {
    const bytes = Uint8Array.from(prefix + account + ":" + hash, character => character.charCodeAt(0));
    try { return hex.encode(sha256(bytes)); }
    finally { bytes.fill(0); }
}

function sessionRows(body: string, account: string) {
    if (typeof body !== "string" || body.length > maxBody) throw new Error();
    const rows = JSON.parse(body)?.user_sessions;
    if (!Array.isArray(rows) || rows.length > maxRows) throw new Error();
    return rows.map(row => {
        if (typeof row?.id_hash !== "string" || row.id_hash.length > 256 || !safeHash.test(row.id_hash)
            || /[\r\n]/.test(row.id_hash) || !row.client_info) throw new Error();
        const { os, platform, location } = row.client_info;
        return {
            id_hash: pseudonym(account, row.id_hash),
            approx_last_used_time: typeof row.approx_last_used_time === "string" && row.approx_last_used_time.length <= 60
                ? row.approx_last_used_time : "",
            client_info: { os: label(os, 80), platform: label(platform, 80), location: label(location, 100) }
        };
    });
}

function restoreNames(raw: unknown) {
    if (raw === undefined || raw === null) return;
    if (typeof raw !== "string" || raw.length > maxSaved) throw new Error();
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 1 || typeof parsed.initialized !== "boolean" || !Array.isArray(parsed.sessions)
        || parsed.sessions.length > maxRows) throw new Error();
    const sessions = new Map<string, { name: string; isNew: boolean; }>();
    for (const row of parsed.sessions) {
        if (!Array.isArray(row) || row.length !== 3 || typeof row[0] !== "string" || row[0].length !== 64
            || !digestKey.test(row[0]) || sessions.has(row[0]) || typeof row[1] !== "string" || typeof row[2] !== "boolean") {
            throw new Error();
        }
        sessions.set(row[0], { name: label(row[1], maxName), isNew: row[2] });
    }
    return { version: 1, initialized: parsed.initialized, sessions };
}

export function registerBetterSessions(host: Host, defaults: Defaults = {}, now = Date.now) {
    const { discord, ui, storage } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof discord?.getForForeground !== "function" || typeof storage?.get !== "function" || typeof storage.set !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    try {
        const canRead = discord.canReadForForeground;
        if (canRead !== undefined && canRead.call(discord, sessionsPath) !== true) return;
    } catch { return; }
    const here = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const listSessions = discord.getForForeground.bind(discord);
    const canMonitor = typeof host.sleep === "function" && typeof ui.notify === "function";
    let active = true;
    let knownAccount: string | null | undefined;
    let panel: Panel | undefined;
    let snooze = false;
    let generation = 0;
    let lastCheck: number | undefined;
    let cooldown = 0;
    let cancelNotice: (() => void) | undefined;

    const settings = host.settings.define({
        betterSessionsEnabled: { type: "switch", title: "Gérer les appareils Discord", default: defaults.enabled === true, onChange: refresh },
        betterSessionsBackgroundCheck: {
            type: "switch", title: "Détecter les nouveaux appareils en arrière-plan",
            default: canMonitor && defaults.backgroundCheck === true, onChange: refresh
        },
        betterSessionsCheckInterval: {
            type: "number", title: "Intervalle de vérification en minutes (5 à 1 440)",
            default: checkIntervalMs(defaults.checkInterval ?? 20) / minute, onChange: refresh
        },
        betterSessionsOpen: { type: "button", title, onPress: browse }
    });

    function foreground() {
        if (!active || settings.betterSessionsEnabled !== true) return;
        try {
            const id = here().currentUserId;
            if (isSnowflake(id) && (knownAccount === undefined || knownAccount === id)) return id;
        } catch { }
    }

    function background() {
        return active && canMonitor && settings.betterSessionsEnabled === true && settings.betterSessionsBackgroundCheck === true;
    }

    function due() {
        return Math.max(cooldown, lastCheck === undefined ? 0 : lastCheck + checkIntervalMs(settings.betterSessionsCheckInterval));
    }

    function clearNotice() {
        const previous = cancelNotice;
        cancelNotice = undefined;
        try { previous?.(); } catch { }
    }

    const monitor = new SessionMonitor({
        currentAccount: () => foreground() ?? null,
        async read(key) { return restoreNames(storage.get(prefix + key)); },
        async write(key, value) {
            const account = foreground();
            if (!account || key !== sessionKey(account)) return;
            storage.set(prefix + key, JSON.stringify({
                version: 1, initialized: value.initialized,
                sessions: [...value.sessions].map(([id, entry]) => [id, label(entry.name, maxName), entry.isNew])
            }));
        },
        async fetch() {
            const account = foreground();
            if (!account || now() < cooldown) throw new Error();
            const captured = generation;
            const current = () => generation === captured && foreground() === account;
            try {
                const response = await listSessions(account, sessionsPath);
                if (!current()) throw new Error();
                if (response.status === 429) {
                    const retry = await response.text();
                    if (!current()) throw new Error();
                    if (typeof retry === "string" && retry.length <= 2_048) {
                        try {
                            const seconds = JSON.parse(retry)?.retry_after;
                            if (typeof seconds === "number" && Number.isFinite(seconds)) {
                                cooldown = now() + Math.min(day, Math.max(minute, Math.ceil(seconds * 1000)));
                            }
                        } catch { }
                    }
                    if (cooldown <= now()) cooldown = now() + minute;
                    throw new Error();
                }
                if (!response.ok || response.status !== 200) throw new Error();
                const body = await response.text();
                if (!current()) throw new Error();
                return sessionRows(body, account);
            } finally {
                if (current()) lastCheck = now();
            }
        },
        notify(account) {
            if (!active || foreground() !== account || !ui.notify) return;
            const captured = generation;
            clearNotice();
            try {
                cancelNotice = ui.notify({
                    title: "BetterSessions", body: "Une nouvelle session Discord a été détectée. Consulte tes appareils.",
                    durationMs: 8_000, onPress() { if (generation === captured && foreground() === account) browse(); }
                });
            } catch { }
        }
    });

    function forgetPanel() {
        const previous = panel;
        panel = undefined;
        try { previous?.page?.revoke(); } catch { }
        if (previous && !background()) { generation++; monitor.stop(); }
    }

    function show(view: Panel) {
        if (panel !== view || foreground() !== view.account) return;
        const snapshot = monitor.getSnapshot();
        const previous = view.page;
        view.page = undefined;
        try { previous?.revoke(); } catch { }
        let mounted: Page;
        const owns = () => panel === view && view.page === mounted && foreground() === view.account;
        const views = snapshot.accountId === view.account ? snapshot : undefined;
        const rows = views?.sessions ?? [];
        const sections: Section[] = [];
        const selected = rows.find(row => row.id_hash === view.edit);

        if (view.edit && selected && ui.supportsRevocablePageInput === true) {
            sections.push({
                type: "input", label: "Nom local de cet appareil", initial: views?.saved.get(view.edit)?.name ?? "", maxLength: maxName,
                onSubmit(value) {
                    if (!owns() || view.edit !== selected.id_hash) return;
                    view.edit = undefined;
                    void monitor.rename(view.account, selected.id_hash, label(value, maxName));
                }
            });
            sections.push({ type: "buttons", buttons: [{ label: "Retour", onPress() { if (owns()) { view.edit = undefined; show(view); } } }] });
        } else {
            view.edit = undefined;
            const offset = Math.min(view.offset, Math.max(0, Math.floor((rows.length - 1) / pageSize) * pageSize));
            view.offset = offset;
            const controls: Button[] = [{ label: "Actualiser", onPress() { if (owns()) check(view.account); } }];
            if (rows.some(row => views?.saved.get(row.id_hash)?.isNew)) {
                controls.push({ label: "Marquer comme vues", onPress() { if (owns()) void monitor.markSeen(view.account); } });
            }
            sections.push({ type: "buttons", buttons: controls });
            if (views?.loading || !views) sections.push({ type: "text", text: "Vérification des sessions…" });
            else if (views.error) sections.push({
                type: "text", text: now() < cooldown ? "Discord limite temporairement les vérifications. Réessaie plus tard." : views.error
            });
            else if (!rows.length) sections.push({ type: "text", text: "Aucune session disponible." });
            for (const row of rows.slice(offset, offset + pageSize)) {
                const saved = views?.saved.get(row.id_hash);
                const { os, platform, location } = row.client_info;
                const device = [os, platform].filter(Boolean).join(" · ") || "Appareil inconnu";
                const date = Number.isFinite(row.approx_last_used_time.getTime()) ? row.approx_last_used_time.toLocaleString() : "Date indisponible";
                sections.push({ type: "text", title: (saved?.name || device) + (saved?.isNew ? " · Nouvelle session" : ""),
                    text: [saved?.name ? device : "", location, "Dernière utilisation estimée · " + date].filter(Boolean).join("\n") });
                if (ui.supportsRevocablePageInput === true) sections.push({
                    type: "buttons", buttons: [{ label: "Renommer", onPress() { if (owns()) { view.edit = row.id_hash; show(view); } } }]
                });
            }
            const navigation: Button[] = [];
            if (offset > 0) navigation.push({ label: "Précédente", onPress() { if (owns()) { view.offset -= pageSize; show(view); } } });
            if (offset + pageSize < rows.length) navigation.push({ label: "Suivante", onPress() { if (owns()) { view.offset += pageSize; show(view); } } });
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
        }

        try {
            mounted = open({ title, sections, onClose() { if (mounted && owns()) forgetPanel(); } });
            if (panel === view && foreground() === view.account) view.page = mounted;
            else mounted.revoke();
        } catch {
            if (panel === view) forgetPanel();
            ui.toast?.("Impossible d’afficher les appareils.");
        }
    }

    const unwatch = monitor.subscribe(() => {
        if (panel) show(panel);
    });

    function check(account: string) {
        if (foreground() !== account) return;
        const previous = monitor.getSnapshot();
        if (previous.accountId !== account || !previous.ready && !previous.loading) void monitor.activate(account);
        else if (!previous.loading) void monitor.refresh();
    }

    function browse() {
        const account = foreground();
        if (!account) {
            ui.toast?.("Active BetterSessions et connecte-toi à Discord pour voir tes appareils.");
            return;
        }
        if (panel?.account === account) { show(panel); return; }
        forgetPanel();
        const view: Panel = { account, offset: 0 };
        panel = view;
        check(account);
        if (panel === view && !view.page) show(view);
    }

    function schedule() {
        if (!background() || snooze || !host.sleep) return;
        const step = monitor.getSnapshot().loading ? minute : Math.min(minute, Math.max(1_000, due() - now()));
        snooze = true;
        void host.sleep(step).then(() => {
            snooze = false;
            if (!background()) return;
            const account = foreground();
            if (account && now() >= due()) check(account);
            schedule();
        }, () => { snooze = false; });
    }

    function refresh() {
        if (!foreground()) forgetPanel();
        if (!background() && !panel) {
            if (monitor.getSnapshot().accountId !== null) { generation++; monitor.stop(); }
            clearNotice();
        }
        if (background()) {
            const account = foreground();
            if (account && now() >= due()) check(account);
            schedule();
        }
    }

    host.onAccountSwitch(account => {
        knownAccount = isSnowflake(account) ? account : null;
        generation++;
        lastCheck = undefined;
        cooldown = 0;
        forgetPanel();
        clearNotice();
        monitor.stop();
        refresh();
    });
    host.onUnload(() => {
        active = false;
        generation++;
        unwatch();
        forgetPanel();
        clearNotice();
        monitor.stop();
    });

    return {
        title: "BetterSessions",
        description: "Retrouve tes appareils Discord, donne-leur un nom local et détecte les nouvelles sessions.",
        buttons: [{ label: title, onPress: browse }],
        refresh
    };
}
