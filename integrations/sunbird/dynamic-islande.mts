/*
 * Midnightcord port of DynamicIslande.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sunbirdAccountLocation } from "./command-account.mts";
import { createMemberVoiceCount, type MemberVoiceCountHost } from "./member-count-voice.mts";
import { logCacheDocument, logScopeArgs, verifiedVoiceOrStageLogChannel } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Button = { label: string; icon?: string; danger?: boolean; onPress(): void; };
type VoiceAction = "toggleMute" | "toggleDeafen" | "leave";
type Panel = {
    title: string; subtitle?: string; buttons: Button[];
    progress?: { value: number; start: string; end: string; };
};
export type IslandPlayback = { account: string; service: string; playing: boolean; panel: Panel; };
export type IslandVoice = {
    account: string; session: string; channel: string | null;
    muted?: boolean; deafened?: boolean; sharing?: boolean;
};
type Switch = { type: "switch"; default: boolean; title: string; onChange(): void; };
type SettingsButton = { type: "button"; title: string; onPress(): void; };
type FloatingSection = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; };
type FloatingPanel = {
    title: string; sections: FloatingSection[]; width: number; maxHeight: number;
    minimizable: false; closable: true;
};
type Corner = { x: number; y: number; };
type FloatingHandle = { update(panel: FloatingPanel): boolean; close(): boolean; };
type View = { account: string; update(panel: Panel): boolean; close(): void; };
type Settings = {
    dynamicIslandeEnabled: boolean;
    dynamicIslandeKeepVisible: boolean;
    dynamicIslandeSpotify: boolean;
    dynamicIslandeSpotifyPanel: boolean;
    dynamicIslandeVoice: boolean;
    dynamicIslandeCallControls: boolean;
    dynamicIslandeCallParticipants: boolean;
    dynamicIslandeShare: boolean;
    dynamicIslandeNotifications: boolean;
};
type Preferences = {
    enabled?: boolean; keepIslandVisible?: boolean; showSpotifyIsland?: boolean; showSpotifyPanel?: boolean;
    showVoiceIsland?: boolean; showCallControls?: boolean; showCallParticipants?: boolean;
    showScreenShareIsland?: boolean; morphNotifications?: boolean;
};
interface Host {
    platform?: string;
    gateway?: MemberVoiceCountHost["gateway"];
    hook?: MemberVoiceCountHost["hook"];
    stores?: MemberVoiceCountHost["stores"];
    on?(signal: unknown, handler: () => void): void;
    settings: { define(schema: Record<keyof Settings, Switch> & { dynamicIslandeReopen?: SettingsButton; }): Readonly<Settings>; };
    discord?: { foregroundUser?(): string | null; voice?(action: VoiceAction): Promise<void>; };
    ui: Omit<MemberVoiceCountHost["ui"], "currentPlace"> & {
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; };
        toast?(message: string): void;
        addUserPanel?(panel: Panel): (() => void) & { update(panel: Panel): void; };
        showFloatingPanel?(options: FloatingPanel & Partial<Corner> & {
            onClose(): void; onMove(x: number, y: number): void;
        }): FloatingHandle;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    sleep?(milliseconds: number): Promise<void>;
}

type Activity = { id: "share" | "spotify" | "voice"; label: string; panel: Omit<Panel, "buttons">; controls?: Button[]; };
type Voice = Omit<IslandVoice, "channel" | "sharing"> & { channel: string; startedAt?: number; };
const title = "Dynamic Island";
const cues = new Map([
    ["Nouvelle mention Discord", "Nouvelle mention"],
    ["Nouveau message privé Discord", "Nouveau message privé"],
    ["Nouvelle réponse Discord", "Nouvelle réponse"]
]);
const persistent = 60_000;
const shareTick = 1_000;
const cueTime = 6_000;
const spotifyIdle = 30_000;
const maxLabels = 5;
const rosterQuery = verifiedVoiceOrStageLogChannel + `
, roster AS (
    SELECT value AS id, ${logCacheDocument} AS doc FROM JSON_EACH(?5)
    JOIN members ON members.k = SUBSTR('00000000000000000000' || ?4, -20)
        || ':' || SUBSTR('00000000000000000000' || value, -20)
    WHERE JSON_EACH.type = 'text' AND EXISTS (SELECT 1 FROM scope)
)
SELECT id, JSON_EXTRACT(doc, '$.nick') AS nick, JSON_EXTRACT(doc, '$.user.global_name') AS globalName,
    JSON_EXTRACT(doc, '$.user.username') AS username FROM roster
WHERE COALESCE(JSON_EXTRACT(doc, '$.user_id'), JSON_EXTRACT(doc, '$.user.id')) = id
    AND COALESCE(JSON_EXTRACT(doc, '$.user.id'), id) = id
    AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
LIMIT 6`;
type Member = { id?: unknown; nick?: unknown; globalName?: unknown; username?: unknown; };
type Listing = { call: Voice; guild: string; members: string[]; expiresAt: number; text?: string; };
const startupDelays = [250, 500, 1_000, 2_000, 4_000];
const buttonPaths = new Map([
    ["Développer", "m6 9 6 6 6-6"], ["Réduire", "m6 15 6-6 6 6"], ["Fermer l’alerte", "m6 6 12 12M6 18 18 6"],
    ["Couper le micro", "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0m-7 7v4M9 22h6"],
    ["Réactiver le micro", "M10 3a3 3 0 0 1 5 2v6M9 9v3a3 3 0 0 0 4 3M5 11a7 7 0 0 0 12 5M19 11v1m-7 6v4M9 22h6M3 3l18 18"],
    ["Couper le son", "M3 17v-5a9 9 0 0 1 18 0v5M3 14h4v7H5a2 2 0 0 1-2-2zM21 14h-4v7h2a2 2 0 0 0 2-2z"],
    ["Réactiver le son", "M3 17v-5a9 9 0 0 1 2-5m3-3a9 9 0 0 1 13 8v5M3 14h4v7H5a2 2 0 0 1-2-2zM21 14h-4v2M3 3l18 18"],
    ["Quitter l’appel", "M2 14c0-8 20-8 20 0v2l-5 1-1-4a14 14 0 0 0-8 0l-1 4-5-1z"],
    ["Activité suivante", "M4 12h15m-6-6 6 6-6 6"], ["Précédent", "M5 5v14m14 0L8 12l11-7z"],
    ["Suivant", "M19 5v14M5 5l11 7-11 7z"], ["Pause", "M9 5v14m6-14v14"], ["Lire", "m8 5 11 7-11 7z"]
]);

function buttonIcon(label: string) {
    const path = buttonPaths.get(label);
    if (path) return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
}

function duration(elapsed: number) {
    const seconds = Math.max(0, Math.floor(elapsed / 1_000));
    const part = (seconds % 60).toString().padStart(2, "0");
    const hours = Math.floor(seconds / 3_600);
    return hours ? `${hours}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${part}`
        : `${Math.floor(seconds / 60)}:${part}`;
}

export function registerDynamicIslande(host: Host, defaults: Preferences = {}, now = Date.now) {
    const { ui } = host;
    const accountLocation = sunbirdAccountLocation(host);
    const addPanel = typeof ui.addUserPanel === "function" ? ui.addUserPanel.bind(ui) : undefined;
    let openFloating = typeof ui.showFloatingPanel === "function" ? ui.showFloatingPanel.bind(ui) : undefined;
    if (host.platform !== "windows" || typeof accountLocation.currentPlace !== "function" || (!addPanel && !openFloating)
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const place = accountLocation.currentPlace.bind(accountLocation);
    const sleep = host.sleep.bind(host);
    let active = true;
    let switched: string | null | undefined;
    let selected: Activity["id"] | undefined;
    let view: View | undefined;
    let closedFor: string | undefined;
    let corner: Corner | undefined;
    let voice: Voice | undefined;
    let pendingVoice: Voice | undefined;
    let playback: IslandPlayback | undefined;
    let pausedAt: number | undefined;
    let cue: { account: string; label: string; until: number; } | undefined;
    let wake: { at: number; } | undefined;
    let idleStartup: object | undefined;
    let presented: object | undefined;
    let expanded = false;
    let listing: Listing | undefined;
    let redrawPlayback: (() => void) | undefined;
    const roster = createMemberVoiceCount({
        ...host, onAccountSwitch(handler) { host.onAccountSwitch?.(account => handler(account ?? "")); }
    }, () => active && settings.dynamicIslandeEnabled
        && settings.dynamicIslandeVoice && settings.dynamicIslandeCallParticipants, false);
    const settings = host.settings.define({
        dynamicIslandeEnabled: { type: "switch", default: defaults.enabled === true, title, onChange: change },
        dynamicIslandeKeepVisible: { type: "switch", default: defaults.keepIslandVisible === true, title: "Garder Dynamic Island affichée au repos", onChange: change },
        dynamicIslandeSpotify: { type: "switch", default: defaults.showSpotifyIsland !== false, title: "Afficher Spotify dans Dynamic Island", onChange: change },
        dynamicIslandeSpotifyPanel: { type: "switch", default: defaults.showSpotifyPanel === true, title: "Garder aussi le lecteur Spotify séparé", onChange: change },
        dynamicIslandeVoice: { type: "switch", default: defaults.showVoiceIsland !== false, title: "Afficher mon appel vocal dans Dynamic Island", onChange: change },
        dynamicIslandeCallControls: {
            type: "switch", default: defaults.showCallControls !== false,
            title: "Afficher les commandes du micro, du son et de déconnexion dans Dynamic Island", onChange: change
        },
        dynamicIslandeCallParticipants: {
            type: "switch", default: defaults.showCallParticipants !== false,
            title: "Afficher les participants du salon vocal visible dans le panneau développé, hors partage", onChange: change
        },
        dynamicIslandeShare: { type: "switch", default: defaults.showScreenShareIsland !== false, title: "Afficher mon partage d’écran dans Dynamic Island", onChange: change },
        dynamicIslandeNotifications: {
            type: "switch", default: defaults.morphNotifications !== false,
            title: "Afficher les alertes Midnightcord de mentions et de DM dans Dynamic Island", onChange: change
        },
        ...(openFloating && {
            dynamicIslandeReopen: { type: "button" as const, title: "Réafficher Dynamic Island", onPress: reopen }
        })
    });

    function foreground() {
        if (!active || settings.dynamicIslandeEnabled !== true) return;
        try {
            const id = place().currentUserId;
            if (isSnowflake(id) && (switched === undefined || switched === id)) return id;
        } catch { }
    }

    function remove() {
        listing = undefined;
        const handle = view;
        view = undefined;
        presented = undefined;
        wake = undefined;
        try { handle?.close(); } catch { }
    }

    function reset() {
        voice = undefined;
        pendingVoice = undefined;
        playback = undefined;
        cue = undefined;
        pausedAt = undefined;
        selected = undefined;
        expanded = false;
        closedFor = undefined;
        remove();
    }

    function reopen() {
        if (!foreground()) return;
        closedFor = undefined;
        renderWhenReady();
        redrawPlayback?.();
    }

    function markClosed(account: string) {
        remove();
        closedFor = account;
        expanded = false;
        redrawPlayback?.();
    }

    function floatingPanel(panel: Panel): FloatingPanel {
        const sections: FloatingSection[] = [];
        if (panel.subtitle) sections.push({ type: "text", text: panel.subtitle });
        if (expanded && panel.progress) sections.push({
            type: "text", text: panel.progress.start + " / " + panel.progress.end
        });
        sections.push({ type: "buttons", buttons: panel.buttons });
        return {
            title: panel.title, sections, width: expanded ? 408 : cue ? 392 : 336,
            maxHeight: expanded ? 260 : 154, minimizable: false, closable: true
        };
    }

    function createView(account: string, panel: Panel): View | undefined {
        if (openFloating) {
            let provisional: FloatingHandle | undefined;
            try {
                const initial = floatingPanel(panel);
                let floatingView: View | undefined;
                const handle = provisional = openFloating({
                    ...initial, ...corner,
                    onClose() { if (floatingView && view === floatingView) markClosed(account); },
                    onMove(x, y) {
                        if (floatingView && view === floatingView && foreground() === account
                            && Number.isFinite(x) && Number.isFinite(y)) corner = { x, y };
                    }
                });
                floatingView = {
                    account,
                    update(next) { return handle.update(floatingPanel(next)); },
                    close() { handle.close(); }
                };
                // Sunbird exposes a closed handle when this build cannot draw floating panels.
                if (handle.update(initial)) return floatingView;
            } catch { }
            try { provisional?.close(); } catch { }
            openFloating = undefined;
        }
        if (addPanel) {
            const handle = addPanel(panel);
            return { account, update(next) { handle.update(next); return true; }, close: handle };
        }
    }

    function change() {
        roster?.refresh();
        listing = undefined;
        if (!foreground()) reset();
        if (!settings.dynamicIslandeNotifications) cue = undefined;
        redrawPlayback?.();
        renderWhenReady();
    }

    function renderWhenReady() {
        if (render() || closedFor || !active || switched === null || !settings.dynamicIslandeEnabled || !settings.dynamicIslandeKeepVisible) {
            idleStartup = undefined;
            return;
        }
        if (idleStartup) return;
        const pending = idleStartup = {};
        void (async () => {
            try {
                for (const delay of startupDelays) {
                    await sleep(delay);
                    if (idleStartup !== pending || render()) return;
                }
            } catch { }
            finally { if (idleStartup === pending) idleStartup = undefined; }
        })();
    }

    function nextUpdate(at: number) {
        if (wake && wake.at <= at) return;
        const pending = wake = { at };
        const cancel = () => { if (wake === pending) wake = undefined; };
        try {
            void sleep(Math.max(1, at - now())).then(() => {
                if (wake !== pending) return;
                wake = undefined;
                render();
            }, cancel);
        } catch { cancel(); }
    }

    function currentCall(call: Voice) {
        try {
            return voice === call && settings.dynamicIslandeVoice && settings.dynamicIslandeCallControls
                && ui.currentPlace?.().currentUserId === call.account && foreground() === call.account
                && host.discord?.foregroundUser?.() === call.account;
        } catch { return false; }
    }

    async function controlVoice(call: Voice, action: VoiceAction) {
        if (pendingVoice || !host.discord?.voice || !currentCall(call)) return;
        pendingVoice = call;
        try {
            await host.discord.voice(action);
        } catch {
            if (currentCall(call)) {
                try { ui.toast?.("Discord n’a pas pu exécuter cette commande vocale."); } catch { }
            }
        } finally {
            if (pendingVoice === call) {
                pendingVoice = undefined;
                // Invalidate the clicked buttons, but let the next voice event supply the actual state.
                if (currentCall(call) && view) render();
            }
        }
    }

    function voiceControls(call: Voice): Button[] {
        if (typeof host.discord?.voice !== "function" || !currentCall(call)) return [];
        const controls: Button[] = [];
        if (typeof call.muted === "boolean") controls.push({
            label: call.muted ? "Réactiver le micro" : "Couper le micro",
            onPress() { void controlVoice(call, "toggleMute"); }
        });
        if (typeof call.deafened === "boolean") controls.push({
            label: call.deafened ? "Réactiver le son" : "Couper le son",
            onPress() { void controlVoice(call, "toggleDeafen"); }
        });
        controls.push({ label: "Quitter l’appel", danger: true, onPress() { void controlVoice(call, "leave"); } });
        return controls;
    }

    function participants(call: Voice) {
        if (!roster || !expanded || !settings.dynamicIslandeCallParticipants || call.startedAt !== undefined) return;
        try {
            const place = ui.currentPlace?.();
            const guild = place?.guildId;
            if (!isSnowflake(guild) || place?.currentUserId !== call.account
                || host.discord?.foregroundUser?.() !== call.account) return;
            const members = roster.joinedRoomMembers({ accountId: call.account, guildId: guild }, call.channel, 512);
            if (members) return { guild, members };
        } catch { }
    }

    function sameRoster(expected: Listing, current: ReturnType<typeof participants>) {
        return current?.guild === expected.guild && current.members.length === expected.members.length
            && current.members.every((id, i) => id === expected.members[i]);
    }

    async function readNames(expected: Listing) {
        const { call, guild, members } = expected;
        const args = logScopeArgs({ accountId: call.account, guildId: guild, channelId: call.channel });
        if (!args || !host.stores) return;
        try {
            const ids = members.slice(0, maxLabels);
            const rows = await host.stores.sql<Member>(rosterQuery, ...args, JSON.stringify(ids));
            if (listing !== expected || voice !== call || foreground() !== call.account || expected.expiresAt <= now()
                || !sameRoster(expected, participants(call)) || rows.length > ids.length) return;
            const names = new Map<string, string>();
            for (const row of rows) {
                if (!isSnowflake(row.id) || !ids.includes(row.id) || names.has(row.id)) return;
                const name = safeProfileName(row.nick) || safeProfileName(row.globalName) || safeProfileName(row.username);
                if (name) names.set(row.id, Array.from(name).slice(0, 24).join(""));
            }
            if (!names.size) return;
            const labels = ids.map(id => names.get(id)).filter(Boolean);
            if (members.length > names.size) labels.push("+" + (members.length - names.size));
            expected.text = labels.join(" · ");
            render();
        } catch { }
    }

    function rosterLine(call: Voice, at: number) {
        const current = participants(call);
        if (!current) { listing = undefined; return; }
        if (!listing || listing.call !== call || listing.expiresAt <= at || !sameRoster(listing, current)) {
            listing = { ...current, call, expiresAt: at + 15_000 };
            if (listing.members.length) void readNames(listing);
        }
        const count = listing.members.length + 1;
        return [count === 1 ? "1 participant" : count + " participants", listing.text].filter(Boolean).join(" · ");
    }

    function render() {
        const account = foreground();
        if (!account) { reset(); return false; }
        if (closedFor === account) return false;
        if (view && view.account !== account) remove();
        const at = now();
        if (cue && (cue.account !== account || cue.until <= at)) cue = undefined;
        const activities: Activity[] = [];
        if (settings.dynamicIslandeShare && voice?.account === account && voice.startedAt !== undefined) activities.push({
            id: "share", label: "Partage d’écran",
            panel: { title: "Tu partages ton écran", subtitle: "En direct depuis " + duration(at - voice.startedAt) }
        });
        if (settings.dynamicIslandeSpotify && playback?.account === account && playback.service === "Spotify"
            && (pausedAt === undefined || at - pausedAt < spotifyIdle)) {
            const { buttons, ...design } = playback.panel;
            activities.push({ id: "spotify", label: "Spotify", panel: design, controls: buttons });
        }
        if (settings.dynamicIslandeVoice && voice?.account === account) activities.push({
            id: "voice", label: "Appel Discord",
            controls: expanded && !cue ? voiceControls(voice) : undefined,
            panel: { title: "Appel Discord", subtitle: voice.deafened ? "Son coupé" : voice.muted ? "Micro coupé" : "Connecté en vocal" }
        });
        if (!activities.length && !cue && !settings.dynamicIslandeKeepVisible) {
            expanded = false;
            selected = undefined;
            remove();
            return true;
        }
        const position = Math.max(0, activities.findIndex(item => item.id === selected));
        const activity = activities[position];
        selected = activity?.id;
        const stamp = new Date(at);
        const idle = {
            title: stamp.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }),
            subtitle: stamp.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })
        };
        const summary = cue ? { title: cue.label, subtitle: title } : activity?.panel ?? idle;
        const showRoster = expanded && !cue && activity?.id === "voice" && voice && roster
            && settings.dynamicIslandeCallParticipants && voice.startedAt === undefined;
        const people = showRoster && voice ? rosterLine(voice, at) : undefined;
        if (!showRoster) listing = undefined;
        const subtitle = [summary.subtitle, people, !cue && expanded && activities.length > 1
            ? activities.map(item => item.label).join(" · ") : undefined].filter(Boolean).join("\n") || undefined;
        const token = presented = {};
        const button = (label: string, press: () => void, icon = buttonIcon(label)): Button => ({ label, icon, onPress() {
            if (presented === token && foreground() === account) press();
        } });
        const buttons: Button[] = [button(cue ? "Fermer l’alerte" : expanded ? "Réduire" : "Développer", () => {
            if (cue) cue = undefined;
            else expanded = !expanded;
            render();
        })];
        if (!cue && activities.length > 1) buttons.push(button("Activité suivante", () => {
            selected = activities[(position + 1) % activities.length].id;
            render();
        }));
        if (!cue && expanded) {
            for (const control of activity?.controls ?? []) {
                const action = button(control.label, control.onPress, control.icon);
                if (control.danger) action.danger = true;
                buttons.push(action);
            }
        }
        try {
            const panel = { ...summary, subtitle, buttons };
            if (view) {
                if (!view.update(panel)) { markClosed(account); return false; }
            } else {
                view = createView(account, panel);
                if (!view) { remove(); return false; }
            }
        } catch {
            remove();
            return false;
        }
        if (cue) nextUpdate(cue.until);
        if (showRoster) nextUpdate(at + 1_000);
        if (activity?.id === "share") nextUpdate(at + shareTick);
        if (!activity) nextUpdate(at + persistent - at % persistent);
        if (pausedAt !== undefined && at - pausedAt < spotifyIdle) nextUpdate(pausedAt + spotifyIdle);
        return true;
    }

    function observeVoice(event?: IslandVoice) {
        if (!event) { voice = undefined; render(); return; }
        if (foreground() !== event.account || typeof event.session !== "string" || !/^[!-~]{1,128}(?![\s\S])/u.test(event.session)
            || (event.channel !== null && !isSnowflake(event.channel))) return;
        if (event.channel === null) {
            if (voice?.session !== event.session) return;
            voice = undefined;
        } else {
            const previous = voice?.session === event.session && voice.channel === event.channel ? voice : undefined;
            voice = {
                ...event, channel: event.channel,
                muted: event.muted ?? previous?.muted, deafened: event.deafened ?? previous?.deafened,
                startedAt: event.sharing === false ? undefined : previous?.startedAt ?? (event.sharing ? now() : undefined)
            };
        }
        render();
    }

    function observeNotification(nativeTitle?: string) {
        if (nativeTitle === undefined) {
            if (cue) { cue = undefined; render(); }
            return;
        }
        const account = foreground();
        if (!account || !settings.dynamicIslandeNotifications) return;
        const label = cues.get(nativeTitle);
        if (!label) return;
        cue = { account, label, until: now() + cueTime };
        render();
    }

    function presentPlayback(next?: IslandPlayback) {
        if (next?.service !== "Spotify" || foreground() !== next.account) {
            if (playback) { playback = undefined; pausedAt = undefined; render(); }
            return false;
        }
        pausedAt = next.playing ? undefined : pausedAt ?? now();
        playback = next;
        const visible = render();
        return visible && settings.dynamicIslandeSpotify && !settings.dynamicIslandeSpotifyPanel;
    }

    roster?.refresh();
    host.onAccountSwitch(account => { idleStartup = undefined; switched = account; reset(); renderWhenReady(); });
    host.onUnload(() => { active = false; idleStartup = undefined; reset(); redrawPlayback = undefined; });
    if (host.gateway?.ready != null) host.on?.(host.gateway.ready, () => {
        if (!view && settings.dynamicIslandeKeepVisible) renderWhenReady();
    });
    renderWhenReady();
    return {
        title, description: "Réunit Spotify, ton appel, ton partage et les alertes Midnightcord dans un panneau Discord.",
        refresh: render, observeVoice, observeNotification, presentPlayback,
        presentsSpotify() { return Boolean(foreground()) && settings.dynamicIslandeSpotify; },
        onPlaybackPresentationChange(redraw: () => void) { redrawPlayback = redraw; }
    };
}
