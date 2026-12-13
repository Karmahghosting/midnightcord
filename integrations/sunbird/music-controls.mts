/*
 * MusicControls for the documented Sunbird user panel and Windows media transport.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createMusicLyrics } from "./music-lyrics.mts";
import { isMusicLyricDelay, isSnowflake } from "./portable-settings.mjs";
import type { IslandPlayback } from "./dynamic-islande.mts";

type Action = "play" | "pause" | "previous" | "previousOrRestart" | "next";
type Mutation = { kind: "control"; source: string; action: Action; revision: string; }
    | { kind: "seek"; source: string; positionMs: number; revision: string; };
type Request =
    | { kind: "sources"; }
    | { kind: "snapshot"; source: string; }
    | Mutation;
type SeekRange = { firstMs: number; lastMs: number; revision: string; };
type Snapshot = {
    source: string;
    title: string;
    artist: string;
    album: string;
    revision: string;
    playing: boolean;
    playbackRate: number;
    sampledAt: number;
    positionMs: number | null;
    durationMs: number | null;
    seek?: SeekRange;
    play: boolean;
    pause: boolean;
    previous: boolean;
    restart: boolean;
    next: boolean;
};
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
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
type Switch = { type: "switch"; default: boolean; title: string; onChange?(): void; };
type NumericalSetting = { type: "number"; default: number; title: string; onChange?(): void; };
type Position = "above" | "below";
type PositionSetting = { type: "select"; default: Position; title: string; options: { value: Position; label: string; }[]; onChange?(): void; };
type Settings = {
    musicControlsEnabled: boolean;
    musicControlsSpotify: boolean;
    musicControlsTidal: boolean;
    musicControlsRestartPrevious: boolean;
    musicControlsSpotifyLyrics?: boolean;
    musicControlsTidalLyrics?: boolean;
    musicControlsLyricsNote?: boolean;
    musicControlsLyricsErrors?: boolean;
    musicControlsLyricsDelay?: number;
    musicControlsLyricsPosition?: Position;
};
type Session = { source: string; account: string; };
type SeekView = { selected: Session; revision: string; page?: Page; };
type IslandPresentation = { presentPlayback(playback?: IslandPlayback): boolean; presentsSpotify(): boolean; };
interface Host {
    platform?: string;
    native?: Partial<Native>;
    sleep?(milliseconds: number): Promise<void>;
    supportsFetchBytesUserAgent?: boolean;
    fetchBytes?(url: string, options: { maxBytes: number; userAgent: string; }): Promise<{ status: number; body: Uint8Array; }>;
    settings: { define(schema: Partial<Record<keyof Settings, Switch | NumericalSetting | PositionSetting>>): Readonly<Settings>; };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { currentUserId: string | null; };
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        addUserPanel?(panel: Panel): PanelHandle;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(page: {
            title: string; sections: Section[]; onClose?(): void;
        }): Page;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
}

const title = "Contrôles de lecture";
const refreshMilliseconds = 5_000;
const maxMediaDuration = 86_400_000;
const unavailable = "Impossible de joindre ce lecteur Windows.";
const revisionPattern = /^[a-f0-9]{16}(?![\s\S])/u;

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
    if (!data || data.source !== source || typeof data.revision !== "string" || !revisionPattern.test(data.revision)) return;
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
    const range = object(data.seek);
    const { firstMs, lastMs, revision } = range ?? {};
    const seek = typeof durationMs === "number" && typeof firstMs === "number" && typeof lastMs === "number"
        && typeof revision === "string" && revisionPattern.test(revision)
        && Number.isInteger(firstMs) && Number.isInteger(lastMs) && firstMs >= 0 && lastMs <= durationMs
        && Math.ceil(firstMs / 1000) <= Math.floor(lastMs / 1000) ? { firstMs, lastMs, revision } : undefined;
    const rate = typeof data.playbackRate === "number" && data.playbackRate >= 0.125 && data.playbackRate <= 8 ? data.playbackRate : 1;
    return {
        source, title: data.title, artist: data.artist, album: data.album, revision: data.revision,
        playing, playbackRate: playing ? rate : 0, sampledAt: Date.now(), play, pause, previous, restart, next, positionMs, durationMs, seek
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

function parseSeekTime(value: unknown) {
    if (typeof value !== "string" || value.length > 10) return;
    const parsed = /^([0-9]{1,4}):([0-5][0-9])(?![\s\S])/u.exec(value.trim());
    if (parsed) return (Number(parsed[1]) * 60 + Number(parsed[2])) * 1000;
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
    showSpotifyLyrics?: boolean; showTidalLyrics?: boolean; showMusicNoteOnNoLyrics?: boolean; showFailedToasts?: boolean;
    lyricDelay?: number; lyricsPosition?: Position;
} = {}, version?: string, presentation?: IslandPresentation) {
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
    let seekView: SeekView | undefined;
    let choosing = false;
    let pending = false;
    const openSeek = ui.supportsRevocablePageInput === true && ui.supportsRevocablePageOnClose === true
        ? ui.openRevocablePage?.bind(ui) : undefined;
    const lyricHost = host.supportsFetchBytesUserAgent === true && typeof host.fetchBytes === "function"
        && typeof ui.openRevocablePage === "function" && typeof ui.showSheet === "function"
        ? { fetchBytes: host.fetchBytes.bind(host), open: ui.openRevocablePage.bind(ui), ask: ui.showSheet.bind(ui), sleep, notice }
        : undefined;
    const settings = host.settings.define({
        musicControlsEnabled: { type: "switch", default: defaults.enabled === true, title, onChange: invalidate },
        musicControlsSpotify: { type: "switch", default: defaults.showSpotifyControls === true, title: "Afficher les contrôles Spotify", onChange: invalidate },
        musicControlsTidal: { type: "switch", default: defaults.showTidalControls === true, title: "Afficher les contrôles TIDAL", onChange: invalidate },
        musicControlsRestartPrevious: {
            type: "switch", default: defaults.previousButtonRestartsTrack !== false,
            title: "Redémarrer le morceau avec Précédent après trois secondes"
        },
        ...(lyricHost && {
            musicControlsSpotifyLyrics: { type: "switch", default: defaults.showSpotifyLyrics === true, title: "Paroles Spotify via LRCLIB", onChange: resetLyrics },
            musicControlsTidalLyrics: { type: "switch", default: defaults.showTidalLyrics === true, title: "Paroles TIDAL via LRCLIB", onChange: resetLyrics },
            musicControlsLyricsNote: { type: "switch", default: defaults.showMusicNoteOnNoLyrics !== false, title: "Afficher une note musicale sans paroles" },
            musicControlsLyricsErrors: { type: "switch", default: defaults.showFailedToasts !== false, title: "Afficher les erreurs de recherche de paroles" },
            musicControlsLyricsDelay: {
                type: "number", default: isMusicLyricDelay(defaults.lyricDelay) ? defaults.lyricDelay : 0,
                title: "Décalage des paroles en ms, de -2500 à 2500 par pas de 250"
            },
            musicControlsLyricsPosition: {
                type: "select", default: defaults.lyricsPosition === "above" ? "above" : "below", title: "Position des paroles",
                options: [{ value: "above", label: "Avant l’artiste" }, { value: "below", label: "Après l’artiste" }]
            }
        })
    });
    const lyrics = lyricHost && createMusicLyrics(lyricHost, () => {
        const app = selection && service(selection.source);
        return {
            enabled: app === "Spotify" ? settings.musicControlsSpotifyLyrics === true : app === "TIDAL" && settings.musicControlsTidalLyrics === true,
            delay: isMusicLyricDelay(settings.musicControlsLyricsDelay) ? settings.musicControlsLyricsDelay : 0,
            showNote: settings.musicControlsLyricsNote === true,
            showErrors: settings.musicControlsLyricsErrors === true
        };
    }, redraw, version);

    function removePanel() {
        const previous = panel;
        panel = undefined;
        snapshot = undefined;
        closeSeekPage();
        lyrics?.reset();
        presentation?.presentPlayback();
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

    function enabledSource(source: string) {
        switch (service(source)) {
            case "Spotify": return settings.musicControlsSpotify || presentation?.presentsSpotify() === true;
            case "TIDAL": return settings.musicControlsTidal;
            default: return true;
        }
    }

    function current(selected: Session) {
        return selection === selected && foreground() === selected.account && enabledSource(selected.source);
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function closeSeekPage() {
        const view = seekView;
        seekView = undefined;
        try { view?.page?.revoke(); } catch { }
    }

    function redraw() {
        if (selection && snapshot && current(selection)) {
            try { draw(selection, snapshot); } catch { removePanel(); }
        }
    }

    function resetLyrics() {
        lyrics?.reset();
        if (selection && snapshot && current(selection)) updateLyrics(selection, snapshot);
        redraw();
    }

    function updateLyrics(selected: Session, viewed: Snapshot) {
        lyrics?.update({
            session: selected, source: viewed.source, title: viewed.title, artist: viewed.artist, album: viewed.album,
            durationMs: viewed.durationMs, positionMs: viewed.positionMs, playbackRate: viewed.playbackRate, sampledAt: viewed.sampledAt,
            current: () => current(selected)
        });
    }

    async function applyControl(selected: Session, request: Mutation, ready: () => boolean) {
        if (!ready() || pending) return;
        pending = true;
        try {
            const result = await transport.request(request, ready);
            if (current(selected) && object(result)?.applied !== true) notice("La lecture a changé ou la commande a été refusée.");
        } catch { if (current(selected)) notice(unavailable); }
        finally { pending = false; }
        await refresh(selected);
    }

    function control(selected: Session, viewed: Snapshot, action: Action) {
        return applyControl(selected, { kind: "control", source: selected.source, revision: viewed.revision, action },
            () => current(selected) && snapshot === viewed);
    }

    function seekSnapshot(view: SeekView) {
        if (current(view.selected) && snapshot?.seek?.revision === view.revision) return snapshot;
    }

    function showSeekPage(selected: Session, revision: string) {
        if (!openSeek || pending) return;
        const view: SeekView = { selected, revision };
        const viewed = seekSnapshot(view);
        const bounds = viewed?.seek;
        if (!bounds) return;
        closeSeekPage();
        seekView = view;
        const first = Math.ceil(bounds.firstMs / 1000) * 1000;
        const last = Math.floor(bounds.lastMs / 1000) * 1000;
        const initial = Math.min(last, Math.max(first, viewed.positionMs ?? first));
        try {
            const page = openSeek({
                title: "Aller à un instant du morceau",
                sections: [
                    { type: "text", text: (viewed.title || service(selected.source)) + "\nDe " + formatTime(first) + " à " + formatTime(last) },
                    { type: "input", label: "Position dans le morceau (min:s)", initial: formatTime(initial), maxLength: 10,
                        onSubmit(text) {
                            if (seekView !== view || pending) return;
                            const positionMs = parseSeekTime(text);
                            function ready() {
                                const range = seekSnapshot(view)?.seek;
                                return Boolean(range && positionMs !== undefined && range.firstMs <= positionMs && positionMs <= range.lastMs);
                            }
                            if (positionMs === undefined || !ready()) return notice("Entre une position disponible au format minutes:secondes.");
                            closeSeekPage();
                            void applyControl(selected, { kind: "seek", source: selected.source, revision, positionMs }, ready);
                        } }
                ],
                onClose() { if (seekView === view) seekView = undefined; }
            });
            if (seekView === view && seekSnapshot(view)) view.page = page;
            else page.revoke();
        } catch {
            if (seekView === view) { closeSeekPage(); notice(unavailable); }
        }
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
        if (seekView && !seekSnapshot(seekView)) closeSeekPage();
        const seek = viewed.seek;
        if (openSeek && seek) controls.push({
            label: "Aller à un instant…", onPress() { showSeekPage(selected, seek.revision); }
        });
        const action = lyrics?.button();
        if (action) controls.push(action);
        const description = [viewed.artist, viewed.album].filter(Boolean).join(" · ") || service(selected.source);
        const lyric = lyrics?.line();
        const subtitle = lyric
            ? (settings.musicControlsLyricsPosition === "above" ? [lyric, description] : [description, lyric]).join("\n")
            : description;
        const design: Panel = { title: viewed.title || service(selected.source), subtitle, buttons: controls };
        if (viewed.durationMs && viewed.positionMs !== null) {
            design.progress = { value: viewed.positionMs / viewed.durationMs, start: formatTime(viewed.positionMs), end: formatTime(viewed.durationMs) };
        }
        if (presentation?.presentPlayback({ account: selected.account, service: service(selected.source), playing: viewed.playing, panel: design })) {
            const previous = panel;
            panel = undefined;
            previous?.();
            return;
        }
        if (panel) panel.update(design);
        else panel = addPanel(design);
    }

    async function refresh(selected: Session) {
        if (!current(selected) || pending) return false;
        pending = true;
        try {
            const result = await transport.request({ kind: "snapshot", source: selected.source }, () => current(selected));
            if (!current(selected)) return false;
            const viewed = readSnapshot(result, selected.source);
            if (!viewed) { removePanel(); return false; }
            snapshot = viewed;
            updateLyrics(selected, viewed);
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
            const sources = all.filter(enabledSource);
            if (!sources.length) return notice("Aucun lecteur disponible dans les contrôles multimédias Windows.");
            const picked = await choose({ title: "Choisir un lecteur de cet appareil", options: sources.map(source => {
                const app = service(source);
                return app === source ? source : app + " · " + source;
            }) });
            if (!valid() || !Number.isInteger(picked) || picked < 0 || !sources[picked] || !enabledSource(sources[picked])) return;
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
        refreshPresentation() {
            if (selection && !enabledSource(selection.source)) invalidate();
            else redraw();
        },
        get buttons(): Button[] {
            if (!foreground()) return [];
            const buttons = [{ label: "Choisir un lecteur Windows", onPress() { void start(); } }];
            if (selection && current(selection)) buttons.push({ label: "Masquer les contrôles de lecture", onPress: invalidate });
            if (lyrics?.hasConsent()) buttons.push({ label: "Arrêter les recherches de paroles", onPress: resetLyrics });
            return buttons;
        }
    };
}
