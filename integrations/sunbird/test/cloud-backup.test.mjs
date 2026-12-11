/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { readCloudBackupPreferences, readCloudBackupSnapshot, readCloudQuickCss, writeCloudBackupPreferences } from "../cloud-backup.mts";

const { checksumBytes, createCloudKey, decryptCloudPayload, deriveCloudAuthorization, encryptCloudPayload } = cloudCrypto;
const manifestUrl = "https://api.midnightcord.fr/v1/cloud/manifest";
const settingsUrl = "https://api.midnightcord.fr/v1/cloud/data/settings";
const quickCssUrl = "https://api.midnightcord.fr/v1/cloud/data/quickCss";

async function fixture(backup) {
    const key = createCloudKey();
    const bytes = await encryptCloudPayload(key, JSON.stringify(backup));
    const checksum = await checksumBytes(bytes);
    const entry = { key: "settings", size: bytes.length, version: 3, checksum, etag: `"3-${checksum}"` };
    return { key, bytes, entry };
}

function manifestResponse(entries) {
    return Response.json({ schema: 1, entries });
}

function dataResponse(body, entry, headerOverrides) {
    return new Response(body, {
        headers: {
            "Content-Type": "application/octet-stream",
            ETag: entry.etag,
            "X-Midnightcord-Version": String(entry.version),
            "X-Midnightcord-Checksum": entry.checksum,
            ...headerOverrides
        }
    });
}

async function cssFixture(css, key = createCloudKey()) {
    const bytes = await encryptCloudPayload(key, css);
    const checksum = await checksumBytes(bytes);
    return { key, bytes, entry: { key: "quickCss", size: bytes.length, version: 5, checksum, etag: `"5-${checksum}"` } };
}

test("restores the authenticated QuickCSS item separately from plugin settings", async () => {
    const css = ".test::before { content: 'étoile'; }\r\n";
    const { entry: settings } = await fixture({ plugins: {} });
    const { key, bytes, entry } = await cssFixture(css);
    const auth = await deriveCloudAuthorization(key);
    const calls = [];

    const result = await readCloudQuickCss(key, async (url, request) => {
        calls.push(url);
        assert.equal(request.method, "GET");
        assert.equal(request.redirect, "error");
        assert.equal(request.credentials, "omit");
        assert.equal(request.headers.Authorization, `Bearer ${auth}`);
        assert.equal(request.body, undefined);
        return url === manifestUrl ? manifestResponse([settings, entry]) : dataResponse(bytes, entry);
    });

    assert.deepEqual(calls, [manifestUrl, quickCssUrl]);
    assert.equal(result, css);
});

test("rejects missing, duplicate or oversized QuickCSS without requesting its payload", async () => {
    const { entry: settings } = await fixture({ plugins: {} });
    const { key, entry } = await cssFixture(".fixture {}");
    for (const [entries, diagnostic] of [
        [[settings], /Aucune sauvegarde QuickCSS/],
        [[entry, entry], /référence.*invalide/],
        [[{ ...entry, size: 256 * 1024 + 30 }], /limite de 256 Kio/]
    ]) {
        const calls = [];
        await assert.rejects(readCloudQuickCss(key, async url => {
            calls.push(url);
            return manifestResponse(entries);
        }), diagnostic);
        assert.deepEqual(calls, [manifestUrl]);
    }
});

test("verifies QuickCSS revisions, ciphertext and the decryption key", async () => {
    const { key, entry, bytes } = await cssFixture(".fixture {}");
    const corrupted = bytes.slice();
    corrupted[13] ^= 0xff;
    for (const [payload, cloudKey, diagnostic] of [
        [dataResponse(bytes, entry, { ETag: '"other"' }), key, /changé pendant la lecture/],
        [dataResponse(corrupted, entry), key, /intégrité/],
        [dataResponse(bytes, entry), createCloudKey(), /déchiffrée/]
    ]) {
        await assert.rejects(readCloudQuickCss(cloudKey, async url =>
            url === manifestUrl ? manifestResponse([entry]) : payload), diagnostic);
    }
});

test("distinguishes cleared QuickCSS from invalid text", async () => {
    for (const [css, diagnostic] of [["", /QuickCSS du Cloud est vide/], ["\r\n", /QuickCSS du Cloud est vide/], [".x { \0 }", /QuickCSS du Cloud est invalide/]]) {
        const { key, entry, bytes } = await cssFixture(css);
        await assert.rejects(readCloudQuickCss(key, async url =>
            url === manifestUrl ? manifestResponse([entry]) : dataResponse(bytes, entry)), diagnostic);
    }
});

