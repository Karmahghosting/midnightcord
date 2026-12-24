/*
 * Midnightcord port of MessagePeek by prism and justjxke.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { readMessagePeeks, type PeekTarget } from "./message-peek-cache.mts";
import type { MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { accountId: string; channelId: string | null; guildId: string | null; };
type Page = { revoke(): void; };
type Snapshot = { place: Place; page?: Page; displayedAt?: number; target?: PeekTarget; };
type Menu = { target: string; id: string; currentUserId?: string | null; userId?: string; channelId?: string; guildId?: string | null; };
type Switch = { type: "switch"; title: string; description?: string; default: boolean; onChange(): void; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };

interface Host {
    settings: { define(schema: {
        messagePeekEnabled: Switch;
        messagePeekHideMuted: Switch;
        messagePeekOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly messagePeekEnabled: boolean; readonly messagePeekHideMuted: boolean; }; };
    stores?: MessageLogStores;
    ui: {
        addMenuAction?(options: { target: PeekTarget["kind"]; label: string; visible(context: Menu): boolean; onPress(context: Menu): void; }): () => void;
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Aperçu de mes messages privés";
const scopeInterval = 750;
const minute = 60_000;
const previewLifetime = minute;
const day = 24 * 60 * minute;

function relativeTime(timestamp: number, now: number) {
    const elapsed = now - timestamp;
    if (!Number.isFinite(elapsed) || elapsed < -minute) return "";
    if (elapsed < minute) return "À l’instant";
    if (elapsed < 60 * minute) return `${Math.floor(elapsed / minute)} min`;
    if (elapsed < day) return `${Math.floor(elapsed / (60 * minute))} h`;
    if (elapsed < 30 * day) return `${Math.floor(elapsed / day)} j`;
    if (elapsed < 365 * day) return `${Math.floor(elapsed / (30 * day))} mois`;
    const years = Math.floor(elapsed / (365 * day));
    return `${years} an${years === 1 ? "" : "s"}`;
}

export function registerMessagePeek(host: Host, defaults: { enabled?: boolean; hideMuted?: boolean; } = {}, mayShowPreviews?: () => boolean, now = Date.now) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof stores?.sql !== "function" || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const where = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const sleep = host.sleep.bind(host);
    const cache = stores;
    let active = true;
    let account: string | null | undefined;
    let viewed: Snapshot | undefined;
    let pending = false;

    const settings = host.settings.define({
        messagePeekEnabled: { type: "switch", title: "Activer les aperçus des messages privés", default: defaults.enabled === true, onChange: revoke },
        messagePeekHideMuted: {
            type: "switch", title: "Masquer les conversations en sourdine", default: defaults.hideMuted === true, onChange: revoke,
            description: "Quand ce réglage est actif, seules les conversations dont le cache confirme que la sourdine est désactivée sont affichées."
        },
        messagePeekOpen: { type: "button", title, onPress() { browse(); } }
    });

    function foreground(): Place | undefined {
        if (!active || settings.messagePeekEnabled !== true) return;
        try {
            const { currentUserId, channelId, guildId } = where();
            if (mayShowPreviews?.() === false || !isSnowflake(currentUserId) || (account !== undefined && account !== currentUserId)
                || (channelId != null && !isSnowflake(channelId)) || (guildId != null && !isSnowflake(guildId))) return;
            return { accountId: currentUserId, channelId: channelId ?? null, guildId: guildId ?? null };
        } catch { }
    }

    function current(expected: Snapshot) {
        const here = foreground();
        if (viewed !== expected || here?.accountId !== expected.place.accountId
            || here.channelId !== expected.place.channelId || here.guildId !== expected.place.guildId) return false;
        if (expected.displayedAt === undefined) return true;
        const time = now();
        return time >= expected.displayedAt && time - expected.displayedAt < previewLifetime;
    }

    function revoke() {
        const previous = viewed;
        viewed = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function notify(text: string) { try { ui.toast?.(text); } catch { } }

    async function watch(expected: Snapshot) {
        try { while (current(expected)) await sleep(scopeInterval); }
        finally { if (viewed === expected) revoke(); }
    }

    async function load(expected: Snapshot) {
        pending = true;
        try {
            const entries = await readMessagePeeks(cache, expected.place.accountId, settings.messagePeekHideMuted === true, expected.target);
            if (!current(expected)) return;
            if (!entries) return notify("Impossible de vérifier les messages privés du compte actif.");
            const readAt = now();
            const sections: Section[] = entries.flatMap(row => {
                const ago = relativeTime(row.at, readAt);
                return ago ? [{ type: "text", title: `${row.name} · ${ago}`, text: `${row.author} · ${row.preview}` }] : [];
            });
            if (!sections.length) sections.push({ type: "text", text: "Aucun message récent vérifiable dans le cache de ce compte." });
            sections.push({ type: "buttons", buttons: [{ label: "Actualiser", onPress() { if (current(expected)) browse(expected.target); } }] });
            const page = open({ title, sections, onClose() { if (viewed === expected) viewed = undefined; } });
            if (current(expected)) {
                expected.page = page;
                expected.displayedAt = readAt;
                void watch(expected).catch(() => { });
            } else page.revoke();
        } catch {
            if (current(expected)) notify("Impossible d’afficher les aperçus des messages privés.");
        } finally {
            pending = false;
            if (viewed === expected && !expected.page) revoke();
        }
    }

    function browse(target?: PeekTarget) {
        const place = foreground();
        if (!place || pending) return;
        revoke();
        const expected = viewed = { place, target };
        void load(expected);
    }

    const removers: (() => void)[] = [];
    for (const kind of ["user", "channel"] as const) {
        function eligible(context: Menu) {
            const place = foreground();
            return !!place && !place.guildId && !context.guildId && context.target === kind && isSnowflake(context.id)
                && context.currentUserId === place.accountId && context.id !== place.accountId
                && (kind === "user" ? context.userId : context.channelId) === context.id;
        }
        try {
            const remove = ui.addMenuAction?.({
                target: kind, label: "Aperçu du dernier message privé", visible: eligible,
                onPress(context) { if (eligible(context)) browse({ kind, id: context.id }); }
            });
            if (remove) removers.push(remove);
        } catch { }
    }
    host.onAccountSwitch(value => { account = isSnowflake(value) ? value : null; revoke(); });
    host.onUnload(() => {
        active = false;
        revoke();
        for (const remove of removers) { try { remove(); } catch { } }
    });
    return { title: "MessagePeek", description: "Affiche le dernier message des conversations privées présentes dans le cache.",
        buttons: [{ label: title, onPress() { browse(); } }] };
}
