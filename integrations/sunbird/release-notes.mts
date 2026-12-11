/*
 * Midnightcord notes for the installed Sunbird package.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { decodeSunbirdCloudText } from "./cloud-crypto.mjs";

type Version = readonly [number, number, number];
type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type PageHandle = { close?(): void; revoke?(): void; };
type Page = { title: string; sections: { type: "text"; text: string; }[]; };

interface Host {
    storage?: { get(key: string): unknown; set(key: string, value: string): void; };
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    ui: {
        openPage?(options: Page): PageHandle;
        openRevocablePage?(options: Page): PageHandle;
        currentPlace?(): Place;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: () => void): void;
    onUnload?(cleanup: () => void): void;
}

const seenKey = "midnightcord.releaseNotes.seen.v1";
const repository = "Karmahghosting/midnightcord";
const api = `https://api.github.com/repos/${repository}/releases`;
const releases = `https://github.com/${repository}/releases/tag/`;
const historicalVersion = "1.32.4";
const maxResponse = 256 * 1024;
const maxNoteLength = 12_000;

function stableVersion(value: unknown): Version | undefined {
    if (typeof value !== "string" || !/^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?![\s\S])/.test(value)) return;
    const [major, minor, patch] = value.split(".").map(Number);
    return [major, minor, patch];
}

function isNewer(next: Version, previous: Version) {
    return (next[0] - previous[0] || next[1] - previous[1] || next[2] - previous[2]) > 0;
}

function publishedAt(value: unknown) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z(?![\s\S])/.test(value)) return false;
    const date = Date.parse(value);
    return Number.isFinite(date) && new Date(date).toISOString().replace(".000Z", "Z") === value;
}

function literalReleaseText(body: string) {
    const clipped = body.length > maxNoteLength;
    const bounded = clipped ? body.slice(0, maxNoteLength - 2).replace(/[\uD800-\uDBFF]$/, "") : body;
    const text = bounded
        .replace(/\r\n?/g, "\n")
        .replace(/[\p{Cc}\p{Bidi_Control}]/gu, value => value === "\n" || value === "\t" ? value : "")
        .replace(/[\u2028\u2029]/g, "\n")
        .replace(/[\uD800-\uDFFF]/gu, "\uFFFD")
        .replace(/^\*\*Full Changelog\*\*:[^\n]*$/gm, "")
        .replace(/^ {0,3}#{1,6}[ \t]+/gm, "")
        .replace(/^([ \t]*)[-*+][ \t]+/gm, "$1• ")
        .replace(/!?\[([^\]\n]+)\]\([^\n)]*\)/g, "$1")
        .replace(/\*\*([^*\n]+)\*\*|\x60([^\x60\n]+)\x60/g, "$1$2")
        .trim();
    return text && clipped ? text + "\n…" : text;
}

function readNote(data: Uint8Array, tag: string) {
    if (!(data instanceof Uint8Array) || data.byteLength < 1 || data.byteLength > maxResponse) return;
    const release = JSON.parse(decodeSunbirdCloudText(data)) as {
        id?: unknown; url?: unknown; html_url?: unknown; tag_name?: unknown;
        draft?: unknown; prerelease?: unknown; published_at?: unknown; body?: unknown;
    } | null;
    const id = release?.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1
        || release?.url !== `${api}/${id}` || release.html_url !== releases + tag || release.tag_name !== tag
        || release.draft !== false || release.prerelease !== false || !publishedAt(release.published_at)
        || typeof release.body !== "string") return;
    return literalReleaseText(release.body);
}

export function registerReleaseNotes(host: Host, installedVersion: string) {
    const parsedVersion = stableVersion(installedVersion);
    const open = host.ui.openRevocablePage ?? host.ui.openPage;
    const appStorage = host.storage;
    if (!parsedVersion || typeof open !== "function" || typeof appStorage?.get !== "function" || typeof appStorage.set !== "function"
        || typeof host.fetchBytes !== "function" || typeof host.onUnload !== "function") return;
    const version = parsedVersion;
    const storage = appStorage;
    const show = open.bind(host.ui);
    const fetch = host.fetchBytes.bind(host);
    let active = true;
    let automaticPending = false;
    let attemptedStartup = false;
    let loading = false;
    let page: PageHandle | undefined;

    try {
        const previous = stableVersion(storage.get(seenKey));
        if (previous) automaticPending = isNewer(version, previous);
        else storage.set(seenKey, installedVersion);
    } catch { }

    function ready() {
        if (typeof host.ui.currentPlace !== "function") return true;
        try {
            const place = host.ui.currentPlace();
            return Boolean(place?.channelId || place?.guildId || place?.currentUserId);
        } catch { return false; }
    }

    function close(handle: PageHandle | undefined) {
        try {
            if (typeof handle?.revoke === "function") handle.revoke();
            else handle?.close?.();
        } catch { }
    }

    function toast(message: string) {
        try { host.ui.toast?.(message); } catch { }
    }

    function recordInstalledVersion() {
        automaticPending = false;
        try {
            const previous = stableVersion(storage.get(seenKey));
            if (!previous || isNewer(version, previous)) storage.set(seenKey, installedVersion);
        } catch { }
    }

    async function openNotes(requestedVersion: string, automatic: boolean) {
        if (!active) return;
        if (loading) {
            if (!automatic) toast("Les notes de version sont en cours de chargement.");
            return;
        }
        loading = true;
        const tag = "v" + requestedVersion;
        try {
            const response = await fetch(`${api}/tags/${tag}`, { maxBytes: maxResponse });
            if (!active || (automatic && !ready())) return;
            const note = response.status === 200 ? readNote(response.body, tag) : undefined;
            if (!note) {
                if (!automatic) toast("Les notes de cette version sont indisponibles.");
                return;
            }
            if (automatic) {
                const seen = stableVersion(storage.get(seenKey));
                if (!ready() || (seen && !isNewer(version, seen))) return;
            }
            close(page);
            page = undefined;
            const shown = show({
                title: `${automatic ? "Nouveautés" : "Notes de version"} · ${tag}`,
                sections: [{ type: "text", text: note }]
            });
            if (!active) {
                close(shown);
                return;
            }
            if (typeof shown?.close !== "function" && typeof shown?.revoke !== "function") return;
            page = shown;
            if (requestedVersion === installedVersion) recordInstalledVersion();
        } catch {
            if (active && !automatic) toast("Les notes de cette version sont indisponibles.");
        } finally { loading = false; }
    }

    function tryStartup() {
        if (!active || !automaticPending || attemptedStartup || loading || page || !ready()) return false;
        attemptedStartup = true;
        void openNotes(installedVersion, true);
        return true;
    }

    async function waitForStartup() {
        for (let attempt = 0; active && automaticPending && !attemptedStartup && attempt < 20; attempt++) {
            if (tryStartup() || !host.sleep) return;
            await host.sleep(500);
        }
    }

    host.onUnload(() => {
        active = false;
        close(page);
        page = undefined;
    });
    if (automaticPending) {
        host.onAccountSwitch?.(() => { tryStartup(); });
        void Promise.resolve().then(waitForStartup).catch(() => undefined);
    }
    return {
        title: "Notes de version",
        description: "Consulte les nouveautés de Midnightcord publiées sur GitHub.",
        buttons: [
            { label: "Notes de la version installée", onPress() { void openNotes(installedVersion, false); } },
            ...(installedVersion !== historicalVersion ? [{
                label: `Notes de la v${historicalVersion}`, onPress() { void openNotes(historicalVersion, false); }
            }] : [])
        ]
    };
}
