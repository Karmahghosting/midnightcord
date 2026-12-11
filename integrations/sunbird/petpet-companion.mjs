/* SPDX-License-Identifier: GPL-3.0-or-later */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

import { launchOfflineMediaBrowser, setupOfflineMediaPage } from "./offline-media.mjs";
import { inspectPetPetImage, isPetPetGif, petPetFrames, petPetInputBytes, petPetOptions, petPetOutputBytes, petPetPort, petPetRoute } from "./petpet-policy.mts";

const address = "127.0.0.1";
const timeout = 15_000;
const maxEncoded = Math.ceil(4 * petPetInputBytes / 3);
const maxBody = maxEncoded + 256;

export async function createPetPetRuntime(executablePath) {
    const { outputFiles } = await build({
        entryPoints: [fileURLToPath(new URL("./petpet-effect.mjs", import.meta.url))],
        bundle: true, write: false, format: "iife", platform: "browser", target: "chrome120", globalName: "MidnightcordPetPet"
    });
    const files = await Promise.all(Array.from({ length: petPetFrames }, (_, index) =>
        readFile(new URL("./petpet-frames/pet" + index + ".gif", import.meta.url), "base64")));
    const browser = await launchOfflineMediaBrowser(executablePath);

    return {
        async render(bytes, options, mime, signal) {
            signal.throwIfAborted();
            const page = await browser.newPage();
            const closePage = () => page.close().catch(() => { });
            signal.addEventListener("abort", closePage, { once: true });
            const timer = setTimeout(closePage, timeout);
            try {
                signal.throwIfAborted();
                await setupOfflineMediaPage(page, outputFiles[0].text);
                const result = await page.evaluate(async (data, frames, mime, options, timeout, maxOutput) => {
                    const blob = (encoded, type) => new Blob([Uint8Array.from(atob(encoded), byte => byte.charCodeAt(0))], { type });
                    const gif = await globalThis.MidnightcordPetPet.renderPetPet(
                        blob(data, mime), frames.map(frame => blob(frame, "image/gif")), options, timeout
                    );
                    return gif.byteLength <= maxOutput ? await new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
                        reader.onerror = reject;
                        reader.readAsDataURL(new Blob([gif], { type: "image/gif" }));
                    }) : null;
                }, Buffer.from(bytes).toString("base64"), files, mime, options, timeout - 1_000, petPetOutputBytes);
                return typeof result === "string" ? Buffer.from(result, "base64") : undefined;
            } finally {
                clearTimeout(timer);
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
        ...(value === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" })
    });
    response.end(value === undefined ? undefined : JSON.stringify(value));
}

async function parseInput(request) {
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
    if (!input || typeof input !== "object" || Object.keys(input).length !== 3
        || !["data", "resolution", "delayMs"].every(key => Object.hasOwn(input, key))) return { status: 400 };
    const { data, resolution, delayMs } = input;
    const options = petPetOptions(resolution, delayMs);
    if (!options || options.delayMs !== delayMs || typeof data !== "string" || !data.length) return { status: 400 };
    if (data.length > maxEncoded) return { status: 413 };
    const bytes = Buffer.from(data, "base64url");
    if (bytes.toString("base64url") !== data) return { status: 422 };
    try { return { bytes, options, mime: inspectPetPetImage(bytes).mime }; }
    catch (error) { return { status: error instanceof RangeError ? 413 : 422 }; }
}

export async function startPetPetCompanion(runtime, { port = petPetPort, lifetimeMs = 30 * 60_000 } = {}) {
    const code = "mcp1." + randomBytes(32).toString("base64url");
    const authorization = Buffer.from("Bearer " + code);
    let active;
    let ending = false;
    let lifetime;
    const { promise: closed, resolve: done } = Promise.withResolvers();

    async function handle(request, response) {
        if (ending || request.headers.host !== address + ":" + server.address().port || request.headers.origin !== undefined) {
            return send(response, 403);
        }
        const supplied = typeof request.headers.authorization === "string" ? Buffer.from(request.headers.authorization) : undefined;
        if (!supplied || supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) return send(response, 401);
        if (request.url !== petPetRoute) return send(response, 404);
        if (request.method !== "POST") return send(response, 405);
        if (active) return send(response, 409);

        const job = active = new AbortController();
        const abort = () => job.abort();
        response.once("close", abort);
        const deadline = setTimeout(abort, timeout);
        try {
            const input = await parseInput(request);
            if (input.status) return send(response, input.status);
            if (job.signal.aborted) return send(response, 504);
            const bytes = await runtime.render(input.bytes, input.options, input.mime, job.signal);
            if (job.signal.aborted) return send(response, 504);
            if (!bytes || bytes.length > petPetOutputBytes) return send(response, 413);
            if (!isPetPetGif(bytes, input.options)) return send(response, 422);
            send(response, 200, { data: Buffer.from(bytes).toString("base64url") });
        } catch { send(response, job.signal.aborted ? 504 : 422); }
        finally {
            clearTimeout(deadline);
            active = undefined;
            response.off("close", abort);
        }
    }

    const server = createServer({ headersTimeout: 5_000, requestTimeout: 10_000, connectionsCheckingInterval: 1000 }, (request, response) => {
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
            active?.abort();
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
        runtime = await createPetPetRuntime();
        const companion = await startPetPetCompanion(runtime);
        const stop = () => { void companion.close(); };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        process.stdout.write("Code PetPet (30 minutes) : " + companion.code + "\nUtilise /petpet dans Sunbird.\n");
        try { await companion.closed; }
        finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
    } catch { process.stderr.write("Impossible de démarrer le compagnon PetPet local.\n"); process.exitCode = 1; }
    finally { await runtime?.close().catch(() => { }); }
}