const cwd = fileURLToPath(new URL("../../../", import.meta.url));

async function runQuickCssCli(args, fixture, withoutHardLinks = false) {
    // Replace fetch in the CLI subprocess before the build script loads. Only synthetic strings reach it.
    const setup = fixture ? `
        const entry = ${JSON.stringify(fixture.entry)};
        const auth = ${JSON.stringify(await deriveCloudAuthorization(fixture.key))};
        globalThis.fetch = async (url, request) => {
            if (request.method !== 'GET' || request.headers.Authorization !== 'Bearer ' + auth) throw new Error('test request');
            if (url === ${JSON.stringify(manifestUrl)}) return Response.json({ schema: 1, entries: [entry] });
            if (url !== ${JSON.stringify(quickCssUrl)}) throw new Error('test route');
            return new Response(Buffer.from(${JSON.stringify(Buffer.from(fixture.bytes).toString("base64"))}, 'base64'), {
                headers: { 'Content-Type': 'application/octet-stream', ETag: entry.etag,
                    'X-Midnightcord-Version': String(entry.version), 'X-Midnightcord-Checksum': entry.checksum }
            });
        };
    ` : `globalThis.fetch = () => { throw new Error('test contacted fetch'); };`;
    const filesystemSetup = withoutHardLinks ? `
        import fs from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        fs.link = () => Promise.reject(Object.assign(new Error('unsupported hard link'), { code: 'ENOTSUP' }));
        syncBuiltinESMExports();
    ` : "";
    const preload = "data:text/javascript;base64," + Buffer.from(setup + filesystemSetup).toString("base64");
    const child = spawn(process.execPath, ["--import", "tsx", "--import", preload, "scripts/build/buildSunbird.mjs", ...args], { cwd, windowsHide: true });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.stdin.end(fixture?.key);
    const [exitCode] = await once(child, "close");
    return { exitCode, output };
}

test("CLI exports a new file without exposing decrypted CSS or overwriting an existing file", async t => {
    const directory = await mkdtemp(join(tmpdir(), "midnightcord-quickcss-test-"));
    const destination = join(directory, "quickcss restore.css");
    const fallbackDestination = join(directory, "fallback.css");
    const emptyDestination = join(directory, "empty.css");
    t.after(async () => {
        await unlink(destination).catch(() => { });
        await unlink(fallbackDestination).catch(() => { });
        await unlink(emptyDestination).catch(() => { });
        await rmdir(directory);
    });
    const css = ".fresh { color: rebeccapurple; }\r\n";
    const args = ["--cloud-key-stdin", "--cloud-quickcss", destination];
    const saved = await runQuickCssCli(args, await cssFixture(css));
    assert.equal(saved.exitCode, 0, saved.output);
    assert.match(saved.output, /\/midnightcord-quickcss/);
    assert.ok(!saved.output.includes(css.trim()));
    assert.equal(await readFile(destination, "utf8"), css);

    const fallback = await runQuickCssCli(["--cloud-key-stdin", "--cloud-quickcss", fallbackDestination], await cssFixture(css), true);
    assert.equal(fallback.exitCode, 0, fallback.output);
    assert.equal(await readFile(fallbackDestination, "utf8"), css);

    const existing = await runQuickCssCli(args, await cssFixture(".changed {}"), true);
    assert.notEqual(existing.exitCode, 0);
    assert.match(existing.output, /destination existe déjà/);
    assert.equal(await readFile(destination, "utf8"), css);

    const empty = await runQuickCssCli(["--cloud-key-stdin", "--cloud-quickcss", emptyDestination], await cssFixture(""));
    assert.notEqual(empty.exitCode, 0);
    assert.match(empty.output, /QuickCSS du Cloud est vide/);
    assert.deepEqual((await readdir(directory)).sort(), ["fallback.css", "quickcss restore.css"]);
});

test("CLI rejects incompatible QuickCSS modes and destination formats before reading the Cloud key", async () => {
    for (const [args, diagnostic] of [
        [["--cloud-quickcss", "local.css"], /indépendamment des autres modes/],
        [["--cloud-key-stdin", "--cloud-quickcss", "local.css", "--restore-json"], /indépendamment des autres modes/],
        [["--cloud-key-stdin", "--cloud-quickcss", "local.txt"], /fichier de destination \.css/]
    ]) {
        const result = await runQuickCssCli(args);
        assert.notEqual(result.exitCode, 0);
        assert.match(result.output, diagnostic);
        assert.doesNotMatch(result.output, /test contacted fetch|doit contenir une clé/);
    }
});

