/*
 * MusicControls lyrics from the public LRCLIB read API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { decodeSunbirdCloudText } from "./cloud-crypto.mjs";

type Line = { at: number; text: string; };
type Lyrics = { timed: readonly Line[]; plain: readonly string[]; instrumental: boolean; };
export type LyricsTrack = {
    session: object;
    source: string;
    title: string;
    artist: string;
    album: string;
    durationMs: number | null;
    positionMs: number | null;
    playbackRate: number;
    sampledAt: number;
    current(): boolean;
};
type Preference = {
    enabled: boolean;
    delay: number;
    showNote: boolean;
    showErrors: boolean;
};
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
interface Host {
    fetchBytes(url: string, options: { maxBytes: number; userAgent: string; }): Promise<{ status: number; body: Uint8Array; }>;
    sleep(ms: number): Promise<void>;
    open(options: { title: string; sections: Section[]; }): Page;
    ask(options: { title: string; text: string; options: string[]; }): Promise<number>;
    notice(text: string): void;
}

const provider = "https://lrclib.net/api/get";
const maxPayload = 320_000;
const maxLyricsText = 24_000;
const maxLines = 512;
const pageSize = 14;
const lyricHoldMilliseconds = 8_000;
const title = "Paroles du morceau";
const noLyrics = "Aucune parole trouvée sur LRCLIB.";
const unavailable = "Impossible de charger les paroles depuis LRCLIB.";
const controls = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;
const linePrefix = /^\[([0-9]{1,3}):([0-5][0-9])(?:[.:]([0-9]{1,3}))?\]/;

function cleanMetadata(value: unknown) {
    return typeof value === "string" && value.length <= 240 && !controls.test(value) ? value.trim() : "";
}

function matchMetadata(value: unknown) {
    return cleanMetadata(value).normalize("NFKC").replace(/\s+/gu, " ").toLowerCase();
}

function trackKey(track: LyricsTrack) {
    if (!cleanMetadata(track.title) || !cleanMetadata(track.artist)) return;
    return JSON.stringify([track.source, track.title, track.artist, track.album, Math.round((track.durationMs ?? 0) / 1000)]);
}

function cleanLine(value: string) {
    const text = value.replace(/<\d{1,3}:[0-5]\d(?:[.:]\d{1,3})?>/gu, "").trim();
    if (text.length <= 420 && !controls.test(text)) return text === "♪" ? "" : text;
}

function readTimed(value: string) {
    const lines: Line[] = [];
    for (const raw of value.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
        const times: number[] = [];
        let text = raw.trim();
        for (let match = linePrefix.exec(text); match; match = linePrefix.exec(text)) {
            const at = Number(match[1]) * 60_000 + Number(match[2]) * 1000 + Number((match[3] ?? "").padEnd(3, "0"));
            if (at <= 3_600_000) times.push(at);
            text = text.slice(match[0].length);
        }
        const line = cleanLine(text);
        if (line === undefined) continue;
        for (const at of times) {
            lines.push({ at, text: line });
            if (lines.length > maxLines) return [];
        }
    }
    return lines.sort((first, second) => first.at - second.at);
}

export function readLrclibLyrics(value: unknown, track: Pick<LyricsTrack, "title" | "artist" | "album" | "durationMs">): Lyrics | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    if (matchMetadata(record.trackName) !== matchMetadata(track.title)
        || matchMetadata(record.artistName) !== matchMetadata(track.artist)
        || (matchMetadata(track.album) && matchMetadata(record.albumName) !== matchMetadata(track.album))) return;
    if (typeof record.duration !== "number" || !Number.isFinite(record.duration) || record.duration < 1 || record.duration > 3600) return;
    if (track.durationMs !== null && Math.abs(record.duration - track.durationMs / 1000) > 2) return;
    if (record.instrumental === true) return { plain: [], timed: [], instrumental: true };
    const timed = typeof record.syncedLyrics === "string" && record.syncedLyrics.length <= maxLyricsText ? readTimed(record.syncedLyrics) : [];
    const plain = typeof record.plainLyrics === "string" && record.plainLyrics.length <= maxLyricsText
        ? record.plainLyrics.split(/\r?\n/u).slice(0, maxLines).flatMap(line => cleanLine(line) ?? [])
        : [];
    if (!timed.some(line => line.text) && !plain.some(Boolean)) return;
    return { timed, plain, instrumental: false };
}

function urlForTrack(track: LyricsTrack) {
    const params = [
        ["track_name", cleanMetadata(track.title)],
        ["artist_name", cleanMetadata(track.artist)],
        ["album_name", cleanMetadata(track.album)]
    ];
    const duration = Math.round((track.durationMs ?? 0) / 1000);
    if (duration >= 1 && duration <= 3600) params.push(["duration", String(duration)]);
    return provider + "?" + params.filter(([, value]) => value)
        .map(([name, value]) => name + "=" + encodeURIComponent(value)).join("&");
}

export function lyricIndex(timed: readonly Line[], position: number, delay: number) {
    let lo = 0;
    let hi = timed.length;
    const display = position + delay;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (timed[mid].at <= display) lo = mid + 1;
        else hi = mid;
    }
    return lo - 1;
}

function time(at: number) {
    const seconds = Math.floor(at / 1000);
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

export function createMusicLyrics(host: Host, preferences: () => Preference, changed: () => void, version?: string, now = Date.now) {
    const identifier = "Midnightcord/" + (version && /^\d+\.\d+\.\d+(?![\s\S])/.test(version) ? version : "Sunbird")
        + " (https://midnightcord.fr)";
    let selected: LyricsTrack | undefined;
    let selectionKey: string | undefined;
    let grant: object | undefined;
    let epoch = 0;
    let pending: { epoch: number; reveal: boolean; } | undefined;
    let asked: object | undefined;
    let reading: object | undefined;
    let page: Page | undefined;
    let pauseUntil = 0;
    let failedAutomatically: string | undefined;
    const memo = new Map<string, Lyrics | null>();

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function reset() {
        epoch++;
        closePage();
        selected = undefined;
        selectionKey = undefined;
        grant = undefined;
        reading = undefined;
        failedAutomatically = undefined;
        memo.clear();
    }

    function current() {
        if (selected?.current() && preferences().enabled && selectionKey) return selected;
    }

    function trackIs(track: LyricsTrack, key: string, revision: number) {
        return epoch === revision && current()?.session === track.session && selectionKey === key;
    }

    function playhead(track: LyricsTrack) {
        if (track.positionMs === null) return;
        const age = Math.max(0, Math.min(now() - track.sampledAt, 6_000));
        const elapsed = track.positionMs + age * track.playbackRate;
        return Math.min(track.durationMs ?? elapsed, elapsed);
    }

    function line() {
        const track = current();
        const key = selectionKey;
        if (!track || !key || !memo.has(key)) return;
        const lyrics = memo.get(key);
        if (!lyrics || lyrics.instrumental) return preferences().showNote ? "♪" : undefined;
        const at = playhead(track);
        if (!lyrics.timed.length || at === undefined) return;
        const delay = preferences().delay;
        const entry = lyrics.timed[lyricIndex(lyrics.timed, at, delay)];
        if (entry?.text && at + delay - entry.at <= lyricHoldMilliseconds) return [...entry.text].slice(0, 100).join("");
    }

    function watch() {
        const track = current();
        const key = selectionKey;
        if (reading || !track || !key || track.playbackRate <= 0 || !memo.get(key)?.timed.length) return;
        const timer = reading = {};
        const revision = epoch;
        let previous = line();
        void (async () => {
            try {
                while (reading === timer && trackIs(track, key, revision) && (selected?.playbackRate ?? 0) > 0) {
                    await host.sleep(350);
                    if (reading !== timer || !trackIs(track, key, revision) || (selected?.playbackRate ?? 0) <= 0) return;
                    const next = line();
                    if (next !== previous) {
                        previous = next;
                        changed();
                    }
                }
            } catch { }
            finally { if (reading === timer) reading = undefined; }
        })();
    }

    function openPage(track: LyricsTrack, key: string, revision: number, lyrics: Lyrics | null) {
        if (!trackIs(track, key, revision)) return;
        closePage();
        let shown: Page | undefined;
        const strings = lyrics?.timed.length
            ? lyrics.timed.map(({ at, text }) => time(at) + "   " + text)
            : lyrics?.plain;
        const initial = lyrics?.timed && track.positionMs !== null
            ? Math.max(0, Math.floor(lyricIndex(lyrics.timed, playhead(track) ?? 0, preferences().delay) / pageSize) * pageSize)
            : 0;
        function show(offset: number) {
            if (!trackIs(track, key, revision) || (shown && page !== shown)) return;
            closePage();
            let opened: Page | undefined;
            function pageButton(label: string, destination: number) {
                return { label, onPress() { if (opened && page === opened) show(destination); } };
            }
            const buttons: Button[] = [];
            if (strings?.length && offset > 0) buttons.push(pageButton("Page précédente", offset - pageSize));
            if (strings?.length && offset + pageSize < strings.length) buttons.push(pageButton("Page suivante", offset + pageSize));
            const body = strings?.slice(offset, offset + pageSize).join("\n")
                || (lyrics?.instrumental ? "Morceau instrumental." : noLyrics);
            opened = shown = page = host.open({
                title, sections: [
                    { type: "text", text: track.title + " · " + track.artist + "\nLRCLIB\n\n" + body },
                    ...(buttons.length ? [{ type: "buttons" as const, buttons }] : [])
                ]
            });
        }
        show(initial);
    }

    function automatic() {
        const track = current();
        const key = selectionKey;
        if (track && key && grant === track.session && !memo.has(key)) void request(track, key, epoch, false);
    }

    async function request(track: LyricsTrack, key: string, revision: number, reveal: boolean) {
        if (pending || now() < pauseUntil || !trackIs(track, key, revision) || (!reveal && failedAutomatically === key)) return;
        const ticket = pending = { epoch: revision, reveal };
        const valid = () => pending === ticket && trackIs(track, key, revision);
        try {
            const response = await host.fetchBytes(urlForTrack(track), { maxBytes: maxPayload, userAgent: identifier });
            if (response.status === 429) {
                pauseUntil = now() + 60_000;
                if (valid() && (ticket.reveal || preferences().showErrors)) host.notice("LRCLIB limite les recherches. Réessaie dans une minute.");
                return;
            }
            if (!valid()) return;
            let lyrics: Lyrics | undefined;
            if (response.status === 200) {
                const bytes = response.body;
                if (!(bytes instanceof Uint8Array) || bytes.byteLength > maxPayload) throw new Error(unavailable);
                lyrics = readLrclibLyrics(JSON.parse(decodeSunbirdCloudText(bytes)), track);
            } else if (response.status !== 404) throw new Error(unavailable);
            if (!valid()) return;
            memo.set(key, lyrics ?? null);
            if (memo.size > 8) memo.delete(memo.keys().next().value!);
            changed();
            watch();
            const latest = current();
            if (ticket.reveal && latest && trackIs(latest, key, revision)) openPage(latest, key, revision, lyrics ?? null);
        } catch {
            if (valid()) {
                failedAutomatically = key;
                if (ticket.reveal || preferences().showErrors) host.notice(unavailable);
            }
        } finally {
            if (pending === ticket) {
                pending = undefined;
                if (epoch !== revision) automatic();
            }
        }
    }

    function update(track: LyricsTrack) {
        if (selected?.session !== track.session) reset();
        selected = track;
        const key = trackKey(track);
        if (key !== selectionKey) {
            epoch++;
            selectionKey = key;
            closePage();
            reading = undefined;
            failedAutomatically = undefined;
        }
        if (track.playbackRate <= 0) reading = undefined;
        if (!current() || !key) return;
        automatic();
        watch();
    }

    function button(): Button | undefined {
        const track = current();
        const key = selectionKey;
        if (!track || !key) return;
        const revision = epoch;
        return { label: "Paroles", onPress() { if (trackIs(track, key, revision)) void reveal(track, key, revision); } };
    }

    async function reveal(track: LyricsTrack, key: string, revision: number) {
        if (!trackIs(track, key, revision)) return;
        if (memo.has(key)) {
            const latest = current();
            try { if (latest) openPage(latest, key, revision, memo.get(key) ?? null); }
            catch { if (trackIs(track, key, revision)) host.notice(unavailable); }
            return;
        }
        if (asked) return;
        if (pending) {
            if (pending.epoch === revision) pending.reveal = true;
            else host.notice("Une recherche de paroles est encore en cours.");
            return;
        }
        if (now() < pauseUntil) return host.notice("LRCLIB limite les recherches. Réessaie dans une minute.");
        if (grant === track.session) return request(track, key, revision, true);
        const prompt = asked = {};
        try {
            const choice = await host.ask({
                title: "Rechercher les paroles sur LRCLIB",
                text: "LRCLIB reçoit le titre, l’artiste, l’album et la durée du morceau. Tu peux autoriser une seule recherche ou les morceaux suivants de ce lecteur pour cette session.",
                options: ["Ce morceau", "Ce lecteur pour cette session", "Annuler"]
            });
            if (asked !== prompt || !trackIs(track, key, revision) || (choice !== 0 && choice !== 1)) return;
            if (choice === 1) grant = track.session;
            await request(track, key, revision, true);
        } catch { if (trackIs(track, key, revision)) host.notice(unavailable); }
        finally { if (asked === prompt) asked = undefined; }
    }

    return { reset, update, button, line, hasConsent: () => grant !== undefined };
}
