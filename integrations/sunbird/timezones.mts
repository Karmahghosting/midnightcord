/*
 * Midnightcord port of the local Timezones workflow.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type SettingKey = "timezonesEnabled" | "timezonesShowOwnTimezone" | "timezonesTwentyFourHourFormat"
    | "timezonesShowTimezoneInfo" | "timezonesShowMessageHeaderTime";
type Page = { revoke(): void; };
type Section = { type: "text"; text: string; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type CurrentPlace = { currentUserId: string | null; channelId: string | null; };
type MenuContext = { target: string; id: string; userId?: string; currentUserId?: string | null; };
type MessageContext = {
    currentUserId?: string | null;
    channelId?: string | null;
    messageId: string;
    message?: { id: string; channel_id: string; timestamp: string; author: { id: string; }; };
};
type Decoration = (() => void) & { update?(messageId?: string): void; };

export interface TimezoneData {
    names(): string[];
    zone(name: string): {
        name: string;
        utcOffset(timestamp: number): number;
        abbr(timestamp: number): string;
    } | null;
}

type Zone = NonNullable<ReturnType<TimezoneData["zone"]>>;
type ZoneMap = Map<string, string>;

interface Host {
    ui: {
        isNativeDesktopMessageAccessory?: true;
        supportsMessageAccessoryHeader?: boolean;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        currentPlace?(): CurrentPlace;
        addMenuAction?(options: {
            target: "user"; label: string; visible(context: MenuContext): boolean; onPress(context: MenuContext): void;
        }): () => void;
        addMessageAccessory?(options: {
            placement: "header"; render(context: MessageContext): { text: string; } | null;
        }): Decoration;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): Page;
        toast?(text: string): void;
    };
    settings: { define(schema: Record<SettingKey, Switch>): Readonly<Record<SettingKey, boolean>>; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const storagePrefix = "midnightcord.timezones.local.v1:";
const maxContacts = 128;
const maxNames = 1024;
const maxQuery = 72;
const maxResults = 6;
const zoneName = /^[A-Za-z][A-Za-z0-9_+/-]{0,71}$/;
const zonedIso = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/;
const formatTime = (number: number) => String(number).padStart(2, "0");

function normalQuery(input: string) {
    return input.normalize("NFD").replace(/\p{M}/gu, "").replace(/[ _-]+/g, " ").trim().toLowerCase();
}

function messageTime(timestamp: unknown) {
    if (typeof timestamp !== "string" || !zonedIso.test(timestamp)) return;
    const calendar = timestamp.slice(0, 10);
    const day = new Date(calendar + "T00:00:00.000Z");
    if (Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === calendar) return Date.parse(timestamp);
}

function readZones(storage: NonNullable<Host["storage"]>, knownNames: ReadonlySet<string>, account: string) {
    const raw = storage.get(storagePrefix + account);
    if (raw === undefined) return new Map<string, string>();
    if (!Array.isArray(raw) || raw.length > maxContacts) throw new Error();
    const pairs = new Map<string, string>();
    for (const row of raw) {
        if (!Array.isArray(row) || row.length !== 2 || !isSnowflake(row[0]) || pairs.has(row[0])) throw new Error();
        const zone = row[1];
        if (typeof zone !== "string" || !knownNames.has(zone)) throw new Error();
        pairs.set(row[0], zone);
    }
    return pairs;
}

function displayAt(zone: Zone, milliseconds: number, twentyFourHours: boolean, showZone: boolean): string | undefined {
    if (!Number.isFinite(milliseconds)) return;
    const offset = zone.utcOffset(milliseconds);
    if (!Number.isFinite(offset) || Math.abs(offset) > 24 * 60) return;
    // The documented Moment Timezone API returns minutes west of UTC.
    const wallClock = new Date(milliseconds - offset * 60_000);
    const hours = wallClock.getUTCHours();
    const minutes = wallClock.getUTCMinutes();
    if (!Number.isFinite(hours)) return;
    const time = twentyFourHours ? formatTime(hours) + ":" + formatTime(minutes)
        : (hours % 12 || 12) + ":" + formatTime(minutes) + (hours < 12 ? " AM" : " PM");
    if (!showZone) return time;
    const short = zone.abbr(milliseconds);
    return time + " " + (typeof short === "string" && /^[A-Za-z0-9+:-]{1,10}$/.test(short) ? short : zone.name);
}

export function registerTimezones(host: Host, data: TimezoneData, defaults: {
    enabled?: boolean;
    showOwnTimezone?: boolean;
    twentyFourHourFormat?: boolean;
    showTimezoneInfo?: boolean;
    showMessageHeaderTime?: boolean;
} = {}, now = Date.now) {
    const { ui, storage } = host;
    if (ui.supportsRevocablePageInput !== true || typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.toast !== "function"
        || typeof storage?.get !== "function" || typeof storage.set !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof data.names !== "function" || typeof data.zone !== "function") return;
    const canDrawHeader = typeof ui.addMessageAccessory === "function"
        && (ui.isNativeDesktopMessageAccessory !== true || ui.supportsMessageAccessoryHeader === true);

    const currentPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const toast = ui.toast.bind(ui);
    let active = true;
    let trackedAccount: string | null | undefined;
    let local: { account: string; zones?: ZoneMap; } | undefined;
    let shown: { ticket: object; page: Page; } | undefined;
    let accessory: Decoration | undefined;
    let names: Set<string> | undefined;
    let searchIndex: { name: string; normalized: string; city: string; }[] | undefined;
    const resolved = new Map<string, Zone | null>();
    const settings = host.settings.define({
        timezonesEnabled: {
            type: "switch", title: "Activer les fuseaux horaires locaux", default: defaults.enabled === true, onChange: refresh
        },
        timezonesShowOwnTimezone: {
            type: "switch", title: "Afficher mon fuseau sur mes messages", default: defaults.showOwnTimezone !== false, onChange: refresh
        },
        timezonesTwentyFourHourFormat: {
            type: "switch", title: "Afficher les heures au format 24 h", default: defaults.twentyFourHourFormat === true, onChange: refresh
        },
        timezonesShowTimezoneInfo: {
            type: "switch", title: "Afficher le fuseau à côté de l’heure", default: defaults.showTimezoneInfo !== false, onChange: refresh
        },
        timezonesShowMessageHeaderTime: {
            type: "switch", title: "Afficher l’heure locale dans l’en-tête du message", default: defaults.showMessageHeaderTime !== false, onChange: refresh
        }
    });

    function place() {
        if (!active || settings.timezonesEnabled !== true) return;
        try {
            const where = currentPlace();
            if (isSnowflake(where?.currentUserId) && (trackedAccount === undefined || trackedAccount === where.currentUserId)) return where;
        } catch { }
    }

    function closePage() {
        const previous = shown;
        shown = undefined;
        previous?.page.revoke();
    }

    function refresh() {
        if (settings.timezonesEnabled !== true) {
            local = undefined;
            closePage();
        }
        accessory?.update?.();
    }

    function zones(account: string) {
        if (local?.account !== account) {
            local = { account };
            try { local.zones = readZones(storage!, catalog(), account); }
            catch { }
        }
        return local.zones;
    }

    function catalog() {
        return names ??= new Set(data.names().slice(0, maxNames).filter(name => typeof name === "string" && zoneName.test(name)));
    }

    function lookupZone(name: string) {
        if (!zoneName.test(name)) return;
        if (resolved.has(name)) return resolved.get(name) || undefined;
        const entry = data.zone(name);
        const zone = entry && catalog().has(entry.name) ? entry : null;
        if (resolved.size >= maxNames) resolved.clear();
        resolved.set(name, zone);
        return zone || undefined;
    }

    function results(value: string) {
        const exact = lookupZone(value.trim());
        if (exact) return [exact];
        const query = normalQuery(value);
        if (!query) return [];
        searchIndex ??= Array.from(catalog(), name => ({
            name, normalized: normalQuery(name), city: normalQuery(name.slice(name.lastIndexOf("/") + 1))
        }));
        const matches = searchIndex.map(entry => ({
            name: entry.name, rank: entry.city === query ? 0
                : entry.normalized.startsWith(query) || entry.city.startsWith(query) ? 1
                : entry.normalized.includes(query) ? 2 : 3
        })).filter(entry => entry.rank < 3)
            .sort((a, b) => a.rank - b.rank || (a.name < b.name ? -1 : a.name === b.name ? 0 : 1))
            .slice(0, maxResults);
        return matches.map(entry => lookupZone(entry.name)).filter(zone => zone !== undefined);
    }

    function save(account: string, user: string, zone?: Zone) {
        if (place()?.currentUserId !== account) return;
        const before = zones(account);
        if (!before) { toast("Impossible de lire les fuseaux locaux enregistrés."); return; }
        if (!zone && !before.has(user)) return;
        if (zone && !before.has(user) && before.size >= maxContacts) {
            toast("Ce compte a atteint la limite de 128 fuseaux enregistrés.");
            return;
        }
        const next = new Map(before);
        if (zone) next.set(user, zone.name);
        else next.delete(user);
        try {
            storage!.set(storagePrefix + account, Array.from(next));
        } catch {
            toast("Impossible d’enregistrer le fuseau local.");
            return;
        }
        local = { account, zones: next };
        closePage();
        refresh();
        toast(zone ? "Fuseau local enregistré." : "Fuseau local supprimé.");
    }

    function showEditor(account: string, user: string, query = "", options: Zone[] = []) {
        if (place()?.currentUserId !== account) return;
        const entries = zones(account);
        if (!entries) { toast("Impossible de lire les fuseaux locaux enregistrés."); return; }
        const existing = entries.get(user);
        const ticket = {};
        const current = () => shown?.ticket === ticket && place()?.currentUserId === account;
        const format = (zone: Zone) => displayAt(zone, now(), settings.timezonesTwentyFourHourFormat, true);
        const headings: Section[] = [
            { type: "text", text: existing ? "Fuseau enregistré : " + existing
                : "Choisis le fuseau à associer à cet utilisateur sur cet appareil." },
            {
                type: "input", label: "Chercher un fuseau, par exemple Europe/Paris", initial: query || existing || "",
                maxLength: maxQuery,
                onSubmit(value) {
                    if (!current() || typeof value !== "string" || value.length > maxQuery || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) return;
                    try { showEditor(account, user, value, results(value)); }
                    catch { toast("La liste des fuseaux est indisponible."); }
                }
            }
        ];
        for (const zone of options) {
            const sample = format(zone);
            headings.push({ type: "buttons", buttons: [{
                label: sample ? zone.name + " · " + sample : zone.name,
                onPress() { if (current()) save(account, user, zone); }
            }] });
        }
        if (query && !options.length) headings.push({ type: "text", text: "Aucun fuseau ne correspond à cette recherche." });
        if (existing) headings.push({ type: "buttons", buttons: [{
            label: "Retirer le fuseau enregistré", onPress() { if (current()) save(account, user); }
        }] });

        closePage();
        shown = {
            ticket,
            page: open({
                title: "Fuseau horaire local",
                sections: headings,
                ...(ui.supportsRevocablePageOnClose === true && { onClose() {
                    if (shown?.ticket === ticket) shown = undefined;
                } })
            })
        };
    }

    function selected(context: MenuContext) {
        const account = place()?.currentUserId;
        if (account && context.target === "user" && isSnowflake(context.id)
            && (context.userId === undefined || context.userId === context.id)
            && (context.currentUserId == null || context.currentUserId === account)) return account;
    }

    const removeMenu = ui.addMenuAction({
        target: "user", label: "Régler le fuseau horaire local", visible: context => Boolean(selected(context)),
        onPress(context) {
            const account = selected(context);
            if (!account) return;
            try { showEditor(account, context.id); }
            catch { toast("Impossible d’ouvrir les fuseaux horaires."); }
        }
    });
    accessory = canDrawHeader ? ui.addMessageAccessory!({
        placement: "header",
        render(context) {
            const state = place();
            const { message } = context;
            if (!state?.currentUserId || !isSnowflake(state.channelId) || !settings.timezonesShowMessageHeaderTime
                || !isSnowflake(context.messageId) || message?.id !== context.messageId || message.channel_id !== state.channelId
                || (context.channelId != null && context.channelId !== state.channelId)
                || (context.currentUserId != null && context.currentUserId !== state.currentUserId)
                || !isSnowflake(message.author?.id) || (message.author.id === state.currentUserId && !settings.timezonesShowOwnTimezone)) return null;
            const timestamp = messageTime(message.timestamp);
            if (timestamp === undefined) return null;
            const name = zones(state.currentUserId)?.get(message.author.id);
            if (!name) return null;
            try {
                const zone = lookupZone(name);
                if (!zone) return null;
                const text = displayAt(zone, timestamp, settings.timezonesTwentyFourHourFormat, settings.timezonesShowTimezoneInfo);
                return text ? { text: "(" + text + ")" } : null;
            } catch { return null; }
        }
    }) : undefined;

    host.onAccountSwitch(id => {
        trackedAccount = isSnowflake(id) ? id : null;
        local = undefined;
        closePage();
        refresh();
    });
    host.onUnload(() => {
        if (!active) return;
        active = false;
        local = undefined;
        closePage();
        try { removeMenu(); } finally { accessory?.(); }
        accessory = undefined;
    });
    return {
        title: "Timezones",
        description: canDrawHeader ? "Affiche l’heure locale des auteurs selon les fuseaux attribués sur cet appareil."
            : "Gère les fuseaux horaires attribués aux utilisateurs sur cet appareil."
    };
}
