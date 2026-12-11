/*
 * MusicControls for the documented Sunbird user panel and Windows media transport.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Action = "play" | "pause" | "previous" | "previousOrRestart" | "next";
type Request =
    | { kind: "sources"; }
    | { kind: "snapshot"; source: string; }
    | { kind: "control"; source: string; action: Action; revision: string; };
type Snapshot = {
    source: string;
    title: string;
    artist: string;
    album: string;
    revision: string;
    playing: boolean;
    positionMs: number | null;
    durationMs: number | null;
    play: boolean;
    pause: boolean;
    previous: boolean;
    restart: boolean;
    next: boolean;
};
type Button = { label: string; onPress(): void; };
type Panel = {
    title: string;
    subtitle?: string;
    progress?: { value: number; start: string; end: string; };
    buttons: Button[];
};
type PanelHandle = (() => void) & { update(panel: Panel): void; };
type Library = { url: string; sha256: string; };
type Native = {
    load(url: string, sha256: string): Promise<number>;
    call(library: number, name: string, argument: string): string | undefined;
};
type Change = { type: "switch"; default: boolean; title: string; onChange?(): void; };
type Setting = "musicControlsEnabled" | "musicControlsSpotify" | "musicControlsTidal" | "musicControlsRestartPrevious";
type Session = { source: string; account: string; };
interface Host {
    platform?: string;
    native?: Partial<Native>;
    sleep?(milliseconds: number): Promise<void>;
    settings: { define(schema: Record<Setting, Change>): Readonly<Record<Setting, boolean>>; };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { currentUserId: string | null; };
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        addUserPanel?(panel: Panel): PanelHandle;
        toast?(text: string): void;
    };
}

const title = "Contrôles de lecture";
const refreshMilliseconds = 5_000;
const maxMediaDuration = 86_400_000;
const unavailable = "Impossible de joindre ce lecteur Windows.";

function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function isSource(value: unknown): value is string {
    return typeof value === "string" && value.length <= 160 && value.trim() === value
        && /^[A-Za-z0-9._! -]+(?![\s\S])/.test(value);
}

function service(source: string) {
    const name = source.toLowerCase();
    if (name === "spotify.exe" || /^spotifyab\.spotifymusic_[a-z0-9]+!spotify(?![\s\S])/.test(name)) return "Spotify";
    if (/^tidal(?:\.exe)?(?![\s\S])/.test(name)) return "TIDAL";
    return source;
}

function readSnapshot(value: unknown, source: string): Snapshot | undefined {
    const data = object(value);
    if (!data || data.source !== source || typeof data.revision !== "string" || !/^[a-f0-9]{16}(?![\s\S])/.test(data.revision)) return;
    if (typeof data.title !== "string" || typeof data.artist !== "string" || typeof data.album !== "string") return;
    const metadata = [data.title, data.artist, data.album];
    if (metadata.some(text => text.length > 240 || /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(text))) return;
    const { playing, play, pause, previous, restart, next, positionMs, durationMs } = data;
    if (typeof playing !== "boolean" || typeof play !== "boolean" || typeof pause !== "boolean"
        || typeof previous !== "boolean" || typeof restart !== "boolean" || typeof next !== "boolean") return;
    if (positionMs !== null || durationMs !== null) {
        if (typeof positionMs !== "number" || typeof durationMs !== "number" || !Number.isInteger(positionMs)
            || !Number.isInteger(durationMs) || positionMs < 0 || durationMs < positionMs || durationMs > maxMediaDuration) return;
    }
    return {
        source, title: data.title, artist: data.artist, album: data.album, revision: data.revision,
        playing, play, pause, previous, restart, next, positionMs, durationMs
    };
}

function readSources(value: unknown) {
    const list = object(value)?.sources;
    if (!Array.isArray(list) || list.length > 24 || !list.every(isSource) || new Set(list).size !== list.length) return;
    return list as string[];
}

function formatTime(ms: number) {
    const seconds = Math.floor(ms / 1000);
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

function createMediaTransport(native: Native, library: Library, sleep: (ms: number) => Promise<void>) {
    const load = native.load.bind(native);
    const call = native.call.bind(native);
    let loaded: Promise<number> | undefined;
    let active: { libraryId: number; ticket: string; } | undefined;

    function parse(raw: string | undefined) {
        if (typeof raw !== "string" || raw.length > 5_000) throw new Error(unavailable);
        const value = object(JSON.parse(raw));
        if (!value) throw new Error(unavailable);
        return value;
    }

    function libraryId() {
        loaded ??= load(library.url, library.sha256).then(id => {
            if (!Number.isSafeInteger(id) || id < 0) throw new Error(unavailable);
            return id;
        }).catch(error => {
            loaded = undefined;
            throw error;
        });
        return loaded;
    }

    function cancel() {
        const job = active;
        active = undefined;
        if (job) {
            try { call(job.libraryId, "midnightcord_media_cancel", job.ticket); } catch { }
        }
    }

    async function request(input: Request, current: () => boolean) {
        if (!current() || active) return;
        const id = await libraryId();
        if (!current() || active) return;
        const created = parse(call(id, "midnightcord_media_enqueue", JSON.stringify(input)));
        if (typeof created.id !== "string" || !/^[1-9]\d{0,19}(?![\s\S])/.test(created.id)) throw new Error(unavailable);
        const job = active = { libraryId: id, ticket: created.id };
        try {
            for (let attempt = 0; attempt < 30 && current() && active === job; attempt++) {
                const answer = parse(call(id, "midnightcord_media_poll", job.ticket));
                if (answer.pending !== true && Object.hasOwn(answer, "value")) {
                    active = undefined;
                    return answer.value;
                }
                if (answer.pending !== true) return;
                await sleep(100);
            }
            return;
        } finally {
            if (active === job) cancel();
        }
    }

    return { request, cancel };
}

export function registerMusicControls(host: Host, library: Library | null | undefined, defaults: {
    enabled?: boolean; showSpotifyControls?: boolean; showTidalControls?: boolean; previousButtonRestartsTrack?: boolean;
} = {}) {
    const { ui, native } = host;
    if (host.platform !== "windows" || !library || !/^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-media-x64\.dll(?![\s\S])/i.test(library.url)
        || !/^[a-f0-9]{64}(?![\s\S])/.test(library.sha256)
        || typeof native?.load !== "function" || typeof native.call !== "function" || typeof host.sleep !== "function"
        || typeof ui.currentPlace !== "function" || typeof ui.addUserPanel !== "function" || typeof ui.choose !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const choose = ui.choose.bind(ui);
    const addPanel = ui.addUserPanel.bind(ui);
    const sleep = host.sleep.bind(host);
    const transport = createMediaTransport({ load: native.load.bind(native), call: native.call.bind(native) }, library, sleep);
    let running = true;
    let generation = 0;
    let selection: Session | undefined;
    let panel: PanelHandle | undefined;
    let snapshot: Snapshot | undefined;
    let choosing = false;
    let pending = false;
    const settings = host.settings.define({
        musicControlsEnabled: { type: "switch", default: defaults.enabled === true, title, onChange: invalidate },
        musicControlsSpotify: { type: "switch", default: defaults.showSpotifyControls === true, title: "Afficher les contrôles Spotify", onChange: invalidate },
        musicControlsTidal: { type: "switch", default: defaults.showTidalControls === true, title: "Afficher les contrôles TIDAL", onChange: invalidate },
        musicControlsRestartPrevious: {
            type: "switch", default: defaults.previousButtonRestartsTrack !== false,
            title: "Redémarrer le morceau avec Précédent après trois secondes"
        }
    });

    function removePanel() {
        const previous = panel;
        panel = undefined;
        snapshot = undefined;
        try { previous?.(); } catch { }
    }

    function invalidate() {
        generation++;
        selection = undefined;
        transport.cancel();
        removePanel();
    }

    function foreground() {
        if (!running || settings.musicControlsEnabled !== true) return;
        try {
            const id = ui.currentPlace?.().currentUserId;
            if (isSnowflake(id)) return id;
        } catch { }
    }

    function current(selected: Session) {
        return selection === selected && foreground() === selected.account;
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    async function control(selected: Session, viewed: Snapshot, action: Action) {
        if (!current(selected) || snapshot !== viewed || pending) return;
        pending = true;
        try {
            const result = await transport.request({ kind: "control", source: selected.source, revision: viewed.revision, action },
                () => current(selected) && snapshot === viewed);
            if (current(selected) && object(result)?.applied !== true) notice("La lecture a changé ou la commande a été refusée.");
        } catch { if (current(selected)) notice(unavailable); }
        finally { pending = false; }
        await refresh(selected);
    }

    function draw(selected: Session, viewed: Snapshot) {
        const button = (label: string, action: Action) => ({ label, onPress() { void control(selected, viewed, action); } });
        const controls: Button[] = [];
        if (viewed.previous || (settings.musicControlsRestartPrevious && viewed.restart)) {
            controls.push({ label: "Précédent", onPress() {
                void control(selected, viewed, settings.musicControlsRestartPrevious ? "previousOrRestart" : "previous");
            } });
        }
        if (viewed.playing && viewed.pause) controls.push(button("Pause", "pause"));
        if (!viewed.playing && viewed.play) controls.push(button("Lire", "play"));
        if (viewed.next) controls.push(button("Suivant", "next"));
        const subtitle = [viewed.artist, viewed.album].filter(Boolean).join(" · ") || service(selected.source);
        const design: Panel = { title: viewed.title || service(selected.source), subtitle, buttons: controls };
        if (viewed.durationMs && viewed.positionMs !== null) {
            design.progress = { value: viewed.positionMs / viewed.durationMs, start: formatTime(viewed.positionMs), end: formatTime(viewed.durationMs) };
        }
        if (panel) panel.update(design);
        else panel = addPanel(design);
        snapshot = viewed;
    }

    async function refresh(selected: Session) {
        if (!current(selected) || pending) return false;
        pending = true;
        try {
            const result = await transport.request({ kind: "snapshot", source: selected.source }, () => current(selected));
            if (!current(selected)) return false;
            const viewed = readSnapshot(result, selected.source);
            if (!viewed) { removePanel(); return false; }
            draw(selected, viewed);
            return true;
        } catch {
            if (current(selected)) removePanel();
            return false;
        } finally { pending = false; }
    }

    async function watch(selected: Session) {
        try {
            for (let misses = 0; current(selected) && misses < 3;) {
                if (!pending) misses = await refresh(selected) ? 0 : misses + 1;
                if (current(selected)) await sleep(refreshMilliseconds);
            }
        } catch { }
        if (selection === selected) invalidate();
    }

    async function start() {
        const account = foreground();
        if (!account || choosing) return;
        invalidate();
        choosing = true;
        const revision = generation;
        const valid = () => revision === generation && foreground() === account;
        try {
            const all = readSources(await transport.request({ kind: "sources" }, valid));
            if (!valid()) return;
            if (!all) return notice(unavailable);
            const sources = all.filter(source => {
                const app = service(source);
                return app !== "Spotify" && app !== "TIDAL"
                    || (app === "Spotify" ? settings.musicControlsSpotify : settings.musicControlsTidal);
            });
            if (!sources.length) return notice("Aucun lecteur disponible dans les contrôles multimédias Windows.");
            const picked = await choose({ title: "Choisir un lecteur de cet appareil", options: sources.map(source => {
                const app = service(source);
                return app === source ? source : app + " · " + source;
            }) });
            if (!valid() || !Number.isInteger(picked) || picked < 0 || !sources[picked]) return;
            const selected = selection = { source: sources[picked], account };
            void watch(selected);
        } catch { if (valid()) notice(unavailable); }
        finally { choosing = false; }
    }

    host.onAccountSwitch(invalidate);
    host.onUnload(() => { running = false; invalidate(); });
    return {
        title,
        description: "Affiche et contrôle le lecteur choisi dans les contrôles multimédias Windows.",
        get buttons(): Button[] {
            if (!foreground()) return [];
            const buttons = [{ label: "Choisir un lecteur Windows", onPress() { void start(); } }];
            if (selection && current(selection)) buttons.push({ label: "Masquer les contrôles de lecture", onPress: invalidate });
            return buttons;
        }
    };
}
