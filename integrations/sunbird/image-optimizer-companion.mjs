/*
 * Offline image processing for Midnightcord's Sunbird integration.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdtemp, realpath, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";
import puppeteer from "puppeteer-core";

import imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";

const { inspectBytes, MAX_INPUT_BYTES, MAX_OUTPUT_EDGE, outputName } = imagePolicy;
const loopback = "127.0.0.1";
const route = "/v1/image";
const jobRoute = /^\/v1\/image\/([a-f0-9]{32})(\/data)?$/;
const maxBody = Math.ceil(4 * MAX_INPUT_BYTES / 3) + 2_048;
const jobLifetime = 90_000;
const maxNativeSaveBytes = 8 * 1024 * 1024;
const formats = new Set(["image/webp", "image/jpeg", "image/png"]);
const defaultExecutables = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"
];

export async function createImageOptimizerRuntime(executablePath = [process.env.CHROME_PATH, ...defaultExecutables].find(path => path && existsSync(path))) {
    if (!executablePath) throw new Error("Chrome, Edge ou Chromium est requis. Renseigne CHROME_PATH si nécessaire.");
    const engine = fileURLToPath(new URL("../../src/midnightcordplugins/imageOptimizer/engine.ts", import.meta.url));
    const { outputFiles } = await build({
        entryPoints: [engine], bundle: true, write: false, format: "iife",
        platform: "browser", target: "chrome120", globalName: "MidnightcordImage"
    });
    const browser = await puppeteer.launch({
        executablePath,
        headless: true,
        pipe: true,
        args: [
            "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-sync",
            "--no-first-run", "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server"
        ]
    });
    try {
        const page = await browser.newPage();
        await page.setOfflineMode(true);
        await page.setContent("<!doctype html><meta charset=utf-8>");
        await page.addScriptTag({ content: outputFiles[0].text });
        return {
            async resize(image, options) {
                const result = await page.evaluate(async (data, options, timeout) => {
                    const { blob, ...details } = await globalThis.MidnightcordImage.optimizeImage(
                        new Blob([Uint8Array.from(atob(data), byte => byte.charCodeAt(0))]), options, AbortSignal.timeout(timeout)
                    );
                    if (blob.size > 20 * 1024 * 1024) return { tooLarge: true };
                    const encoded = await new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
                        reader.onerror = reject;
                        reader.readAsDataURL(blob);
                    });
                    return { ...details, encoded };
                }, image.toString("base64"), options, 20_000);
                if (result.tooLarge) return result;
                const { encoded, ...details } = result;
                return { ...details, image: Buffer.from(encoded, "base64") };
            },
            close: () => browser.close()
        };
    } catch (error) {
        await browser.close().catch(() => { });
        throw error;
    }
}

function send(response, status, body) {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(status, {
        "Cache-Control": "no-store",
        "Connection": "close",
        ...(body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {})
    });
    response.end(body === undefined ? undefined : JSON.stringify(body));
}

async function parseRequest(request) {
    if ((request.headers["content-type"] ?? "") !== "application/json") return { status: 415 };
    if (Number(request.headers["content-length"]) > maxBody) return { status: 413 };
    const chunks = [];
    let length = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > maxBody) return { status: 413 };
        chunks.push(chunk);
    }

    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { return { status: 400 }; }
    if (!data || typeof data !== "object" || Array.isArray(data)) return { status: 400 };
    const { data: encoded, filename, maximum, format, quality, background } = data;
    if (typeof encoded !== "string" || encoded.length > Math.ceil(4 * MAX_INPUT_BYTES / 3)) return { status: 413 };
    if (typeof filename !== "string" || !filename || filename.length > 255 || !Number.isInteger(maximum)
        || maximum < 64 || maximum > MAX_OUTPUT_EDGE || !formats.has(format) || !Number.isFinite(quality)
        || quality < 0.1 || quality > 1 || (background !== "#ffffff" && background !== "#000000")) return { status: 400 };
    const image = Buffer.from(encoded, "base64url");
    if (image.length > MAX_INPUT_BYTES) return { status: 413 };
    if (image.toString("base64url") !== encoded) return { status: 422 };
    try { inspectBytes(image); } catch { return { status: 422 }; }
    return { image, filename, options: { maximum, format, quality, background } };
}

async function saveCopy(directory, suggestedName, image, isCurrent) {
    const staging = await mkdtemp(join(directory, ".midnightcord-image-"));
    const staged = join(staging, "copy");
    try {
        await writeFile(staged, image, { flag: "wx", mode: 0o600 });
        const dot = suggestedName.lastIndexOf(".");
        for (let attempt = 0; attempt < 100; attempt++) {
            if (!isCurrent()) return;
            const filename = attempt === 0 ? suggestedName
                : suggestedName.slice(0, dot) + "-" + (attempt + 1) + suggestedName.slice(dot);
            try {
                await link(staged, join(directory, filename));
                return filename;
            } catch (error) {
                if (error?.code !== "EEXIST") throw error;
            }
        }
        throw new Error("Nom de copie indisponible.");
    } finally {
        await unlink(staged).catch(() => { });
        await rmdir(staging).catch(() => { });
    }
}

export async function startImageOptimizerCompanion(runtime, folder, { port = 43921, lifetimeMs = 30 * 60_000 } = {}) {
    const directory = await realpath(folder);
    if (!(await stat(directory)).isDirectory()) throw new TypeError("Choisis un dossier de destination.");
    const code = "mci1." + randomBytes(32).toString("base64url");
    const authorization = Buffer.from("Bearer " + code);
    let active;
    let processing = false;
    let closing = false;
    let expiry;
    let expirySession;
    let closed;
    const finished = new Promise(settle => { closed = settle; });

    function expire(job) {
        if (active !== job) return;
        clearTimeout(expiry);
        active = undefined;
    }

    async function resize(job, input) {
        try {
            const result = await runtime.resize(input.image, input.options);
            if (closing || active !== job) return;
            if (result.tooLarge || result.image.length > MAX_INPUT_BYTES) {
                job.error = 413;
                return;
            }
            const { width, height, originalWidth, originalHeight, mime, image } = result;
            const output = inspectBytes(image);
            if (output.width !== width || output.height !== height || output.mime !== mime) {
                job.error = 422;
                return;
            }
            job.copy = { filename: outputName(input.filename, mime), image };
            job.receipt = { id: job.id, width, height, originalWidth, originalHeight, mime, bytes: image.length };
        } catch { job.error = 422; }
        finally { processing = false; }
    }

    async function prepare(request, response) {
        if (processing || active) return send(response, 409);
        processing = true;
        let handedOff = false;
        try {
            const input = await parseRequest(request);
            if (input.status) return send(response, input.status);
            if (closing || response.destroyed) return;
            const job = { id: randomBytes(16).toString("hex") };
            active = job;
            expiry = setTimeout(() => expire(job), jobLifetime);
            expiry.unref();
            send(response, 202, { id: job.id });
            handedOff = true;
            void resize(job, input);
        } finally {
            if (!handedOff) processing = false;
        }
    }

    async function handle(request, response) {
        if (closing) return send(response, 410);
        if (request.headers.host !== loopback + ":" + server.address().port || request.headers.origin !== undefined) {
            return send(response, 403);
        }
        const value = request.headers.authorization;
        const supplied = typeof value === "string" && value.length === authorization.length ? Buffer.from(value) : undefined;
        if (!supplied || supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) return send(response, 401);
        if (request.method === "POST" && request.url === route) return prepare(request, response);
        const match = jobRoute.exec(request.url);
        if (!match) return send(response, 404);
        const [, id, data] = match;
        const job = active;
        if (id !== job?.id) return send(response, 410);
        if (data) {
            if (request.method !== "GET") return send(response, 405);
            if (job.error) return send(response, job.error);
            if (!job.copy) return send(response, 425);
            if (job.copy.image.length > maxNativeSaveBytes) return send(response, 413);
            return send(response, 200, { data: job.copy.image.toString("base64url") });
        }
        if (request.method === "DELETE") {
            expire(job);
            return send(response, 204);
        }
        if (job.error) return send(response, job.error);
        if (request.method === "GET") return job.receipt ? send(response, 200, job.receipt) : send(response, 202);
        if (request.method !== "PUT" || Number(request.headers["content-length"] ?? 0) > 0
            || request.headers["transfer-encoding"] !== undefined) return send(response, 405);
        if (!job.copy) return send(response, 425);
        job.saving ??= saveCopy(directory, job.copy.filename, job.copy.image, () => !closing && active === job);
        try {
            const filename = await job.saving;
            if (!filename) return send(response, 410);
            send(response, 200, { filename });
        } catch { send(response, 507); }
    }

    const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, (request, response) => {
        void handle(request, response).catch(() => send(response, 500));
    });
    server.maxConnections = 8;
    async function close() {
        if (closing) return finished;
        closing = true;
        expire(active);
        clearTimeout(expirySession);
        const stopped = new Promise(settle => server.close(settle));
        server.closeAllConnections();
        await stopped;
        authorization.fill(0);
        closed();
    }
    await new Promise((settle, reject) => {
        server.once("error", reject);
        server.listen(port, loopback, () => { server.off("error", reject); settle(); });
    });
    expirySession = setTimeout(() => { void close(); }, lifetimeMs);
    expirySession.unref();
    return { code, port: server.address().port, finished, close };
}

async function main() {
    const folder = process.argv[2];
    if (!folder || process.argv.length !== 3) {
        throw new Error("Utilisation : node --import tsx integrations/sunbird/image-optimizer-companion.mjs <dossier-de-sortie>");
    }
    const destination = await realpath(resolve(folder));
    if (!(await stat(destination)).isDirectory()) throw new Error("Choisis un dossier de sortie existant.");
    const runtime = await createImageOptimizerRuntime();
    try {
        const companion = await startImageOptimizerCompanion(runtime, destination);
        const stop = () => void companion.close();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        try {
            console.log("ImageOptimizer local · Code " + companion.code);
            console.log("Copies : " + destination);
            console.log("Dans Sunbird, utilise /midnightcord-optimiser-image. La session expire après 30 minutes.");
            await companion.finished;
        } finally {
            process.off("SIGINT", stop);
            process.off("SIGTERM", stop);
        }
    } finally {
        await runtime.close();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch(error => {
        console.error(error instanceof Error ? error.message : "Impossible de démarrer ImageOptimizer.");
        process.exitCode = 1;
    });
}