test("restores only allowed preferences after both authenticated read-only requests", async () => {
    const { key, bytes, entry } = await fixture({
        settings: {
            plugins: {
                UnitConverter: { enabled: true, myUnits: "metric", credential: "fixture-private-data" },
                NormalizeMessageLinks: { enabled: false },
                GifTeams: { enabled: true, teams: ["fixture-private-data"] }
            },
            cloud: { credential: "fixture-private-data" }
        },
        quickCss: ".fixture {}"
    });
    const auth = await deriveCloudAuthorization(key);
    const calls = [];

    const result = await readCloudBackupPreferences(key, async (url, request) => {
        calls.push(url);
        assert.equal(request.method, "GET");
        assert.equal(request.redirect, "error");
        assert.equal(request.credentials, "omit");
        assert.equal(request.cache, "no-store");
        assert.equal(request.signal.aborted, false);
        assert.equal(request.headers.Authorization, `Bearer ${auth}`);
        assert.ok(!JSON.stringify(request.headers).includes(key));
        assert.equal(request.body, undefined);
        assert.equal(request.headers["If-Match"], undefined);
        return url === manifestUrl ? manifestResponse([entry]) : dataResponse(bytes, entry);
    });

    assert.deepEqual(calls, [manifestUrl, settingsUrl]);
    assert.deepEqual(result, {
        UnitConverter: { enabled: true, myUnits: "metric" },
        NormalizeMessageLinks: { enabled: false }
    });
});

test("missing, ambiguous and oversized settings references stop before requesting data", async () => {
    const { key, entry } = await fixture({ plugins: {} });
    for (const [entries, diagnostic] of [
        [[{ ...entry, key: "quickCss" }], /Aucune sauvegarde/],
        [[entry, entry], /référence.*invalide/],
        [[{ ...entry, size: 2 * 1024 * 1024 + 1 }], /référence.*invalide/]
    ]) {
        const calls = [];
        await assert.rejects(readCloudBackupPreferences(key, async url => {
            calls.push(url);
            return manifestResponse(entries);
        }), diagnostic);
        assert.deepEqual(calls, [manifestUrl]);
    }
});

test("rejects headers from a changing backup and rejects corrupted bodies", async () => {
    const { key, bytes, entry } = await fixture({ plugins: {} });
    const corrupted = bytes.slice();
    corrupted[13] ^= 0xff;
    for (const [download, diagnostic] of [
        [dataResponse(bytes, entry, { ETag: '"changed"' }), /changé pendant la lecture/],
        [dataResponse(bytes, entry, { "X-Midnightcord-Version": "4" }), /changé pendant la lecture/],
        [dataResponse(bytes, entry, { "X-Midnightcord-Checksum": "changed" }), /changé pendant la lecture/],
        [dataResponse(corrupted, entry), /intégrité/],
        [dataResponse(bytes.subarray(0, -1), entry), /intégrité/],
        [new Response(null, { status: 404 }), /changé pendant la lecture/]
    ]) {
        await assert.rejects(readCloudBackupPreferences(key, async url =>
            url === manifestUrl ? manifestResponse([entry]) : download), diagnostic);
    }
});

test("bounds streamed data even without Content-Length", async () => {
    const { key, bytes, entry } = await fixture({ plugins: {} });
    let cancelled = false;
    const stream = new ReadableStream({
        start(controller) {
            controller.enqueue(bytes);
            controller.enqueue(new Uint8Array(1));
        },
        cancel() { cancelled = true; }
    });
    await assert.rejects(readCloudBackupPreferences(key, async url => url === manifestUrl
        ? manifestResponse([entry]) : dataResponse(stream, entry)), /dépasse la taille/);
    assert.equal(cancelled, true);
});

