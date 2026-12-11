/* SPDX-License-Identifier: GPL-3.0-or-later */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

import { isPortableSettingValue, maxPortableSettingsBytes, portableSettingFields } from "./portable-settings.mjs";

const loopback = "127.0.0.1";
const settingsPath = "/v1/settings";
const cachedForMs = 5_000;
const failureBackoffMs = 2_000;
const portableFieldsByPlugin = new Map();
for (const field of portableSettingFields) {
    if (!portableFieldsByPlugin.has(field.plugin)) portableFieldsByPlugin.set(field.plugin, new Map());
    const fields = portableFieldsByPlugin.get(field.plugin);
    if (field.group) {
        if (!fields.has(field.group)) fields.set(field.group, new Map());
        fields.get(field.group).set(field.option, field);
    } else {
        fields.set(field.option, field);
    }
}

const json = (status, data) => ({ status, body: JSON.stringify(data) });
const failure = (status, error) => json(status, { error });
const unavailable = failure(503, "cloud_unavailable");
const expired = failure(410, "session_closed");
const busy = failure(409, "write_in_progress");
const tooLarge = failure(413, "payload_too_large");
const invalidPatch = failure(400, "invalid_preferences");

function send(response, { status, body }, extraHeaders = {}) {
    if (response.writableEnded || response.destroyed) return;
    response.writeHead(status, {
        "Cache-Control": "no-store",
        Connection: "close",
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "X-Content-Type-Options": "nosniff",
        ...extraHeaders
    });
    response.end(body);
}

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRevision(value) {
    if (typeof value !== "string" || value.length > 62) return false;
    const match = /^"([1-9]\d*)-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]"$/.exec(value);
    return Boolean(match && match[0] === value && Number.isSafeInteger(Number(match[1])));
}

function isPortablePreferences(value, allowEmpty) {
    if (!isObject(value)) return false;
    const plugins = Object.entries(value);
    return (allowEmpty || plugins.length > 0) && plugins.every(([plugin, settings]) => {
        const allowed = portableFieldsByPlugin.get(plugin);
        return allowed && matchesSettings(allowed, settings);
    });
}

function matchesSettings(allowed, settings) {
    if (!isObject(settings)) return false;
    const fields = Object.entries(settings);
    return fields.length > 0 && fields.every(([key, setting]) => {
        const field = allowed.get(key);
        if (field instanceof Map) return matchesSettings(field, setting);
        return field !== undefined && isPortableSettingValue(field, setting);
    });
}

function encodePreferences(value, writable) {
    if (!isObject(value)) return unavailable;
    const { revision, plugins } = writable ? value : { plugins: value };
    if (writable && (!isRevision(revision) || !isPortablePreferences(plugins, true))) return unavailable;
    const result = json(200, writable ? { schema: 1, write: true, revision, plugins } : { schema: 1, plugins });
    return Buffer.byteLength(result.body) <= maxPortableSettingsBytes ? result : unavailable;
}

async function readPatch(request) {
    const chunks = [];
    let length = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > maxPortableSettingsBytes) return { error: tooLarge };
        chunks.push(chunk);
    }
    try {
        const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        if (isObject(value) && value.schema === 1 && Object.keys(value).length === 2
            && isPortablePreferences(value.plugins, false)) return { patch: value.plugins };
    } catch { }
    return { error: invalidPatch };
}

