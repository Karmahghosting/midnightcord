/*
 * LocalOCR companion for Midnightcord on Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test } from "node:test";

import { startSunbirdOcrLoopback } from "../ocr-companion.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=", "base64");
const image = png.toString("base64url");

function deferred() {
    let resolve;
    const result = new Promise(settle => { resolve = settle; });
    return { result, resolve };
}

function fixture() {
    const calls = [];
    const cancellations = [];
    const runtime = {
        recognize(owner, id, bytes, language) {
            const job = deferred();
            calls.push({ owner, id, bytes, language, ...job });
            return job.result;
        },
        cancel(owner, id) { cancellations.push({ owner, id }); }
    };
    return { calls, cancellations, runtime };
}

function call(bridge, pathname, { method = "GET", headers, body } = {}) {
    return new Promise((resolve, reject) => {
        const request = httpRequest({ hostname: "127.0.0.1", port: bridge.port, path: pathname, method, headers: {
            Authorization: `Bearer ${bridge.code}`, ...headers
        } }, response => {
            const chunks = [];
            response.on("data", chunk => chunks.push(chunk));
            response.once("error", reject);
            response.once("end", () => {
                try {
                    const text = Buffer.concat(chunks).toString();
                    resolve({ status: response.statusCode, headers: response.headers, body: text ? JSON.parse(text) : undefined });
                } catch (error) { reject(error); }
            });
        });
        request.setTimeout(5000, () => request.destroy(new Error("local test request timed out")));
        request.once("error", reject);
        request.end(body);
    });
}

const submit = (bridge, data = { data: image, language: "fra+eng" }) => call(bridge, "/v1/ocr", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
});

test("accepts one job without waiting for OCR and serves its bounded result", async t => {
    const { runtime, calls, cancellations } = fixture();
    const bridge = await startSunbirdOcrLoopback(runtime, { port: 0 });
    t.after(() => bridge.close());
    assert.match(bridge.code, /^mco1\.[A-Za-z0-9_-]{43}$/);
    const accepted = await submit(bridge);
    assert.equal(accepted.status, 202);
    const { id } = accepted.body;
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].bytes, png);
    assert.equal(calls[0].language, "fra+eng");
    assert.equal(calls[0].id, id);
    assert.equal((await submit(bridge)).status, 409);
    assert.deepEqual((await call(bridge, `/v1/ocr/${id}`)).body, { id });
    calls[0].resolve({ ok: true, text: "A".repeat(32_010), truncated: false });
    const result = await call(bridge, `/v1/ocr/${id}`);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { text: "A".repeat(32_000), truncated: true });
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal((await call(bridge, `/v1/ocr/${id}`, { method: "DELETE" })).status, 204);
    assert.equal((await call(bridge, `/v1/ocr/${id}`)).status, 404);
    assert.deepEqual(cancellations, []);
});

test("requires a capability and rejects browser origins, alternate hosts and unknown routes", async t => {
    const { runtime, calls } = fixture();
    const bridge = await startSunbirdOcrLoopback(runtime, { port: 0 });
    t.after(() => bridge.close());
    for (const [headers, expected] of [
        [{ Authorization: "Bearer fake" }, 401],
        [{ Host: `localhost:${bridge.port}` }, 403],
        [{ Origin: "https://example.test" }, 403],
        [{ Origin: "null" }, 403]
    ]) {
        const result = await call(bridge, "/v1/ocr", { method: "POST", headers });
        assert.equal(result.status, expected);
        assert.equal(result.headers["access-control-allow-origin"], undefined);
    }
    assert.equal((await call(bridge, "/v1/ocr?unexpected=true", { method: "POST" })).status, 404);
    assert.equal((await call(bridge, "/v1/ocr", { method: "OPTIONS" })).status, 404);
    assert.deepEqual(calls, []);
});

test("rejects malformed or oversized PNG inputs before invoking the worker", async t => {
    const { runtime, calls } = fixture();
    const bridge = await startSunbirdOcrLoopback(runtime, { port: 0 });
    t.after(() => bridge.close());
    const oversizedPixels = Buffer.from(png);
    oversizedPixels.writeUInt32BE(12_000_001, 16);
    for (const bad of [image + "=", image + "\n", Buffer.from("not PNG").toString("base64url"), oversizedPixels.toString("base64url")]) {
        assert.equal((await submit(bridge, { data: bad, language: "eng" })).status, 422);
    }
    assert.equal((await submit(bridge, { data: "A".repeat(Math.ceil(4 * (4 * 1024 * 1024) / 3) + 1), language: "eng" })).status, 413);
    assert.equal((await submit(bridge, { data: image, language: "external" })).status, 400);
    assert.equal((await submit(bridge, { data: image, language: "eng", file: "fixture" })).status, 400);
    assert.equal((await call(bridge, "/v1/ocr", { method: "POST", body: "not-json" })).status, 415);
    assert.deepEqual(calls, []);
});

test("cancels the owned job, prevents overlap until it settles and clears resources at close", async () => {
    const { runtime, calls, cancellations } = fixture();
    const bridge = await startSunbirdOcrLoopback(runtime, { port: 0 });
    try {
        const accepted = await submit(bridge);
        const { id } = accepted.body;
        assert.equal((await call(bridge, `/v1/ocr/${"0".repeat(32)}`, { method: "DELETE" })).status, 404);
        assert.deepEqual(cancellations, []);
        assert.equal((await call(bridge, `/v1/ocr/${id}`, { method: "DELETE" })).status, 204);
        assert.deepEqual(cancellations, [{ owner: 1, id }]);
        assert.equal((await submit(bridge)).status, 409);
        calls[0].resolve({ ok: false, error: "cancelled" });
        const next = await submit(bridge);
        assert.equal(next.status, 202);
        calls[1].resolve({ ok: false, error: "fixture path or private detail" });
        const hidden = await call(bridge, `/v1/ocr/${next.body.id}`);
        assert.equal(hidden.status, 500);
        assert.deepEqual(hidden.body, { error: "engine-failed" });
    } finally { await bridge.close(); }
    await bridge.closed;
    await bridge.close();
    assert.deepEqual(cancellations.at(-1), { owner: 1, id: undefined });
});

test("expires the listener without any requests", async () => {
    const { runtime, cancellations } = fixture();
    const bridge = await startSunbirdOcrLoopback(runtime, { port: 0, lifetimeMs: 20 });
    await bridge.closed;
    assert.deepEqual(cancellations, [{ owner: 1, id: undefined }]);
    await assert.rejects(call(bridge, "/v1/ocr"), { code: "ECONNREFUSED" });
});
