/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";

import { startSunbirdCloudLoopback } from "../cloud-loopback.mjs";
import { maxPortableSettingsBytes } from "../portable-settings.mjs";
import preferencesModule from "../preferences.ts";

function request(port, { method = "GET", path = "/v1/settings", headers, body, chunks } = {}) {
    return new Promise((resolve, reject) => {
        const request = httpRequest({ hostname: "127.0.0.1", port, method, path, headers }, async response => {
            try {
                const parts = [];
                for await (const part of response) parts.push(part);
                resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(Buffer.concat(parts).toString("utf8")) });
            } catch (error) { reject(error); }
        });
        request.setTimeout(5_000, () => request.destroy(new Error("Loopback test timed out.")));
        request.once("error", reject);
        if (chunks) {
            for (const chunk of chunks) request.write(chunk);
        }
        request.end(body);
    });
}

function deferred() {
    let resolve;
    const promise = new Promise(settle => { resolve = settle; });
    return { promise, resolve };
}

test("enforces an exact loopback Host, native request, endpoint, method and bearer", async t => {
    let loads = 0;
    const session = await startSunbirdCloudLoopback(() => { loads++; return {}; }, { port: 0 });
    t.after(session.close);
    assert.match(session.code, /^mcl1\.[A-Za-z0-9_-]{43}$/);
    const Authorization = `Bearer ${session.code}`;

    for (const [options, status] of [
        [{}, 401],
        [{ headers: { Authorization: `Bearer mcl1.${"A".repeat(43)}` } }, 401],
        [{ headers: { Authorization, Host: `localhost:${session.port}` } }, 403],
        [{ headers: { Authorization, Host: "attacker.invalid" } }, 403],
        [{ headers: { Authorization, Origin: "https://discord.com" } }, 403],
        [{ method: "OPTIONS", headers: { Origin: "null", "Access-Control-Request-Method": "GET" } }, 403],
        [{ path: "/v1/settings?x=1", headers: { Authorization } }, 404],
        [{ method: "POST", headers: { Authorization } }, 405],
        [{ method: "PUT", headers: { Authorization } }, 405]
    ]) {
        const reply = await request(session.port, options);
        assert.equal(reply.status, status);
        assert.equal(reply.headers["access-control-allow-origin"], undefined);
        assert.equal(reply.headers.location, undefined);
        assert.ok(!JSON.stringify(reply.body).includes(session.code));
    }
    assert.equal(loads, 0);

    const success = await request(session.port, { headers: { Authorization } });
    assert.equal(success.status, 200);
    assert.deepEqual(success.body, { schema: 1, plugins: {} });
    assert.equal(success.headers["cache-control"], "no-store");
    assert.equal(success.headers["access-control-allow-origin"], undefined);
    assert.equal(loads, 1);
});

test("simultaneous and recent polls share a single source result", async t => {
    const loaded = deferred();
    const readStarted = deferred();
    let loads = 0;
    const session = await startSunbirdCloudLoopback(() => {
        loads++;
        readStarted.resolve();
        return loaded.promise;
    }, { port: 0 });
    t.after(session.close);
    const read = () => request(session.port, { headers: { Authorization: `Bearer ${session.code}` } });
    const outstanding = Array.from({ length: 5 }, read);
    await readStarted.promise;
    const preferences = { UnitConverter: { myUnits: "metric" }, SecretGuard: { enabled: false } };
    loaded.resolve(preferences);
    for (const result of [...await Promise.all(outstanding), await read()]) {
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, { schema: 1, plugins: preferences });
    }
    assert.equal(loads, 1);
});

test("load errors and oversized responses are bounded and redacted", async t => {
    const marker = "fixture-sensitive-value";
    for (const load of [() => { throw new Error(marker); }, () => ({ unexpected: marker.repeat(Math.ceil(maxPortableSettingsBytes / marker.length) + 1) })]) {
        const session = await startSunbirdCloudLoopback(load, { port: 0 });
        t.after(session.close);
        const reply = await request(session.port, { headers: { Authorization: `Bearer ${session.code}` } });
        assert.equal(reply.status, 503);
        assert.deepEqual(reply.body, { error: "cloud_unavailable" });
        await session.close();
    }
});

test("expiry sends 410 to an in-flight authorized poll, closes and revokes the listener", async t => {
    const loaded = deferred();
    const readStarted = deferred();
    const session = await startSunbirdCloudLoopback(() => {
        readStarted.resolve();
        return loaded.promise;
    }, { port: 0, lifetimeMs: 500 });
    t.after(session.close);
    const headers = { Authorization: `Bearer ${session.code}` };
    const pending = request(session.port, { headers });
    await readStarted.promise;
    const reply = await pending;
    assert.equal(reply.status, 410);
    assert.deepEqual(reply.body, { error: "session_closed" });
    await session.closed;
    loaded.resolve({ SecretGuard: { enabled: true } });
    assert.equal(session.close(), session.closed);
    await assert.rejects(request(session.port, { headers }), { code: "ECONNREFUSED" });
});

