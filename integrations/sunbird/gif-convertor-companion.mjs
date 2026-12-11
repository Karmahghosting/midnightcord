/* SPDX-License-Identifier: GPL-3.0-or-later */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

import { launchOfflineMediaBrowser, saveMediaCopy, setupOfflineMediaPage } from "./offline-media.mjs";

import { gifConversionInput, gifConversionName, gifConversionPort, gifConversionRoute, inspectConvertedGif, maxGifConversionBytes } from "./gif-convertor-policy.mts";

const address = "127.0.0.1";
const jobPath = /^\/v1\/gif\/([a-f0-9]{32})(\/data)?$/;
const maxEncoded = Math.ceil(4 * maxGifConversionBytes / 3);
const maxBody = maxEncoded + 2048;
const conversionTimeout = 28_000;
export async function createGifConvertorRuntime(executablePath) {
    const { outputFiles } = await build({
        entryPoints: [fileURLToPath(new URL("./gif-convertor-engine.mjs", import.meta.url))], bundle: true,
        write: false, format: "iife", platform: "browser", target: "chrome120", globalName: "MidnightcordGifConvertor"
    });
    const browser = await launchOfflineMediaBrowser(executablePath);
    return {
        async convert(bytes, mime, signal) {
            signal.throwIfAborted();
            const page = await browser.newPage();
            const closePage = () => page.close().catch(() => { });
            signal.addEventListener("abort", closePage, { once: true });
            const timeout = setTimeout(closePage, conversionTimeout);
            try {
                signal.throwIfAborted();
                await setupOfflineMediaPage(page, outputFiles[0].text);
                const encoded = await page.evaluate(async (data, contentType, timeout, maxBytes) => {
                    const input = Uint8Array.from(atob(data), byte => byte.charCodeAt(0));
                    const gif = await globalThis.MidnightcordGifConvertor.convertGif(input, contentType, timeout);
                    if (gif.byteLength > maxBytes) return null;
                    return new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
                        reader.onerror = reject;
                        reader.readAsDataURL(new Blob([gif], { type: "image/gif" }));
                    });
                }, Buffer.from(bytes).toString("base64"), mime, conversionTimeout - 500, maxGifConversionBytes);
                return encoded ? Buffer.from(encoded, "base64") : undefined;
            } finally {
                clearTimeout(timeout);
                signal.removeEventListener("abort", closePage);
                await closePage();
            }
        },
        close: () => browser.close()
    };
}

function send(response, status, value) {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(status, {
        "Cache-Control": "no-store",
        "Connection": "close",
        ...(value !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {})
    });
    response.end(value === undefined ? undefined : JSON.stringify(value));
}

async function readInput(request) {
    if (request.headers["content-type"] !== "application/json") return { status: 415 };
    if (Number(request.headers["content-length"]) > maxBody) return { status: 413 };
    const chunks = [];
    let length = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        if ((length += chunk.length) > maxBody) return { status: 413 };
        chunks.push(chunk);
    }
    let input;
    try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return { status: 400 }; }
    const { data, filename } = input ?? {};
    if (typeof data !== "string" || !data.length || typeof filename !== "string" || !filename.length || filename.length > 255) return { status: 400 };
    if (data.length > maxEncoded) return { status: 413 };
    const bytes = Buffer.from(data, "base64url");
    if (bytes.toString("base64url") !== data) return { status: 422 };
    try { return { bytes, mime: gifConversionInput(bytes), name: gifConversionName(filename) }; }
    catch { return { status: 422 }; }
}