export async function startSunbirdCloudLoopback(loadPreferences, { port = 43919, lifetimeMs = 30 * 60_000, savePreferences } = {}) {
    if (typeof loadPreferences !== "function" || !Number.isInteger(port) || port < 0 || port > 65_535
        || !Number.isInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > 2_147_483_647
        || (savePreferences !== undefined && typeof savePreferences !== "function")) {
        throw new TypeError("Invalid Sunbird Cloud loopback options.");
    }

    const writable = Boolean(savePreferences);
    const code = `mcl${writable ? 2 : 1}.${randomBytes(32).toString("base64url")}`;
    const expectedAuthorization = Buffer.from(`Bearer ${code}`);
    const activeResponses = new Set();
    const sockets = new Set();
    let active = true;
    let actualPort;
    let expiresAt;
    let timer;
    let cached;
    let refresh;
    let readGeneration = 0;
    let currentWrite;
    let finish;
    const closed = new Promise(resolve => { finish = resolve; });

    function currentPreferences() {
        if (cached?.expiresAt > Date.now()) return cached.result;
        if (!refresh) {
            const generation = readGeneration;
            refresh = Promise.resolve().then(() => active ? loadPreferences() : null)
                .then(value => encodePreferences(value, writable))
                .catch(() => unavailable)
                .then(result => {
                    if (active && readGeneration === generation) {
                        cached = { result, expiresAt: Date.now() + (result.status === 200 ? cachedForMs : failureBackoffMs) };
                    }
                    return result;
                })
                .finally(() => { if (readGeneration === generation) refresh = undefined; });
        }
        return refresh;
    }

    const isActive = () => active && Date.now() < expiresAt;

    async function writePreferences(request, response) {
        const revision = request.headers["if-match"];
        if (revision === undefined) return failure(428, "precondition_required");
        if (!isRevision(revision)) return failure(400, "invalid_revision");
        if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
            return failure(415, "content_type_required");
        }
        if (Number(request.headers["content-length"]) > maxPortableSettingsBytes) return tooLarge;
        if (currentWrite) return busy;

        const write = new AbortController();
        currentWrite = write;
        response.once("close", () => { if (!response.writableFinished) write.abort(); });
        try {
            const { patch, error } = await readPatch(request);
            if (error) return error;
            if (!isActive() || write.signal.aborted) return expired;

            // A read already in flight must not replace the cache after this write starts.
            readGeneration++;
            refresh = undefined;
            cached = undefined;
            const result = await savePreferences(patch, revision, write.signal);
            if (!isActive() || write.signal.aborted) return expired;
            if (result?.conflict === true) return failure(412, "version_conflict");
            if (!isRevision(result?.revision)) return unavailable;
            return json(200, { schema: 1, revision: result.revision });
        } catch {
            return unavailable;
        } finally {
            currentWrite = undefined;
        }
    }

    const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, async (request, response) => {
        if (request.headers.host !== `${loopback}:${actualPort}` || request.headers.origin !== undefined) {
            return send(response, failure(403, "loopback_required"));
        }
        if (request.url !== settingsPath) return send(response, failure(404, "not_found"));
        const writing = writable && request.method === "PUT";
        if (request.method !== "GET" && !writing) {
            return send(response, failure(405, "method_not_allowed"), { Allow: writable ? "GET, PUT" : "GET" });
        }
        if (!isActive()) return send(response, expired);
        const authorization = request.headers.authorization;
        const bytes = typeof authorization === "string" && authorization.length === expectedAuthorization.length
            ? Buffer.from(authorization) : null;
        if (!bytes || bytes.length !== expectedAuthorization.length || !timingSafeEqual(bytes, expectedAuthorization)) {
            return send(response, failure(401, "unauthorized"), { "WWW-Authenticate": "Bearer" });
        }
        if (!writing && (request.headers["transfer-encoding"] !== undefined || Number(request.headers["content-length"] ?? 0) !== 0)) {
            return send(response, failure(400, "unexpected_body"));
        }

        activeResponses.add(response);
        response.once("close", () => { activeResponses.delete(response); });
        if (writing) {
            const result = await writePreferences(request, response);
            return send(response, isActive() ? result : expired);
        }
        if (currentWrite) return send(response, busy);
        const generation = readGeneration;
        const result = await currentPreferences();
        send(response, !isActive() ? expired : readGeneration === generation ? result : busy);
    });
    server.on("connection", socket => {
        sockets.add(socket);
        socket.once("close", () => { sockets.delete(socket); });
    });

    function close() {
        if (!active) return closed;
        active = false;
        clearTimeout(timer);
        expectedAuthorization.fill(0);
        cached = undefined;
        currentWrite?.abort();
        const respondingSockets = new Set([...activeResponses].map(response => response.socket));
        for (const response of activeResponses) send(response, expired);
        server.close(() => finish());
        for (const socket of sockets) {
            if (!respondingSockets.has(socket)) socket.destroy();
        }
        return closed;
    }

    const listening = once(server, "listening");
    server.listen(port, loopback);
    await listening;
    server.on("error", close);
    actualPort = server.address().port;
    expiresAt = Date.now() + lifetimeMs;
    timer = setTimeout(close, lifetimeMs);
    timer.unref();
    return { code, port: actualPort, close, closed };
}