test("an unfinished HTTP request cannot keep the service open", { timeout: 2_000 }, async t => {
    const session = await startSunbirdCloudLoopback(() => assert.fail("An unfinished request cannot read settings"), { port: 0 });
    const client = connect({ host: "127.0.0.1", port: session.port });
    t.after(() => client.destroy());
    t.after(session.close);
    await once(client, "connect");
    client.write("GET /v1/settings HTTP/1.1\r\nHost: ");
    await session.close();
});

const revision = version => `"${version}-${"A".repeat(43)}"`;
const patch = {
    UnitConverter: { myUnits: "metric" },
    SecretGuard: { enabled: false },
    CustomTimestamps: { formats: { sameDayFormat: "[Aujourd’hui à] HH:mm" } }
};
const patchBody = JSON.stringify({ schema: 1, plugins: patch });

function writeHeaders(code, expected = revision(5)) {
    return { Authorization: `Bearer ${code}`, "Content-Type": "application/json", "If-Match": expected };
}

test("write mode advertises its revision and rejects unsafe local patches before invoking the callback", async t => {
    const writes = [];
    const session = await startSunbirdCloudLoopback(() => ({ revision: revision(5), plugins: {} }), {
        port: 0,
        async savePreferences(preferences, expected, signal) {
            writes.push({ preferences, expected, aborted: signal.aborted });
            return writes.length === 1 ? { revision: revision(6) } : { conflict: true };
        }
    });
    t.after(session.close);
    assert.match(session.code, /^mcl2\.[A-Za-z0-9_-]{43}$/);
    const headers = writeHeaders(session.code);
    const initial = await request(session.port, { headers });
    assert.deepEqual(initial.body, { schema: 1, write: true, revision: revision(5), plugins: {} });

    const put = options => request(session.port, { method: "PUT", headers, body: patchBody, ...options });
    const { "If-Match": _unused, ...withoutRevision } = headers;
    for (const [options, status] of [
        [{ headers: { ...headers, Authorization: `Bearer ${session.code.replace("mcl2.", "mcl1.")}` } }, 401],
        [{ headers: { ...headers, Origin: "https://discord.com" } }, 403],
        [{ headers: { ...headers, Host: "attacker.invalid" } }, 403],
        [{ headers: withoutRevision }, 428],
        [{ headers: writeHeaders(session.code, "*") }, 400],
        [{ headers: writeHeaders(session.code, `W/${revision(5)}`) }, 400],
        [{ headers: writeHeaders(session.code, `${revision(5)}, ${revision(6)}`) }, 400],
        [{ headers: writeHeaders(session.code, `"5-${"A".repeat(42)}B"`) }, 400],
        [{ headers: { ...headers, "Content-Type": "text/plain" } }, 415],
        [{ body: '{"schema":1,"plugins":{"UnitConverter":{"myUnits":"km"}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{"GoogleThat":{"defaultEngine":"https://example.invalid"}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{"GoogleThat":{"customEngineURL":"https://example.invalid"}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{"CustomTimestamps":{"formats":"HH:mm"}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{"CustomTimestamps":{"formats":{"compactFormat":"HH:mm"}}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{"CustomTimestamps":{"formats":{"cozyFormat":"HH:mm","__proto__":{}}}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{"CustomTimestamps":{"formats":{"cozyFormat":"\\n"}}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{"SecretGuard":{"enabled":"true"}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{"UnsupportedPlugin":{"enabled":true}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{"UnitConverter":{"credential":"fixture-sensitive-value"}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{"__proto__":{"enabled":true}}}' }, 400],
        [{ body: '{"schema":1,"plugins":{},"extra":true}' }, 400],
        [{ body: '{"schema":1,"plugins":{"UnitConverter":{}}}' }, 400],
        [{ headers: { ...headers, "Content-Length": maxPortableSettingsBytes + 1 }, body: "x".repeat(maxPortableSettingsBytes + 1) }, 413],
        [{ body: undefined, chunks: [" ".repeat(maxPortableSettingsBytes / 2), " ".repeat(maxPortableSettingsBytes / 2 + 1)] }, 413]
    ]) {
        const reply = await put(options);
        assert.equal(reply.status, status);
        assert.equal(reply.headers["access-control-allow-origin"], undefined);
        assert.doesNotMatch(JSON.stringify(reply.body), /fixture-sensitive-value/);
    }
    assert.deepEqual(writes, []);
    const accepted = await put({ body: patchBody + " ".repeat(maxPortableSettingsBytes - Buffer.byteLength(patchBody)) });
    assert.equal(accepted.status, 200);
    assert.deepEqual(accepted.body, { schema: 1, revision: revision(6) });
    const conflict = await put();
    assert.equal(conflict.status, 412);
    assert.deepEqual(conflict.body, { error: "version_conflict" });
    assert.deepEqual(writes, Array(2).fill({ preferences: patch, expected: revision(5), aborted: false }));
});

