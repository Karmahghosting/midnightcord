/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Midnightcord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { posix } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { buildSync } from "esbuild";
import { strToU8, unzipSync, zipSync } from "fflate";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const { outputFiles } = buildSync({
    absWorkingDir: root,
    entryPoints: ["src/main/updater/http.ts"],
    bundle: true,
    format: "cjs",
    platform: "node",
    external: ["@main/utils/http", "electron", "fflate", "original-fs"],
    define: { VERSION: '"1.32.3"', IS_VESKTOP: "false", IS_EQUIBOP: "false" },
    write: false
});

const source = outputFiles[0].text;
const repo = "Karmahghosting/midnightcord";
const releases = "https://api.github.com/repos/" + repo + "/releases";
const github = "https://github.com/" + repo + "/releases";
const markerPath = "/fixture/dist/midnightcord-pending-update.json";
const installedManifestPath = "/fixture/dist/midnightcord-update.json";

function makeRelease(tag, body, manifestVersion = tag.replace(/^v/, "")) {
    const version = tag.replace(/^v/, "");
    const name = "Midnightcord-Update-" + version + ".zip";
    const pack = Object.fromEntries(["patcher.js", "preload.js", "renderer.js", "package.json"].map(file => [file, strToU8("fixture")]));
    pack["midnightcord-update.json"] = strToU8(JSON.stringify({ version: manifestVersion }));
    const archive = Buffer.from(zipSync(pack));
    const hash = createHash("sha256").update(archive).digest("hex");
    const archiveUrl = github + "/download/" + tag + "/" + name;
    const checksumUrl = archiveUrl + ".sha256";

    return {
        response: {
            tag_name: tag,
            body,
            html_url: "https://unexpected.invalid",
            assets: [
                { name, browser_download_url: archiveUrl, size: archive.length },
                { name: name + ".sha256", browser_download_url: checksumUrl }
            ]
        },
        downloads: [[archiveUrl, archive], [checksumUrl, Buffer.from(hash + " " + name)]]
    };
}

function fixture(...entries) {
    const requests = [];
    const downloaded = [];
    const metadata = new Map();
    const downloads = new Map(entries.flatMap(entry => entry.downloads));
    const files = new Map();
    const handlers = new Map();
    const deps = {
        "@main/utils/http": {
            async fetchJson(url) {
                requests.push(url);
                assert(metadata.has(url), "Unexpected GitHub metadata URL " + url);
                const result = metadata.get(url);
                return typeof result === "function" ? result() : result;
            },
            async fetchBuffer(url) {
                downloaded.push(url);
                assert(downloads.has(url), "Unexpected GitHub asset URL " + url);
                return downloads.get(url);
            }
        },
        electron: {
            app: { getPath: () => "/fixture" },
            ipcMain: { handle: (name, handler) => handlers.set(name, handler) }
        },
        fflate: { unzipSync },
        "original-fs": {
            existsSync: path => files.has(path),
            mkdirSync() { },
            readFileSync: path => Buffer.from(files.get(path)).toString(),
            rmSync(path) {
                for (const file of files.keys()) if (file.startsWith(path + "/")) files.delete(file);
            },
            writeFileSync: (path, data) => files.set(path, data)
        },
        path: posix
    };
    const module = { exports: {} };
    runInNewContext(source, {
        module, exports: module.exports, __dirname: "/fixture/dist", process: { env: {} }, URL, AbortSignal, Error,
        require: name => Object.hasOwn(deps, name) ? deps[name] : require(name)
    });
    const invoke = async (name, ...args) => structuredClone(await handlers.get(name)({}, ...args));
    return {
        requests, downloaded,
        respond: (endpoint, result) => metadata.set(releases + endpoint, result),
        check: () => invoke("VencordGetUpdates"),
        notes: (...args) => invoke("MidnightcordGetReleaseNotes", ...args),
        setInstalledManifest: raw => files.set(installedManifestPath, raw),
        prepare: (...args) => invoke("VencordUpdate", ...args),
        stage: (...args) => invoke("VencordBuild", ...args),
        stagedTag: () => files.has(markerPath) ? JSON.parse(files.get(markerPath)).version : undefined
    };
}

