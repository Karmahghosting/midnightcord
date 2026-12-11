/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";

import { createQuoterRuntime, startQuoterCompanion } from "../quoter-companion.mjs";
import { isRenderedQuoteCard, maxQuoteAvatarBytes, quoteCardCode, quoteCardRoute } from "../quoter-policy.mts";

const fixture = {
    text: "On peut lire et vérifier la citation.\nElle tient sur deux lignes.",
    displayName: "Auteur local",
    username: "auteur_local",
    quoteFont: "Lora",
    grayScale: false,
    watermark: "Midnightcord",
    format: "png"
};
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(kind, raw) {
    const field = Buffer.concat([Buffer.from(kind), raw]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(raw.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(field));
    return Buffer.concat([length, field, crc]);
}

function png(width, height, additions = []) {
    const size = Buffer.alloc(13);
    size.writeUInt32BE(width);
    size.writeUInt32BE(height, 4);
    size[8] = 8;
    size[9] = 2;
    const pixels = Buffer.alloc(width * height * 3 + height);
    for (let row = 0; row < height; row++) {
        const start = row * (width * 3 + 1);
        for (let i = 0; i < width; i++) {
            pixels[start + 3 * i + 1] = 220;
            pixels[start + 3 * i + 2] = 30 + row % 128;
            pixels[start + 3 * i + 3] = 45;
        }
    }
    return Buffer.concat([signature, chunk("IHDR", size), ...additions, chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

const avatar = png(17, 15);
const expected = png(1200, 600);

async function setup(t, render = async () => expected) {
    const inputs = [];
    const loopback = await startQuoterCompanion({
        render(input, signal) { inputs.push(input); return render(input, signal); }
    }, { port: 0 });
    t.after(loopback.close);
    return {
        inputs,
        loopback,
        send(input = fixture, options = {}) {
            return new Promise((resolve, reject) => {
                const req = request({
                    hostname: "127.0.0.1",
                    port: loopback.port,
                    path: options.path ?? quoteCardRoute,
                    method: options.method ?? "POST",
                    signal: options.signal,
                    headers: { "Content-Type": "application/json", Authorization: "Bearer " + loopback.code, ...options.headers }
                }, response => {
                    const chunks = [];
                    response.on("data", chunk => chunks.push(chunk));
                    response.once("error", reject);
                    response.once("end", () => resolve({
                        status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8")
                    }));
                });
                req.once("error", reject);
                req.end(options.raw ?? JSON.stringify(input));
            });
        }
    };
}

test("sends a bounded canonical PNG with optional validated avatar and no metadata", async t => {
    const f = await setup(t);
    assert.match(f.loopback.code, quoteCardCode);
    const withMetadata = png(17, 15, [chunk("tEXt", Buffer.from("comment\0unneeded")), chunk("iTXt", Buffer.from("not decoded"))]);
    const response = await f.send({ ...fixture, avatar: withMetadata.toString("base64url") });
    assert.equal(response.status, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["access-control-allow-origin"], undefined);
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
    assert.deepEqual(JSON.parse(response.body), { data: expected.toString("base64url") });
    assert.deepEqual(f.inputs, [{ ...fixture, avatar: { bytes: avatar, type: "image/png" } }]);
    assert.equal((await f.send()).status, 200);
    assert.deepEqual(f.inputs.at(-1), fixture);
});

test("restricted host, origin, bearer, method and path are checked before rendering", async t => {
    const f = await setup(t);
    assert.equal((await f.send(fixture, { headers: { Host: "example.invalid" } })).status, 403);
    assert.equal((await f.send(fixture, { headers: { Origin: "null" } })).status, 403);
    assert.equal((await f.send(fixture, { headers: { Authorization: "Bearer invalid" } })).status, 401);
    assert.equal((await f.send(fixture, { method: "PUT" })).status, 405);
    assert.equal((await f.send(fixture, { path: quoteCardRoute + "?remote=1" })).status, 404);
    assert.equal((await f.send(fixture, { headers: { "Content-Type": "image/png" } })).status, 415);
    assert.equal((await f.send(fixture, { raw: Buffer.from([0x7b, 0xfd, 0x7d]) })).status, 400);
    assert.equal((await f.send({ ...fixture, remote: "https://example.invalid/avatar.png" })).status, 400);
    assert.deepEqual(f.inputs, []);
});

test("rejects malformed, oversized or animated PNGs and sensitive or out-of-policy content", async t => {
    const f = await setup(t);
    const corrupted = Buffer.from(avatar);
    corrupted[24] = 4;
    for (const invalid of [
        avatar.toString("base64url") + "=", Buffer.concat([avatar, Buffer.of(0)]).toString("base64url"),
        png(513, 15).toString("base64url"), corrupted.toString("base64url"),
        png(17, 15, [chunk("acTL", Buffer.alloc(8))]).toString("base64url")
    ]) {
        assert.equal((await f.send({ ...fixture, avatar: invalid })).status, 422);
    }
    assert.equal((await f.send({ ...fixture, avatar: "A".repeat(Math.ceil(4 * maxQuoteAvatarBytes / 3) + 1) })).status, 413);
    // A declared oversized body is rejected before the uploader has to send it.
    assert.equal((await f.send(fixture, { raw: "", headers: { "Content-Length": "400000" } })).status, 413);
    for (const bad of [
        { text: "x\n".repeat(26) + "x" }, { displayName: "nom\u202einvisible" }, { format: "svg" },
        { watermark: "x".repeat(33) }, { quoteFont: "autre" }, { text: "mot\n\n" },
        { text: "password=not-for-public-use-92837" }
    ]) {
        assert.equal((await f.send({ ...fixture, ...bad })).status, 422);
    }
    assert.deepEqual(f.inputs, []);
});

test("only one render runs and disconnect aborts the active request", async t => {
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    let aborted;
    const stopped = new Promise(resolve => { aborted = resolve; });
    const f = await setup(t, (_input, signal) => new Promise(resolve => {
        signal.addEventListener("abort", () => { resolve(undefined); aborted(); }, { once: true });
        entered();
    }));
    const controller = new AbortController();
    const pending = assert.rejects(() => f.send(fixture, { signal: controller.signal }), { name: "AbortError" });
    await started;
    assert.equal((await f.send()).status, 409);
    controller.abort();
    await Promise.all([pending, stopped]);
    assert.equal(f.inputs.length, 1);
    assert.equal(f.loopback.closed, f.loopback.close());
});

test("renders real offline PNG and GIF cards from bounded PNG and fallback avatars", {
    skip: !process.env.MIDNIGHTCORD_QUOTER_RENDER
}, async t => {
    const runtime = await createQuoterRuntime();
    t.after(() => runtime.close());
    const f = await setup(t, runtime.render);
    for (const format of ["png", "gif"]) {
        const input = format === "png" ? { ...fixture, format, avatar: avatar.toString("base64url") } : { ...fixture, format, grayScale: true };
        const response = await f.send(input);
        assert.equal(response.status, 200);
        const { data } = JSON.parse(response.body);
        const bytes = Buffer.from(data, "base64url");
        assert.ok(bytes.length > 10_000);
        assert.equal(bytes.toString("base64url"), data);
        assert.equal(isRenderedQuoteCard(bytes, format), true);
    }
});