export async function startGifConvertorCompanion(runtime, folder, { port = gifConversionPort, lifetimeMs = 30 * 60_000 } = {}) {
    const directory = folder === undefined ? undefined : await realpath(folder);
    if (directory && !(await stat(directory)).isDirectory()) throw new TypeError("Choisis un dossier de destination.");
    const code = "mcg1." + randomBytes(32).toString("base64url");
    const authorization = Buffer.from("Bearer " + code);
    let active;
    let busy = false;
    let ending = false;
    let expiry;
    let lifetime;
    const { promise: closed, resolve: done } = Promise.withResolvers();

    function clearJob(job) {
        if (job !== active || !job) return;
        active = undefined;
        clearTimeout(expiry);
        job.abort.abort();
    }

    async function convert(job, input) {
        try {
            const output = await runtime.convert(input.bytes, input.mime, job.abort.signal);
            if (job !== active) return;
            if (!output || output.length > maxGifConversionBytes) { job.error = 413; return; }
            const gif = inspectConvertedGif(output);
            if (!gif) { job.error = 422; return; }
            job.copy = { bytes: output, receipt: { ...gif, id: job.id, size: output.length, canSave: Boolean(directory) } };
        } catch { job.error = 422; }
        finally { busy = false; }
    }

    async function handle(request, response) {
        if (ending || request.headers.host !== `${address}:${server.address().port}` || request.headers.origin !== undefined) return send(response, 403);
        const supplied = typeof request.headers.authorization === "string" ? Buffer.from(request.headers.authorization) : undefined;
        if (!supplied || supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) return send(response, 401);
        if (request.url === gifConversionRoute && request.method === "POST") {
            if (active || busy) return send(response, 409);
            busy = true;
            let started = false;
            try {
                const input = await readInput(request);
                if (input.status) return send(response, input.status);
                if (ending || response.destroyed) return;
                const job = active = { id: randomBytes(16).toString("hex"), name: input.name, abort: new AbortController() };
                expiry = setTimeout(() => clearJob(job), 90_000);
                expiry.unref();
                send(response, 202, { id: job.id });
                started = true;
                void convert(job, input);
            } finally { if (!started) busy = false; }
            return;
        }
        const path = jobPath.exec(request.url ?? "");
        if (!path) return send(response, 404);
        const [, id, data] = path;
        const job = active;
        if (!job || job.id !== id) return send(response, 410);
        if (!data && request.method === "DELETE") {
            clearJob(job);
            return send(response, 204);
        }
        if (job.error) return send(response, job.error);
        if (request.method === "GET") {
            if (!job.copy) return send(response, 202);
            return send(response, 200, data ? { data: Buffer.from(job.copy.bytes).toString("base64url") } : job.copy.receipt);
        }
        if (!directory || data || request.method !== "PUT" || Number(request.headers["content-length"] ?? 0)
            || request.headers["transfer-encoding"] !== undefined) return send(response, 405);
        if (!job.copy) return send(response, 425);
        try {
            job.saving ??= saveMediaCopy(directory, job.name, job.copy.bytes, () => !ending && active === job);
            const filename = await job.saving;
            return filename ? send(response, 200, { filename }) : send(response, 507);
        } catch { return send(response, 507); }
    }

    const server = createServer({ headersTimeout: 5_000, requestTimeout: 10_000 }, (request, response) => {
        void handle(request, response).catch(() => send(response, 500));
    });
    await new Promise((start, fail) => {
        server.once("error", fail);
        server.listen(port, address, () => { server.off("error", fail); start(); });
    });

    function close() {
        if (!ending) {
            ending = true;
            clearTimeout(lifetime);
            clearJob(active);
            server.close(done);
            server.closeAllConnections();
        }
        return closed;
    }
    lifetime = setTimeout(close, lifetimeMs);
    lifetime.unref();
    return { port: server.address().port, code, close, closed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    let runtime;
    try {
        runtime = await createGifConvertorRuntime();
        const companion = await startGifConvertorCompanion(runtime, process.argv[2]);
        const stop = () => { void companion.close(); };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        process.stdout.write(`Code de conversion GIF (30 minutes) : ${companion.code}\nUtilise /midnightcord-convertir-gif dans Sunbird.\n`);
        try { await companion.closed; }
        finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
    } catch { process.stderr.write("Impossible de démarrer le compagnon GIF local.\n"); process.exitCode = 1; }
    finally { await runtime?.close().catch(() => { }); }
}