test("the original update row carries bounded release notes and the canonical release URL", async () => {
    const release = makeRelease("v1.32.4", " \r\n## Spotify\r\n\r\n- Reconnexion plus stable\r ");
    const f = fixture(release);
    f.respond("/latest", release.response);
    assert.deepEqual(await f.check(), { ok: true, value: [{
        hash: "v1.32.4",
        author: "Midnightcord",
        message: "Nouvelle version disponible : v1.32.4",
        releaseNotes: "## Spotify\n\n- Reconnexion plus stable",
        releaseUrl: github + "/tag/v1.32.4"
    }] });
    assert.deepEqual(f.requests, [releases + "/latest"]);
    assert.deepEqual(f.downloaded, []);
});

test("missing and oversized bodies are handled and no row is returned for the installed version", async () => {
    const short = makeRelease("v1.32.4", ["not a string"]);
    const huge = makeRelease("v1.32.5", "x".repeat(20_000));
    const current = makeRelease("v1.32.3", "Already installed");
    const f = fixture(short, huge, current);
    f.respond("/latest", short.response);
    assert.equal(Object.hasOwn((await f.check()).value[0], "releaseNotes"), false);
    f.respond("/latest", huge.response);
    const notes = (await f.check()).value[0].releaseNotes;
    assert.equal(notes.length, 12_000);
    assert(notes.endsWith("…"));
    f.respond("/latest", current.response);
    assert.deepEqual(await f.check(), { ok: true, value: [] });
});

test("concurrent update checks each return notes for the release that they fetched", async () => {
    const a = makeRelease("v1.32.4", "First notes");
    const b = makeRelease("v1.32.5", "Second notes");
    const f = fixture(a, b);
    const replies = [a.response, b.response];
    f.respond("/latest", () => replies.shift());
    const results = await Promise.all([f.check(), f.check()]);
    assert.deepEqual(results.map(({ value: [entry] }) => [entry.hash, entry.releaseNotes]), [
        ["v1.32.4", "First notes"], ["v1.32.5", "Second notes"]
    ]);
});

test("a passive check after preparation cannot replace the release that gets staged", async () => {
    const shown = makeRelease("v1.32.4", "Shown release");
    const newer = makeRelease("v1.32.5", "Newer release");
    const f = fixture(shown, newer);
    f.respond("/latest", shown.response);
    const { hash } = (await f.check()).value[0];
    assert.deepEqual(await f.prepare(hash), { ok: true, value: true });
    assert.deepEqual(f.requests, [releases + "/latest"], "The displayed release avoids a duplicate metadata request");

    f.respond("/latest", newer.response);
    assert.equal((await f.check()).value[0].hash, "v1.32.5");
    assert.deepEqual(await f.stage("v1.32.5"), { ok: true, value: false });
    assert.deepEqual(await f.stage(hash), { ok: true, value: true });
    assert.deepEqual(f.downloaded, shown.downloads.map(([url]) => url));
    assert.equal(f.stagedTag(), hash);
});

test("preparing displaced notes resolves the exact tag and rejects a different release", async () => {
    const shown = makeRelease("v1.32.4", "Shown release");
    const newer = makeRelease("v1.32.5", "Newer release");
    const f = fixture(shown, newer);
    f.respond("/latest", shown.response);
    const { hash } = (await f.check()).value[0];
    f.respond("/latest", newer.response);
    await f.check();

    f.respond("/tags/" + hash, newer.response);
    assert.deepEqual(await f.prepare(hash), { ok: true, value: false });
    assert.deepEqual(await f.stage(hash), { ok: true, value: false });
    f.respond("/tags/" + hash, { ...shown.response, prerelease: true });
    assert.deepEqual(await f.prepare(hash), { ok: true, value: false });
    f.respond("/tags/" + hash, shown.response);
    assert.deepEqual(await f.prepare(hash), { ok: true, value: true });
    assert.deepEqual(await f.stage(hash), { ok: true, value: true });
    assert.equal(f.stagedTag(), hash);
    assert.deepEqual(f.requests, [
        releases + "/latest", releases + "/latest",
        releases + "/tags/" + hash, releases + "/tags/" + hash, releases + "/tags/" + hash
    ]);
});

test("a malformed expected tag is rejected before contacting GitHub", async () => {
    const f = fixture();
    assert.deepEqual(await f.prepare("../latest"), { ok: true, value: false });
    assert.deepEqual(f.requests, []);
});