test("checks actual authenticated encryption and rejects unsupported backup data", async () => {
    const wrongKey = createCloudKey();
    const { bytes, entry } = await fixture({ plugins: {} });
    await assert.rejects(readCloudBackupPreferences(wrongKey, async url => url === manifestUrl
        ? manifestResponse([entry]) : dataResponse(bytes, entry)), /déchiffrée/);

    const invalid = await fixture({ settings: { unexpected: "fixture-private-data" } });
    await assert.rejects(readCloudBackupPreferences(invalid.key, async url => url === manifestUrl
        ? manifestResponse([invalid.entry]) : dataResponse(invalid.bytes, invalid.entry)), {
        message: "Les réglages de la sauvegarde Cloud sont invalides."
    });
});

test("reports fixed diagnostics for authorization and transport errors", async () => {
    const key = createCloudKey();
    let requests = 0;
    await assert.rejects(readCloudBackupPreferences("fixture-private-data", async () => { requests++; }), /clé Cloud Midnightcord est invalide/);
    assert.equal(requests, 0);
    await assert.rejects(readCloudBackupPreferences(key, async () => new Response(key, { status: 403 })), {
        message: "Le Cloud a refusé la clé."
    });
    await assert.rejects(readCloudBackupPreferences(key, async () => { throw new Error(key); }), {
        message: "Impossible de lire la sauvegarde Cloud."
    });
});

test("reports the Cloud deadline without forwarding the abort reason", async t => {
    const key = createCloudKey();
    const controller = new AbortController();
    t.mock.method(AbortSignal, "timeout", timeout => {
        assert.equal(timeout, 15_000);
        return controller.signal;
    });
    await assert.rejects(readCloudBackupPreferences(key, async (_, { signal }) => {
        controller.abort(new Error(key));
        signal.throwIfAborted();
    }), { message: "Le Cloud n’a pas répondu à temps." });
});

test("reads a sparse revision and conditionally writes only supported fields to the binary backup", async () => {
    const backup = {
        settings: {
            plugins: {
                UnitConverter: { myUnits: "imperial", otherSetting: "keep me" },
                SecretGuard: { enabled: false, unwanted: "keep me too" },
                GifTeams: { enabled: true }
            },
            themeLinks: ["https://example.com/theme.css"]
        },
        quickCss: ".keep {}"
    };
    const { key, bytes, entry } = await fixture(backup);
    const auth = await deriveCloudAuthorization(key);
    const calls = [];
    let updated;
    const fetchImpl = async (url, request) => {
        calls.push([request.method, url]);
        assert.equal(request.headers.Authorization, `Bearer ${auth}`);
        if (url === manifestUrl) return manifestResponse([entry]);
        if (request.method === "GET") return dataResponse(bytes, entry);
        assert.equal(request.method, "PUT");
        assert.equal(request.redirect, "error");
        assert.equal(request.cache, "no-store");
        assert.equal(request.credentials, "omit");
        assert.equal(request.headers["If-Match"], entry.etag);
        assert.equal(request.headers["Content-Type"], "application/octet-stream");
        assert.equal(request.body instanceof ArrayBuffer, true);
        const ciphertext = new Uint8Array(request.body);
        const checksum = await checksumBytes(ciphertext);
        assert.equal(request.headers["X-Midnightcord-Checksum"], checksum);
        assert.equal(ciphertext[0], 1);
        assert.deepEqual(JSON.parse(await decryptCloudPayload(key, ciphertext)), {
            ...backup,
            settings: {
                ...backup.settings,
                plugins: {
                    ...backup.settings.plugins,
                    UnitConverter: { myUnits: "metric", otherSetting: "keep me" },
                    SecretGuard: { enabled: true, unwanted: "keep me too" }
                }
            }
        });
        const version = entry.version + 1;
        updated = { ...entry, version, checksum, size: ciphertext.length, etag: `"${version}-${checksum}"` };
        return Response.json(updated, { headers: { ETag: updated.etag } });
    };

    assert.deepEqual(await readCloudBackupSnapshot(key, fetchImpl), {
        revision: entry.etag,
        plugins: { UnitConverter: { myUnits: "imperial" }, SecretGuard: { enabled: false } }
    });
    const result = await writeCloudBackupPreferences(key, entry.etag, {
        UnitConverter: { myUnits: "metric", otherSetting: "overwrite" },
        SecretGuard: { enabled: true, unwanted: "overwrite" },
        GifTeams: { enabled: false }
    }, fetchImpl);
    assert.deepEqual(result, { revision: updated.etag });
    assert.deepEqual(calls, [
        ["GET", manifestUrl], ["GET", settingsUrl], ["GET", manifestUrl], ["GET", settingsUrl], ["PUT", settingsUrl]
    ]);
});

