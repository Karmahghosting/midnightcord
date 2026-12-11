/* SPDX-License-Identifier: GPL-3.0-or-later */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

import { launchOfflineMediaBrowser, setupOfflineMediaPage } from "./offline-media.mjs";
import { isQuoteFont, isQuotePng, isRenderedQuoteCard, maxQuoteAvatarBytes, maxQuoteCardBytes, quoteCardPort, quoteCardRoute } from "./quoter-policy.mts";
import { inspectSecretText } from "./secret-guard-detector.mts";

const address = "127.0.0.1";
const timeout = 15_000;
const maxEncoded = Math.ceil(4 * maxQuoteAvatarBytes / 3);
const maxBody = maxEncoded + 20_000;
const requiredFields = ["text", "displayName", "username", "quoteFont", "grayScale", "watermark", "format"];
const controls = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;
const pngBits = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]);
const pngRenderingChunks = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "sRGB", "cHRM", "gAMA"]);
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    return value;
});

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
    return (crc ^ 0xffffffff) >>> 0;
}

function readAvatar(encoded) {
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded || !isQuotePng(bytes, maxQuoteAvatarBytes)) return;
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    const colour = bytes[25];
    if (!width || width > 512 || !height || height > 512 || !pngBits.get(colour)?.includes(bytes[24])
        || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) return;

    const chunks = [bytes.subarray(0, 8)];
    const seen = new Set();
    let dataBytes = 0;
    let dataEnded = false;
    for (let offset = 8, count = 0; offset + 12 <= bytes.length && count < 2_048; count++) {
        const length = bytes.readUInt32BE(offset);
        const start = offset + 4;
        const end = start + 4 + length;
        if (end + 4 > bytes.length) return;
        const kind = bytes.toString("latin1", start, start + 4);
        if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(kind)
            || crc32(bytes.subarray(start, end)) !== bytes.readUInt32BE(end)) return;
        if (kind === "IDAT") {
            if (dataEnded || (colour === 3 && !seen.has("PLTE"))) return;
            dataBytes += length;
        } else if (dataBytes) dataEnded = true;

        // Only still images. Drop metadata and compressed ancillary chunks
        // before passing the bytes to the browser's image decoder.
        if (kind === "acTL" || kind === "fcTL" || kind === "fdAT") return;
        if (pngRenderingChunks.has(kind)) {
            if (seen.has(kind) && kind !== "IDAT") return;
            if (kind === "IHDR" && offset !== 8) return;
            if (kind === "PLTE" && (dataBytes || colour === 0 || colour === 4 || !length || length > 768 || length % 3)) return;
            if (kind === "tRNS" && (dataBytes || colour === 4 || colour === 6 || (colour === 3 && !seen.has("PLTE")))) return;
            seen.add(kind);
            chunks.push(bytes.subarray(offset, end + 4));
            if (kind === "IEND") {
                if (length || !dataBytes || end + 4 !== bytes.length) return;
                return Buffer.concat(chunks);
            }
        } else if (kind[0] === kind[0].toUpperCase()) return;
        offset = end + 4;
    }
}

function exactKeys(input) {
    return input && typeof input === "object" && !Array.isArray(input)
        && requiredFields.every(key => Object.hasOwn(input, key))
        && Object.keys(input).length === requiredFields.length + Number(Object.hasOwn(input, "avatar"));
}

function safeText(value, maxLength, { empty = false, lines = 1 } = {}) {
    return typeof value === "string" && value.length <= maxLength
        && (empty || value.length > 0) && value.trim() === value
        && !controls.test(value) && value.split("\n").length <= lines;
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
    try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { return { status: 400 }; }
    if (!exactKeys(input)) return { status: 400 };

    const { text, displayName, username, quoteFont, grayScale, watermark, format, avatar } = input;
    if (!safeText(text, 1_600, { lines: 24 }) || !safeText(displayName, 128)
        || !safeText(username, 80) || !isQuoteFont(quoteFont) || typeof grayScale !== "boolean"
        || !safeText(watermark, 32, { empty: true }) || (format !== "gif" && format !== "png")) return { status: 422 };
    const secrets = inspectSecretText(text);
    if (secrets === "tooLong" || secrets.length) return { status: 422 };

    const quote = { text, displayName, username, quoteFont, grayScale, watermark, format };
    if (Object.hasOwn(input, "avatar")) {
        if (typeof avatar !== "string" || !avatar.length) return { status: 422 };
        if (avatar.length > maxEncoded) return { status: 413 };
        const bytes = readAvatar(avatar);
        if (!bytes) return { status: 422 };
        quote.avatar = { bytes, type: "image/png" };
    }
    return { quote };
}

