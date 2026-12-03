/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createHash } from "node:crypto";

import { fetchBuffer, fetchJson } from "@main/utils/http";
import { IpcEvents } from "@shared/IpcEvents";
import type { UpdateEntry } from "@shared/updateInfo";
import { app, ipcMain } from "electron";
import { unzipSync } from "fflate";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "original-fs";
import { dirname, join, resolve, sep } from "path";

import { serializeErrors } from "./common";

const REPOSITORY = "Karmahghosting/midnightcord";
const API_BASE = `https://api.github.com/repos/${REPOSITORY}`;
const REPO_URL = `https://github.com/${REPOSITORY}`;
const MAX_ARCHIVE_SIZE = 150 * 1024 * 1024;
const MAX_EXTRACTED_SIZE = 300 * 1024 * 1024;
const MAX_RELEASE_NOTES_LENGTH = 12_000;
const RELEASE_NOTES_TIMEOUT_MS = 8_000;
const RELEASE_TAG = /^v?\d+\.\d+\.\d+$/;

declare const VERSION: string;
const CURRENT_VERSION = `v${VERSION}`;

export const PENDING_UPDATE_MARKER = join(__dirname, "midnightcord-pending-update.json");
const UPDATE_MANIFEST_FILE = "midnightcord-update.json";
const STAGING_DIR = join(app.getPath("temp"), "midnightcord-pending-update");

interface UpdateCandidate {
    entry: UpdateEntry;
    downloadUrl: string;
    checksumUrl: string;
}

let checkedUpdate: UpdateCandidate | null = null;
let pendingUpdate: UpdateCandidate | null = null;
let isApplying = false;

function requestHeaders() {
    const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": `Midnightcord-Updater/${VERSION}`,
        "X-GitHub-Api-Version": "2022-11-28"
    };

    const token = process.env.MIDNIGHTCORD_GITHUB_TOKEN?.trim();
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
}

async function githubGet<T = any>(endpoint: string): Promise<T> {
    return fetchJson<T>(API_BASE + endpoint, { headers: requestHeaders() });
}

function isNewer(current: string, candidate: string): boolean {
    const parse = (version: string) => version.replace(/^v/, "").split(".").map(part => Number.parseInt(part, 10) || 0);
    const currentParts = parse(current);
    const candidateParts = parse(candidate);

    for (let index = 0; index < Math.max(currentParts.length, candidateParts.length); index++) {
        if ((candidateParts[index] ?? 0) > (currentParts[index] ?? 0)) return true;
        if ((candidateParts[index] ?? 0) < (currentParts[index] ?? 0)) return false;
    }
    return false;
}

function assertReleaseAssetUrl(value: string, tag: string, name: string): string {
    const url = new URL(value);
    const expectedPath = `/${REPOSITORY}/releases/download/${tag}/${name}`;
    if (url.origin !== "https://github.com" || url.username || url.password || url.pathname !== expectedPath) {
        throw new Error("GitHub returned an unexpected update asset URL");
    }
    return url.toString();
}

function normalizeReleaseNotes(body: unknown): string | undefined {
    if (typeof body !== "string") return;
    const notes = body.replace(/\r\n?/g, "\n").trim();
    if (!notes) return;
    return notes.length > MAX_RELEASE_NOTES_LENGTH
        ? notes.slice(0, MAX_RELEASE_NOTES_LENGTH - 1).trimEnd() + "…"
        : notes;
}

function makeReleaseEntry(tag: string, body: unknown, message: string): UpdateEntry {
    const releaseNotes = normalizeReleaseNotes(body);
    return {
        hash: tag,
        author: "Midnightcord",
        message,
        ...(releaseNotes ? { releaseNotes } : {}),
        releaseUrl: REPO_URL + "/releases/tag/" + tag
    };
}

function getInstalledUpdateTag(): string | null {
    try {
        // The native loader only copies this ZIP manifest into the live distribution after a successful update.
        const manifest = JSON.parse(readFileSync(join(__dirname, UPDATE_MANIFEST_FILE), "utf8"));
        return manifest?.version === VERSION ? CURRENT_VERSION : null;
    } catch {
        return null;
    }
}

async function getReleaseNotes(tag?: string): Promise<UpdateEntry | null> {
    const releaseTag = tag === undefined ? getInstalledUpdateTag() : tag;
    if (typeof releaseTag !== "string" || releaseTag.trim() !== releaseTag || !RELEASE_TAG.test(releaseTag)) return null;

    const release = await fetchJson(API_BASE + "/releases/tags/" + releaseTag, {
        headers: requestHeaders(),
        signal: AbortSignal.timeout(RELEASE_NOTES_TIMEOUT_MS)
    });
    if (release?.tag_name !== releaseTag || release.draft || release.prerelease) return null;
    return makeReleaseEntry(releaseTag, release.body, "Midnightcord " + releaseTag);
}

