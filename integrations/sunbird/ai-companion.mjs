/* SPDX-License-Identifier: GPL-3.0-or-later */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { aiCompanionPort, aiMaxAnswer, aiMaxRequest, aiModel, aiPayload, aiProvider, aiProviders, aiRecord, aiRoute, aiText } from "./ai-policy.mts";

const address = "127.0.0.1";
const expiry = 30 * 60_000;
const providerTimeout = 45_000;
const providerResponseLimit = 256 * 1024;
const freshness = 90_000;
const route = /^\/v1\/ai\/chat\/([a-f0-9]{32})(\/cancel)?(?![\s\S])/;
const decoder = new TextDecoder("utf-8", { fatal: true });
const fallbackInstruction = "Tu es Midnightcord AI. Réponds uniquement en texte à la demande en tenant compte du fil de discussion.";

function customEndpoint(baseUrl) {
    if (typeof baseUrl !== "string" || baseUrl.length > 270) return;
    let url;
    try { url = new URL(baseUrl); } catch { return; }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash
        || !/^https:\/\/[a-z0-9][a-z0-9.-]{1,253}(?::[1-9]\d{0,4})?(?![\s\S])/i.test(url.origin)
        || !/^\/(?:[a-z0-9_.-]+\/?)*(?![\s\S])/i.test(url.pathname)) return;
    return url.origin + url.pathname.replace(/\/+$/u, "") + "/chat/completions";
}

async function parseResponse(response) {
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > providerResponseLimit) {
        await response.body?.cancel().catch(() => {});
        throw new Error("provider");
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > providerResponseLimit) throw new Error("provider");
            chunks.push(value);
        }
        return JSON.parse(decoder.decode(Buffer.concat(chunks, size)));
    } finally { await reader.cancel().catch(() => {}); }
}

export function createAiProvider({ provider, model, baseUrl, apiKey, request = fetch }) {
    if (!aiProvider(provider) || !aiModel(model)) throw new Error("Configuration invalide.");
    const endpoint = provider === "custom" ? customEndpoint(baseUrl) : aiProviders[provider].url;
    if (!endpoint || (provider !== "ollama" && (typeof apiKey !== "string" || !/^[\x21-\x7E]{1,4096}(?![\s\S])/.test(apiKey)))) {
        throw new Error("Adresse ou clé du fournisseur invalide.");
    }
    const origin = new URL(endpoint).origin;

    async function complete(input, signal) {
        const messages = [{ role: "system", content: input.system ?? fallbackInstruction }, ...input.turns];
        if (provider !== "ollama" && messages.some(message => message.content.includes(apiKey))) throw new Error("provider");
        const body = provider === "ollama"
            ? { model, messages, stream: false, options: { temperature: input.temperature, num_predict: 1000 } }
            : { model, messages, stream: false, temperature: input.temperature,
                ...(provider === "openai" || provider === "groq" ? { max_completion_tokens: 1000 } : { max_tokens: 1000 }) };
        const headers = { "Content-Type": "application/json", "Accept": "application/json" };
        if (provider !== "ollama") headers.Authorization = "Bearer " + apiKey;
        const response = await request(endpoint, { method: "POST", redirect: "error", signal, headers, body: JSON.stringify(body) });
        const parsed = await parseResponse(response);
        const message = provider === "ollama" ? aiRecord(parsed)?.message : aiRecord(parsed)?.choices?.[0]?.message;
        const content = aiText(aiRecord(message)?.content, aiMaxAnswer);
        if (!content || (provider !== "ollama" && content.includes(apiKey))) throw new Error("provider");
        return content;
    }

    return { descriptor: Object.freeze({ provider, model, origin }), complete };
}

function send(response, status, value) {
    if (response.destroyed || response.writableEnded) return;
    const body = value === undefined ? "" : JSON.stringify(value);
    response.writeHead(status, {
        "Cache-Control": "no-store",
        "Connection": "close",
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body)
    });
    response.end(body);
}

async function parseRequest(request) {
    if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) return { status: 415 };
    if (Number(request.headers["content-length"]) > aiMaxRequest) return { status: 413 };
    let length = 0;
    const buffers = [];
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        if ((length += chunk.length) > aiMaxRequest) return { status: 413 };
        buffers.push(chunk);
    }
    try {
        const input = aiPayload(JSON.parse(decoder.decode(Buffer.concat(buffers, length))));
        return input ? { input } : { status: 422 };
    } catch { return { status: 400 }; }
}