export async function createQuoterRuntime(executablePath) {
    const { outputFiles } = await build({
        entryPoints: [fileURLToPath(new URL("./quoter-renderer.mjs", import.meta.url))],
        bundle: true, write: false, format: "iife", platform: "browser", target: "chrome120", globalName: "MidnightcordQuoter"
    });
    const browser = await launchOfflineMediaBrowser(executablePath);

    return {
        async render(input, signal) {
            signal.throwIfAborted();
            const page = await browser.newPage();
            const closePage = () => page.close().catch(() => { });
            signal.addEventListener("abort", closePage, { once: true });
            try {
                signal.throwIfAborted();
                await setupOfflineMediaPage(page, outputFiles[0].text);
                const { avatar, ...settings } = input;
                const encoded = avatar ? Buffer.from(avatar.bytes).toString("base64") : undefined;
                const result = await page.evaluate(async (settings, data, maxBytes) => {
                    const avatar = data ? { bytes: Uint8Array.from(atob(data), byte => byte.charCodeAt(0)), type: "image/png" } : undefined;
                    const image = await globalThis.MidnightcordQuoter.renderQuoteCard({ ...settings, avatar });
                    if (image.size > maxBytes) return null;
                    return await new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
                        reader.onerror = reject;
                        reader.readAsDataURL(image);
                    });
                }, settings, encoded, maxQuoteCardBytes);
                return typeof result === "string" ? Buffer.from(result, "base64") : undefined;
            } finally {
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

export async function startQuoterCompanion(runtime, { port = quoteCardPort, lifetimeMs = 30 * 60_000 } = {}) {
    const code = "mcq1." + randomBytes(32).toString("base64url");
    const authorization = Buffer.from("Bearer " + code);
    let active;
    let ending = false;
    let lifetime;
    let done;
    const closed = new Promise(resolve => { done = resolve; });

    async function handle(request, response) {
        if (ending || request.headers.host !== address + ":" + server.address().port || request.headers.origin !== undefined) {
            return send(response, 403);
        }
        const supplied = typeof request.headers.authorization === "string" ? Buffer.from(request.headers.authorization) : undefined;
        if (!supplied || supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) return send(response, 401);
        if (request.url !== quoteCardRoute) return send(response, 404);
        if (request.method !== "POST") return send(response, 405);
        if (active) return send(response, 409);

        const job = active = new AbortController();
        const abort = () => job.abort();
        response.once("close", abort);
        const deadline = setTimeout(() => {
            abort();
            send(response, 504);
        }, timeout);

        try {
            const input = await parseInput(request);
            if (job.signal.aborted) return;
            if (input.status) return send(response, input.status);
            const bytes = await runtime.render(input.quote, job.signal);
            if (job.signal.aborted) return;
            if (!bytes || bytes.length > maxQuoteCardBytes) return send(response, 413);
            if (!isRenderedQuoteCard(bytes, input.quote.format)) return send(response, 422);
            send(response, 200, { data: Buffer.from(bytes).toString("base64url") });
        } catch { if (!job.signal.aborted) send(response, 422); }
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
        runtime = await createQuoterRuntime();
        const companion = await startQuoterCompanion(runtime);
        const stop = () => { void companion.close(); };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        process.stdout.write("Code Quoter (30 minutes) : " + companion.code + "\nDans Sunbird, ouvre le menu d’un message et choisis Créer une citation.\n");
        try { await companion.closed; }
        finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
    } catch { process.stderr.write("Impossible de démarrer le compagnon Quoter local.\n"); process.exitCode = 1; }
    finally { await runtime?.close().catch(() => { }); }
}