test("the companion validates URL patterns as canonical text on the wire and writes a Classic array", async t => {
    const { mergeSunbirdPreferences, readSunbirdPreferencesFromObject } = preferencesModule;
    const first = [{ pattern: " First.Example.invalid ", color: "#EB7396" }];
    const second = [{ pattern: "second.example.invalid", color: "#2266ab" }];
    const backup = { plugins: { UrlHighlighter: { enabled: true, patterns: first } } };
    let version = 5;
    const session = await startSunbirdCloudLoopback(() => ({
        revision: revision(version), plugins: readSunbirdPreferencesFromObject(backup)
    }), { port: 0, async savePreferences(patch) {
        const checked = readSunbirdPreferencesFromObject({ plugins: patch });
        if (mergeSunbirdPreferences(backup.plugins, checked)) version++;
        return { revision: revision(version) };
    } });
    t.after(session.close);
    const headers = writeHeaders(session.code);
    const initial = await request(session.port, { headers });
    assert.deepEqual(initial.body.plugins.UrlHighlighter, { enabled: true, patterns: '[{"pattern":"first.example.invalid","color":"#eb7396"}]' });
    const put = patterns => request(session.port, { method: "PUT", headers,
        body: JSON.stringify({ schema: 1, plugins: { UrlHighlighter: { patterns } } }) });
    assert.equal((await put(second)).status, 400);
    assert.equal((await put("[]\u0000")).status, 400);
    assert.equal((await put(JSON.stringify(second))).status, 200);
    assert.deepEqual(backup.plugins.UrlHighlighter.patterns, second);
    assert.equal(version, 6);
});

test("a serialized write discards the prior GET flight without overwriting the fresh cache", async t => {
    const old = deferred();
    const reading = deferred();
    const committing = deferred();
    const written = deferred();
    let reads = 0;
    const current = { revision: revision(6), plugins: patch };
    const session = await startSunbirdCloudLoopback(() => {
        if (++reads !== 1) return current;
        reading.resolve();
        return old.promise;
    }, {
        port: 0,
        savePreferences() { committing.resolve(); return written.promise; }
    });
    t.after(session.close);
    const headers = writeHeaders(session.code);
    const get = () => request(session.port, { headers });
    const put = () => request(session.port, { method: "PUT", headers, body: patchBody });
    const original = get();
    await reading.promise;
    const write = put();
    await committing.promise;
    assert.equal((await put()).status, 409);
    assert.equal((await get()).status, 409);
    written.resolve({ revision: current.revision });
    assert.equal((await write).status, 200);
    const fresh = { schema: 1, write: true, ...current };
    assert.deepEqual((await get()).body, fresh);
    old.resolve({ revision: revision(5), plugins: {} });
    assert.equal((await original).status, 409);
    assert.deepEqual((await get()).body, fresh);
    assert.equal(reads, 2);
});

test("closing the bridge or abandoning a local request aborts the same in-flight write", async t => {
    for (const outcome of ["bridge", "request"]) {
        const committing = deferred();
        const aborted = deferred();
        const session = await startSunbirdCloudLoopback(() => ({ revision: revision(5), plugins: {} }), {
            port: 0,
            savePreferences(_patch, _revision, signal) {
                signal.addEventListener("abort", () => aborted.resolve(signal.aborted), { once: true });
                committing.resolve();
                return aborted.promise.then(() => ({ revision: revision(6) }));
            }
        });
        t.after(session.close);
        const headers = writeHeaders(session.code);
        if (outcome === "bridge") {
            const write = request(session.port, { method: "PUT", headers, body: patchBody });
            await committing.promise;
            await session.close();
            assert.equal((await write).status, 410);
        } else {
            const write = httpRequest({ hostname: "127.0.0.1", port: session.port, path: "/v1/settings", method: "PUT", headers });
            write.on("error", () => {});
            write.end(patchBody);
            await committing.promise;
            write.destroy();
        }
        assert.equal(await aborted.promise, true);
        await session.close();
    }
});
