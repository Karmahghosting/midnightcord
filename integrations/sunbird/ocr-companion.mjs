/*
 * LocalOCR companion for Midnightcord on Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const loopback = "127.0.0.1";
const owner = 1;
const imageLimit = 4 * 1024 * 1024;
const bodyLimit = Math.ceil(4 * imageLimit / 3) + 128;
const pixelLimit = 12_000_000;
const textLimit = 32_000;
const resultLifetime = 2 * 60_000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pngHeader = Buffer.from("IHDR");
const languages = new Set(["eng", "fra", "fra+eng"]);
const jobRoute = /^\/v1\/ocr\/([a-f0-9]{32})$/;
const errors = new Map([
    ["invalid-image", 422], ["invalid-request", 400], ["busy", 409],
    ["cancelled", 410], ["timeout", 504], ["engine-failed", 500]
]);

function send(response, status, data) {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(status, {
        "Cache-Control": "no-store",
        "Connection": "close",
        ...(data !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {})
    });
    response.end(data === undefined ? undefined : JSON.stringify(data));
}

async function readJson(request) {
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) {
        return { status: 415, error: "invalid-content-type" };
    }
    if (Number(request.headers["content-length"]) > bodyLimit) return { status: 413, error: "image-too-large" };
    const chunks = [];
    let length = 0;
    try {
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
            length += chunk.length;
            if (length > bodyLimit) return { status: 413, error: "image-too-large" };
            chunks.push(chunk);
        }
        return { value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
    } catch { return { status: 400, error: "invalid-request" }; }
}

function parseImage(input) {
    if (!input || typeof input !== "object" || Object.keys(input).length !== 2
        || !languages.has(input.language) || typeof input.data !== "string") return { status: 400, error: "invalid-request" };
    if (input.data.length > Math.ceil(4 * imageLimit / 3)) return { status: 413, error: "image-too-large" };
    if (!input.data || /[^A-Za-z0-9_-]/.test(input.data)) return { status: 422, error: "invalid-image" };
    const image = Buffer.from(input.data, "base64url");
    if (image.length > imageLimit) return { status: 413, error: "image-too-large" };
    if (image.toString("base64url") !== input.data || image.length < 33 || !image.subarray(0, 8).equals(pngSignature)
        || image.readUInt32BE(8) !== 13 || !image.subarray(12, 16).equals(pngHeader)) return { status: 422, error: "invalid-image" };
    const width = image.readUInt32BE(16);
    const height = image.readUInt32BE(20);
    if (!width || !height || width * height > pixelLimit) return { status: 422, error: "invalid-image" };
    return { image, language: input.language };
}

function formatResult(result) {
    if (result?.ok === true && typeof result.text === "string") {
        return { status: 200, body: { text: result.text.slice(0, textLimit), truncated: result.truncated === true || result.text.length > textLimit } };
    }
    const error = errors.has(result?.error) ? result.error : "engine-failed";
    return { status: errors.get(error), body: { error } };
}

export async function startSunbirdOcrLoopback(runtime, { port = 43920, lifetimeMs = 30 * 60_000 } = {}) {
    if (typeof runtime?.recognize !== "function" || typeof runtime.cancel !== "function") throw new TypeError("Moteur OCR indisponible.");
    if (!Number.isInteger(port) || port < 0 || port > 65_535 || !Number.isInteger(lifetimeMs)
        || lifetimeMs < 1 || lifetimeMs > 2_147_483_647) throw new RangeError("Options OCR locales invalides.");
    const code = `mco1.${randomBytes(32).toString("base64url")}`;
    const expectedAuthorization = Buffer.from(`Bearer ${code}`);
    let closing = false;
    let reading = false;
    let running;
    let latest;
    let timer;
    let resultTimer;

    function cancel(id) {
        try { runtime.cancel(owner, id); } catch { }
    }

    async function recognize(job, image, language) {
        try {
            const result = await runtime.recognize(owner, job.id, image, language);
            if (latest === job) job.result = formatResult(result);
        } catch {
            if (latest === job) job.result = formatResult();
        } finally {
            if (latest === job) {
                resultTimer = setTimeout(() => { if (latest === job) latest = undefined; }, resultLifetime);
                resultTimer.unref();
            }
            if (running === job) running = undefined;
        }
    }

    async function handle(request, response) {
        if (closing) return send(response, 410, { error: "closed" });
        if (request.headers.host !== `${loopback}:${server.address().port}` || request.headers.origin !== undefined) {
            return send(response, 403, { error: "local-only" });
        }
        const value = request.headers.authorization;
        const auth = typeof value === "string" && value.length === expectedAuthorization.length ? Buffer.from(value) : undefined;
        if (!auth || auth.length !== expectedAuthorization.length || !timingSafeEqual(auth, expectedAuthorization)) {
            return send(response, 401, { error: "unauthorized" });
        }

        if (request.method === "POST" && request.url === "/v1/ocr") {
            if (reading || running) return send(response, 409, { error: "busy" });
            reading = true;
            try {
                const body = await readJson(request);
                if (closing || response.destroyed) return;
                if (body.error) return send(response, body.status, { error: body.error });
                const parsed = parseImage(body.value);
                if (parsed.error) return send(response, parsed.status, { error: parsed.error });
                const job = { id: randomBytes(16).toString("hex") };
                clearTimeout(resultTimer);
                latest = running = job;
                send(response, 202, { id: job.id });
                void recognize(job, parsed.image, parsed.language);
            } finally { reading = false; }
            return;
        }

        const id = jobRoute.exec(request.url ?? "")?.[1];
        if (!id || latest?.id !== id) return send(response, 404, { error: "unknown-job" });
        if (request.method === "GET") {
            return latest.result ? send(response, latest.result.status, latest.result.body) : send(response, 202, { id });
        }
        if (request.method === "DELETE") {
            const job = latest;
            clearTimeout(resultTimer);
            latest = undefined;
            if (running === job) cancel(id);
            return send(response, 204);
        }
        return send(response, 405, { error: "invalid-method" });
    }

    const server = createServer({ headersTimeout: 5_000, requestTimeout: 15_000, maxHeaderSize: 4096 }, (request, response) => {
        void handle(request, response).catch(() => send(response, 500, { error: "engine-failed" })).finally(() => request.resume());
    });
    const closed = new Promise(resolveClosed => { server.once("close", resolveClosed); });
    await new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, loopback, () => {
            server.off("error", rejectListen);
            resolveListen();
        });
    });

    function close() {
        if (!closing) {
            closing = true;
            clearTimeout(timer);
            clearTimeout(resultTimer);
            latest = undefined;
            expectedAuthorization.fill(0);
            cancel();
            server.close();
            server.closeAllConnections();
        }
        return closed;
    }

    timer = setTimeout(close, lifetimeMs);
    timer.unref();
    return { code, port: server.address().port, close, closed };
}

const allowedAsset = /^(?:worker\.cjs|models\/(?:eng|fra)\.traineddata\.gz|licenses\/(?:tesseract\.js-LICENSE\.md|model-(?:eng|fra)-(?:package\.json|README\.md))|node_modules\/tesseract\.js-core\/(?:index\.js|package\.json|LICENSE|tesseract-core(?:-[a-z]+)*\.(?:js|wasm)))$/;
const requiredAssets = ["worker.cjs", "models/eng.traineddata.gz", "models/fra.traineddata.gz", "node_modules/tesseract.js-core/package.json"];

async function verifyAssets(directory) {
    if (await realpath(directory) !== directory) throw new Error("invalid-assets");
    const manifestPath = join(directory, "manifest.json");
    if (await realpath(manifestPath) !== manifestPath || (await stat(manifestPath)).size > 64 * 1024) throw new Error("invalid-assets");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (!Array.isArray(manifest?.files) || manifest.files.length > 100
        || createHash("sha256").update(JSON.stringify(manifest.files)).digest("hex") !== manifest.version) throw new Error("invalid-assets");
    const seen = new Set();
    for (const entry of manifest.files) {
        if (typeof entry?.path !== "string" || !allowedAsset.test(entry.path) || seen.has(entry.path)
            || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error("invalid-assets");
        const path = await realpath(join(directory, entry.path));
        if (relative(directory, path).split(sep).join("/") !== entry.path) throw new Error("invalid-assets");
        const details = await stat(path);
        if (!details.isFile() || !details.size || details.size > 64 * 1024 * 1024) throw new Error("invalid-assets");
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(path)) hash.update(chunk);
        if (hash.digest("hex") !== entry.sha256) throw new Error("invalid-assets");
        seen.add(entry.path);
    }
    if (!requiredAssets.every(path => seen.has(path)) || ![...seen].some(path => path.endsWith(".wasm"))) throw new Error("invalid-assets");
    return directory;
}

async function runStandalone() {
    const root = await realpath(fileURLToPath(new URL("../../", import.meta.url)));
    let assets;
    for (const variant of ["desktop", "midnightcord"]) {
        assets = await verifyAssets(join(root, "dist", variant, "ocr")).catch(() => undefined);
        if (assets) break;
    }
    if (!assets) {
        console.error("Ressources OCR locales manquantes ou invalides. Lance corepack pnpm build dans le dépôt Midnightcord pour préparer le moteur et ses modèles hors ligne.");
        process.exitCode = 1;
        return;
    }
    const require = createRequire(import.meta.url);
    const { OcrRuntime } = require("tsx/cjs/api").require("../../src/midnightcordplugins/localOCR/runtime.ts", import.meta.url);
    const bridge = await startSunbirdOcrLoopback(new OcrRuntime(async () => assets));
    const stop = () => { void bridge.close(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
        console.log("LocalOCR hors ligne · Port " + bridge.port + " · Code " + bridge.code);
        console.log("Liaison locale valable 30 minutes. Ctrl+C la ferme.");
        await bridge.closed;
    } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        await bridge.close();
    }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    await runStandalone().catch(() => {
        console.error("Impossible de démarrer LocalOCR. Vérifie que le port local 43920 est libre et lance le compagnon avec node --import tsx.");
        process.exitCode = 1;
    });
}
