/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { test } from "node:test";

import { createCloudServer } from "../server.mjs";

const vendorType = "application/vnd.midnightcord.cloud+json";
const binaryType = "application/octet-stream";
const path = "/v1/cloud/data/settings";
const origin = "https://discord.com";
const maxItemBytes = 2 * 1024 * 1024;
const digest = body => createHash("sha256").update(body).digest("base64url");

async function fixture(t) {
    const temporaryRoot = await realpath(tmpdir());
    const prefix = "midnightcord-cloud-json-";
    const dataDir = await mkdtemp(join(temporaryRoot, prefix));
    const server = createCloudServer({ env: {}, dataDir, fetchImpl: () => assert.fail("No external requests are permitted") });
    t.after(async () => {
        if (server.listening) {
            const closed = once(server, "close");
            server.close();
            server.closeAllConnections();
            await closed;
        }
        const target = await realpath(dataDir);
        assert.equal(dirname(target), temporaryRoot);
        assert.equal(relative(temporaryRoot, target), basename(target));
        assert.ok(basename(target).startsWith(prefix));
        await rm(target, { recursive: true, force: true });
    });

    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const base = `http://127.0.0.1:${server.address().port}`;
    const credential = `mc1.${randomBytes(32).toString("base64url")}`;
    const request = (route = path, init = {}) => fetch(base + route, {
        ...init,
        headers: { Authorization: `Bearer ${credential}`, ...init.headers }
    });
    const upload = (body, encrypted, { contentType = vendorType, condition = "*", ...init } = {}) => request(path, {
        method: "PUT",
        ...init,
        headers: { "Content-Type": contentType, "If-Match": condition, "X-Midnightcord-Checksum": digest(encrypted), ...init.headers },
        body
    });
    return { request, upload };
}

test("vendor PUT and binary PUT share bytes, metadata, history and preconditions", async t => {
    const { request, upload } = await fixture(t);
    const original = randomBytes(96);
    const first = await upload(original, original, { contentType: binaryType });
    assert.equal(first.status, 201);
    const earlier = await first.json();

    const replacement = randomBytes(112);
    const envelope = JSON.stringify({ data: replacement.toString("base64url") });
    const mismatched = await upload(envelope, original, { condition: earlier.etag });
    assert.equal(mismatched.status, 422);
    assert.equal((await mismatched.json()).error, "checksum_mismatch");
    const stale = await upload(envelope, replacement);
    assert.equal(stale.status, 412);
    assert.equal(stale.headers.get("etag"), earlier.etag);
    await stale.json();

    const second = await upload(envelope, replacement, { contentType: `${vendorType}; charset=utf-8`, condition: earlier.etag });
    assert.equal(second.status, 200);
    const latest = await second.json();
    assert.equal(latest.version, 2);
    assert.equal(latest.size, replacement.length);
    assert.equal(latest.checksum, digest(replacement));
    assert.equal(second.headers.get("etag"), latest.etag);

    for (const [route, bytes, entry] of [[path, replacement, latest], ["/v1/cloud/history/settings/1", original, earlier]]) {
        const binary = await request(route);
        assert.equal(binary.headers.get("content-type"), binaryType);
        assert.equal(binary.headers.get("content-length"), String(bytes.length));
        assert.deepEqual(Buffer.from(await binary.arrayBuffer()), bytes);

        const json = await request(route, { headers: { Accept: vendorType, Origin: origin } });
        assert.equal(json.status, 200);
        assert.equal(json.headers.get("content-type"), vendorType);
        assert.equal(json.headers.get("etag"), entry.etag);
        assert.equal(json.headers.get("x-midnightcord-version"), String(entry.version));
        assert.equal(json.headers.get("x-midnightcord-checksum"), digest(bytes));
        assert.equal(json.headers.get("access-control-allow-origin"), origin);
        assert.equal(json.headers.get("vary"), "Origin, Accept");
        assert.ok(json.headers.get("access-control-expose-headers").includes("X-Midnightcord-Checksum"));
        const expected = { data: bytes.toString("base64url"), entry };
        assert.deepEqual(await json.json(), expected);

        const head = await request(route, { method: "HEAD", headers: { Accept: vendorType } });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("content-type"), vendorType);
        assert.equal(head.headers.get("content-length"), String(Buffer.byteLength(JSON.stringify(expected))));
        assert.equal(head.headers.get("etag"), entry.etag);
        assert.equal(await head.text(), "");
    }

    for (const accept of ["*/*", "application/json", `${vendorType};q=0`, `${vendorType};q=0.1, ${binaryType};q=0.9`]) {
        const fallback = await request(path, { headers: { Accept: accept } });
        assert.equal(fallback.headers.get("content-type"), binaryType);
        assert.equal(fallback.headers.get("vary"), "Origin, Accept");
        assert.deepEqual(Buffer.from(await fallback.arrayBuffer()), replacement);
    }
});

test("only the canonical vendor envelope can upload JSON", async t => {
    const { upload, request } = await fixture(t);
    const body = Buffer.from("a");
    for (const invalid of [
        '{"data":"YQ=="}', '{"data":"YR"}', '{"data":"+A"}', '{"data":"a"}', '{"data":1}', '[]',
        '{"data":"YQ","extra":true}', '{"data":"Zg","data":"YQ"}', '{"data":"\\u0059Q"}'
    ]) {
        const response = await upload(invalid, body);
        assert.equal(response.status, 400);
        assert.equal((await response.json()).error, "invalid_encrypted_payload");
    }
    const plain = await upload('{"data":"YQ"}', body, { contentType: "application/json" });
    assert.equal(plain.status, 415);
    assert.equal((await plain.json()).error, "unsupported_media_type");
    const empty = await upload('{"data":""}', Buffer.alloc(0));
    assert.equal(empty.status, 413);
    await empty.json();

    const whitespace = await upload(' { "data" : "YQ" }\r\n', body);
    assert.equal(whitespace.status, 201);
    assert.equal((await whitespace.json()).size, 1);
    assert.equal(await (await request()).text(), "a");
});

test("the decoded item limit is 2 MiB and the streamed JSON envelope is bounded", async t => {
    const { upload } = await fixture(t);
    const limit = Buffer.alloc(maxItemBytes, 0x47);
    const maximum = await upload(JSON.stringify({ data: limit.toString("base64url") }), limit);
    assert.equal(maximum.status, 201);
    const { etag, size } = await maximum.json();
    assert.equal(size, maxItemBytes);

    const tooBig = Buffer.alloc(maxItemBytes + 1, 0x47);
    const excessive = await upload(JSON.stringify({ data: tooBig.toString("base64url") }), tooBig, { condition: etag });
    assert.equal(excessive.status, 413);
    assert.equal((await excessive.json()).error, "payload_too_large");

    const chunk = Buffer.alloc(64 * 1024, 0x20);
    const stream = new ReadableStream({
        start(controller) {
            for (let index = 0; index < 44; index++) controller.enqueue(chunk);
            controller.close();
        }
    });
    const oversizedStream = await upload(stream, limit, { condition: etag, duplex: "half" });
    assert.equal(oversizedStream.status, 413);
    assert.equal((await oversizedStream.json()).error, "payload_too_large");
});