export async function startAiCompanion(runtime, { port = aiCompanionPort, lifetimeMs = expiry, timeoutMs = providerTimeout } = {}) {
    const code = "mca1." + randomBytes(32).toString("base64url");
    const authorization = Buffer.from("Bearer " + code);
    let active;
    let reading = false;
    let ending = false;
    let lifetime;
    let done;
    const closed = new Promise(resolveClosed => { done = resolveClosed; });

    function stopJob(job, status) {
        if (active !== job || job.status !== "pending") return;
        clearTimeout(job.deadline);
        job.status = status;
        job.updated = Date.now();
        job.controller.abort();
    }

    function start(input) {
        const job = active = { id: randomBytes(16).toString("hex"), status: "pending", controller: new AbortController(), updated: Date.now() };
        job.deadline = setTimeout(() => stopJob(job, "timeout"), timeoutMs);
        job.deadline.unref();
        void Promise.resolve().then(() => runtime.complete(input, job.controller.signal)).then(
            value => {
                if (active !== job || job.status !== "pending") return;
                const text = aiText(value, aiMaxAnswer);
                job.status = text ? "done" : "failed";
                job.text = text;
            },
            () => { if (active === job && job.status === "pending") job.status = "failed"; }
        ).finally(() => {
            clearTimeout(job.deadline);
            job.updated = Date.now();
        });
        return job.id;
    }

    async function handle(request, response) {
        if (ending || request.headers.host !== address + ":" + server.address().port || request.headers.origin !== undefined) return send(response, 403);
        if (request.headers.authorization === undefined) return send(response, 401);
        const supplied = Buffer.from(request.headers.authorization);
        if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) return send(response, 401);

        if (request.url === aiRoute) {
            return request.method === "GET" ? send(response, 200, runtime.descriptor) : send(response, 405);
        }
        if (request.url === aiRoute + "/chat") {
            if (request.method !== "POST") return send(response, 405);
            if (reading || active?.status === "pending") return send(response, 409);
            reading = true;
            try {
                const { input, status } = await parseRequest(request);
                if (ending || response.destroyed) return;
                return input ? send(response, 202, { id: start(input) }) : send(response, status);
            } finally { reading = false; }
        }
        const match = route.exec(request.url ?? "");
        if (!match) return send(response, 404);
        if (!active || active.id !== match[1] || Date.now() - active.updated > freshness) return send(response, 404);
        if (match[2]) {
            if (request.method !== "POST") return send(response, 405);
            stopJob(active, "cancelled");
            return send(response, 200, { status: active.status });
        }
        if (request.method !== "GET") return send(response, 405);
        if (active.status === "done") return send(response, 200, { status: active.status, text: active.text });
        return send(response, active.status === "pending" ? 202 : 200, { status: active.status });
    }

    const server = createServer({ headersTimeout: 4_000, requestTimeout: 8_000, connectionsCheckingInterval: 1000, maxHeaderSize: 4096 }, (req, res) => {
        void handle(req, res).catch(() => send(res, 500));
    });
    await new Promise((startServer, fail) => {
        server.once("error", fail);
        server.listen(port, address, () => { server.off("error", fail); startServer(); });
    });

    function close() {
        if (!ending) {
            ending = true;
            clearTimeout(lifetime);
            if (active) stopJob(active, "cancelled");
            active = undefined;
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
    try {
        const { values } = parseArgs({ options: {
            provider: { type: "string", default: "ollama" },
            model: { type: "string" },
            "base-url": { type: "string" }
        } });
        const runtime = createAiProvider({ provider: values.provider, model: values.model, baseUrl: values["base-url"], apiKey: process.env.MIDNIGHTCORD_AI_API_KEY });
        const companion = await startAiCompanion(runtime);
        const stop = () => { void companion.close(); };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        process.stdout.write("Code Midnightcord AI (30 minutes) : " + companion.code + "\nDans Sunbird, utilise /midnightcord-ai connecter.\n");
        try { await companion.closed; }
        finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
    } catch {
        process.stderr.write("Compagnon Midnightcord AI indisponible. Vérifie le fournisseur, le modèle, la clé locale et le port 43925.\n");
        process.exitCode = 1;
    }
}