test("legacy parameterless preparation and staging stay supported", async () => {
    const release = makeRelease("v1.32.4", null);
    const f = fixture(release);
    f.respond("/latest", release.response);
    assert.deepEqual(await f.prepare(), { ok: true, value: true });
    assert.deepEqual(await f.stage(), { ok: true, value: true });
    assert.equal(f.stagedTag(), "v1.32.4");
});

test("the downloaded manifest still has to match the selected release", async () => {
    const mismatched = makeRelease("v1.32.5", null, "1.32.6");
    const f = fixture(mismatched);
    f.respond("/latest", mismatched.response);
    assert.deepEqual(await f.prepare(), { ok: true, value: true });
    const error = await f.stage();
    assert.equal(error.ok, false);
    assert.match(error.error.message, /version does not match/);
    assert.equal(f.stagedTag(), undefined);
});

test("startup notes skip fresh installs, malformed manifests and another installed version", async () => {
    const fresh = fixture();
    assert.deepEqual(await fresh.notes(), { ok: true, value: null });
    for (const raw of ["{malformed", "null", JSON.stringify({ version: "1.32.2" })]) {
        fresh.setInstalledManifest(raw);
        assert.deepEqual(await fresh.notes(), { ok: true, value: null });
    }
    assert.deepEqual(fresh.requests, []);
    assert.deepEqual(fresh.downloaded, []);
});

test("startup notes use the installed version even when a newer release is available", async () => {
    const f = fixture();
    f.setInstalledManifest(JSON.stringify({ version: "1.32.3" }));
    f.respond("/latest", { tag_name: "v1.32.5", body: "Wrong release notes" });
    f.respond("/tags/v1.32.3", { tag_name: "v1.32.3", body: " \r\n- Installed release " });
    assert.deepEqual(await f.notes(), { ok: true, value: {
        hash: "v1.32.3",
        author: "Midnightcord",
        message: "Midnightcord v1.32.3",
        releaseNotes: "- Installed release",
        releaseUrl: github + "/tag/v1.32.3"
    } });
    assert.deepEqual(f.requests, [releases + "/tags/v1.32.3"]);
    assert.deepEqual(f.downloaded, []);
});

test("manually looking up a release needs neither an update manifest nor downloadable assets", async () => {
    const f = fixture();
    f.respond("/tags/v1.32.4", { tag_name: "v1.32.4", body: "Spotify reconnects", html_url: "https://example.invalid" });
    f.respond("/tags/v1.32.2", { tag_name: "v1.32.2", body: null });
    const exact = await f.notes("v1.32.4");
    assert.equal(exact.value.hash, "v1.32.4");
    assert.equal(exact.value.releaseNotes, "Spotify reconnects");
    assert.equal(exact.value.releaseUrl, github + "/tag/v1.32.4");
    const older = await f.notes("v1.32.2");
    assert.equal(older.value.hash, "v1.32.2");
    assert.equal(Object.hasOwn(older.value, "releaseNotes"), false);
    assert.deepEqual(f.requests, [releases + "/tags/v1.32.4", releases + "/tags/v1.32.2"]);
    assert.deepEqual(f.downloaded, []);
});

test("release notes reject invalid tags and mismatched or unpublished GitHub releases", async () => {
    const f = fixture();
    for (const invalid of ["../latest", "v1.32.4\n", "v1.32.4-beta", " v1.32.4", null, 1324]) {
        assert.deepEqual(await f.notes(invalid), { ok: true, value: null });
    }
    assert.deepEqual(f.requests, []);
    for (const release of [
        null, { tag_name: "v1.32.3" },
        { tag_name: "v1.32.4", draft: true }, { tag_name: "v1.32.4", prerelease: true }
    ]) {
        f.respond("/tags/v1.32.4", release);
        assert.deepEqual(await f.notes("v1.32.4"), { ok: true, value: null });
    }
});

test("an unavailable exact release reports a retryable IPC error without using latest", async () => {
    const f = fixture();
    const endpoint = "/tags/v1.32.4";
    f.respond(endpoint, () => { throw new Error("GitHub unavailable"); });
    const unavailable = await f.notes("v1.32.4");
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.error.message, "GitHub unavailable");
    f.respond(endpoint, { tag_name: "v1.32.4", body: "Recovered" });
    assert.equal((await f.notes("v1.32.4")).value.releaseNotes, "Recovered");
    assert.deepEqual(f.requests, [releases + endpoint, releases + endpoint]);
});