test("rejects stale manifests and reads and never retries a conditional write conflict", async () => {
    const { key, bytes, entry } = await fixture({ plugins: {} });
    const patch = { SecretGuard: { enabled: true } };
    const nextVersion = entry.version + 1;
    const next = { ...entry, version: nextVersion, etag: `"${nextVersion}-${entry.checksum}"` };
    for (const [entries, download, expectedCalls] of [
        [[], undefined, ["GET"]],
        [[next], undefined, ["GET"]],
        [[entry], dataResponse(bytes, next), ["GET", "GET"]],
        [[entry], dataResponse(bytes, entry), ["GET", "GET", "PUT"]]
    ]) {
        const calls = [];
        const result = await writeCloudBackupPreferences(key, entry.etag, patch, async (url, { method }) => {
            calls.push(method);
            if (method === "PUT") return new Response("fixture-private-data", { status: 412 });
            return url === manifestUrl ? manifestResponse(entries) : download;
        });
        assert.deepEqual(result, { conflict: true });
        assert.deepEqual(calls, expectedCalls);
    }
});

test("stops unchanged, cancelled and oversized settings before dispatching a write", async () => {
    const { key, bytes, entry } = await fixture({ plugins: { SecretGuard: { enabled: true } } });
    const controller = new AbortController();
    const requests = [];
    const fetchImpl = async (url, request) => {
        requests.push(request.method);
        if (url === manifestUrl) return manifestResponse([entry]);
        return dataResponse(bytes, entry);
    };
    assert.deepEqual(await writeCloudBackupPreferences(key, entry.etag, { SecretGuard: { enabled: true } }, fetchImpl),
        { revision: entry.etag });
    assert.deepEqual(requests.splice(0), ["GET", "GET"]);
    await assert.rejects(writeCloudBackupPreferences(key, entry.etag, { SecretGuard: { enabled: false } }, async (url, request) => {
        const response = await fetchImpl(url, request);
        if (url === settingsUrl) controller.abort(new Error(key));
        return response;
    }, controller.signal), { message: "L’enregistrement Cloud a été annulé." });
    assert.deepEqual(requests.splice(0), ["GET", "GET"]);
    await assert.rejects(writeCloudBackupPreferences(key, entry.etag, {}, fetchImpl, controller.signal), /annulé/);
    await assert.rejects(writeCloudBackupPreferences(key, "*", {}, fetchImpl), /révision Cloud attendue est invalide/);
    assert.deepEqual(requests, []);

    const maxBytes = 2 * 1024 * 1024;
    const textLength = maxBytes - 29 - JSON.stringify({ plugins: {}, quickCss: "" }).length;
    const largest = await fixture({ plugins: {}, quickCss: "a".repeat(textLength) });
    assert.equal(largest.bytes.length, maxBytes);
    await assert.rejects(writeCloudBackupPreferences(largest.key, largest.entry.etag, { SecretGuard: { enabled: true } }, async (url, { method }) => {
        requests.push(method);
        return url === manifestUrl ? manifestResponse([largest.entry]) : dataResponse(largest.bytes, largest.entry);
    }), /dépasse la taille Cloud/);
    assert.deepEqual(requests, ["GET", "GET"]);
});

test("requires matching write metadata and redacts failed or interrupted write responses", async () => {
    const { key, bytes, entry } = await fixture({ plugins: {} });
    for (const fail of [
        async () => { throw new Error(key); },
        async () => Response.json({ etag: entry.etag }, { headers: { ETag: entry.etag } }),
        async request => {
            const checksum = request.headers["X-Midnightcord-Checksum"];
            const next = `"${entry.version + 1}-${checksum}"`;
            return Response.json({ ...entry, etag: next, fixture: key }, { headers: { ETag: next } });
        },
        async request => {
            const checksum = request.headers["X-Midnightcord-Checksum"];
            const next = `"${entry.version + 1}-${checksum}"`;
            return new Response(key.repeat(100), { headers: { ETag: next, "Content-Type": "application/json" } });
        }
    ]) {
        await assert.rejects(writeCloudBackupPreferences(key, entry.etag, { SecretGuard: { enabled: true } }, async (url, request) => {
            if (request.method === "PUT") return fail(request);
            return url === manifestUrl ? manifestResponse([entry]) : dataResponse(bytes, entry);
        }), { message: "Impossible de confirmer l’enregistrement Cloud." });
    }
});