async function fetchUpdateCandidate(expectedTag?: string): Promise<UpdateCandidate | null> {
    const release = await githubGet(expectedTag ? "/releases/tags/" + expectedTag : "/releases/latest");
    const latestTag = release?.tag_name;

    if (release?.draft || release?.prerelease) return null;
    if (typeof latestTag !== "string" || !RELEASE_TAG.test(latestTag) || !isNewer(CURRENT_VERSION, latestTag)) return null;
    if (expectedTag !== undefined && latestTag !== expectedTag) return null;

    const version = latestTag.replace(/^v/, "");
    const archiveName = "Midnightcord-Update-" + version + ".zip";
    const checksumName = archiveName + ".sha256";
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const archive = assets.find((asset: any) => asset?.name === archiveName);
    const checksum = assets.find((asset: any) => asset?.name === checksumName);

    if (!archive?.browser_download_url || !checksum?.browser_download_url) {
        throw new Error("Release " + latestTag + " has no verified native update payload");
    }
    const size = Number(archive.size);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_ARCHIVE_SIZE) {
        throw new Error("Native update payload has an invalid size");
    }

    return {
        entry: makeReleaseEntry(latestTag, release.body, "Nouvelle version disponible : " + latestTag),
        downloadUrl: assertReleaseAssetUrl(archive.browser_download_url, latestTag, archiveName),
        checksumUrl: assertReleaseAssetUrl(checksum.browser_download_url, latestTag, checksumName)
    };
}

async function getUpdates(): Promise<UpdateEntry[]> {
    const candidate = await fetchUpdateCandidate();
    checkedUpdate = candidate;
    return candidate ? [candidate.entry] : [];
}

async function prepareUpdate(expectedTag?: string): Promise<boolean> {
    if (expectedTag !== undefined && (typeof expectedTag !== "string" || !RELEASE_TAG.test(expectedTag))) return false;

    pendingUpdate = expectedTag !== undefined && checkedUpdate?.entry.hash === expectedTag
        ? checkedUpdate
        : await fetchUpdateCandidate(expectedTag);
    return pendingUpdate !== null;
}

function extractVerifiedUpdate(data: Buffer, version: string) {
    const files = unzipSync(data);
    const entries = Object.entries(files);
    const extractedSize = entries.reduce((total, [, content]) => total + content.byteLength, 0);
    if (extractedSize <= 0 || extractedSize > MAX_EXTRACTED_SIZE) {
        throw new Error("Native update payload expands to an invalid size");
    }

    rmSync(STAGING_DIR, { recursive: true, force: true });
    mkdirSync(STAGING_DIR, { recursive: true });
    const stagingRoot = resolve(STAGING_DIR) + sep;

    for (const [archivePath, content] of entries) {
        const normalized = archivePath.replaceAll("\\", "/");
        if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
            throw new Error("Native update payload contains an invalid path");
        }

        const outputPath = resolve(STAGING_DIR, normalized);
        if (!outputPath.startsWith(stagingRoot)) {
            throw new Error("Native update payload contains a path traversal");
        }
        if (normalized.endsWith("/")) {
            mkdirSync(outputPath, { recursive: true });
            continue;
        }

        mkdirSync(dirname(outputPath), { recursive: true });
        writeFileSync(outputPath, content, { flush: true });
    }

    for (const required of ["patcher.js", "preload.js", "renderer.js", "package.json", UPDATE_MANIFEST_FILE]) {
        if (!existsSync(join(STAGING_DIR, required))) {
            throw new Error(`Native update payload is missing ${required}`);
        }
    }

    const manifest = JSON.parse(readFileSync(join(STAGING_DIR, UPDATE_MANIFEST_FILE), "utf8"));
    if (manifest.version !== version.replace(/^v/, "")) {
        throw new Error("Native update payload version does not match the GitHub release");
    }
}

async function stageUpdate(expectedTag?: string): Promise<boolean> {
    const candidate = pendingUpdate;
    if (!candidate || isApplying || expectedTag !== undefined && candidate.entry.hash !== expectedTag) return false;
    isApplying = true;

    try {
        const headers = requestHeaders();
        const [data, checksumData] = await Promise.all([
            fetchBuffer(candidate.downloadUrl, { headers }),
            fetchBuffer(candidate.checksumUrl, { headers })
        ]);
        if (data.byteLength <= 0 || data.byteLength > MAX_ARCHIVE_SIZE) {
            throw new Error("Downloaded native update has an invalid size");
        }

        const expectedHash = checksumData.toString("utf8").trim().split(/\s+/)[0]?.toLowerCase();
        const actualHash = createHash("sha256").update(data).digest("hex");
        if (!expectedHash || !/^[a-f0-9]{64}$/.test(expectedHash) || actualHash !== expectedHash) {
            throw new Error("Native update SHA256 verification failed");
        }

        extractVerifiedUpdate(data, candidate.entry.hash);
        writeFileSync(PENDING_UPDATE_MARKER, JSON.stringify({
            version: candidate.entry.hash,
            stagingDir: STAGING_DIR,
            destDir: __dirname,
            createdAt: Date.now()
        }), { flush: true });

        if (pendingUpdate === candidate) pendingUpdate = null;
        return true;
    } catch (error) {
        rmSync(STAGING_DIR, { recursive: true, force: true });
        throw error;
    } finally {
        isApplying = false;
    }
}

ipcMain.handle(IpcEvents.GET_REPO, serializeErrors(() => REPO_URL));
ipcMain.handle(IpcEvents.GET_UPDATES, serializeErrors(getUpdates));
ipcMain.handle(IpcEvents.GET_RELEASE_NOTES, serializeErrors((_event, tag?: string) => getReleaseNotes(tag)));
ipcMain.handle(IpcEvents.UPDATE, serializeErrors((_event, expectedTag?: string) => prepareUpdate(expectedTag)));
ipcMain.handle(IpcEvents.BUILD, serializeErrors((_event, expectedTag?: string) => stageUpdate(expectedTag)));
