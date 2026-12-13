/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../cloud-json-client.mts", import.meta.url))], bundle: true, write: false, format: "esm", platform: "neutral"
});
const { createSunbirdCloudJsonClient, SunbirdCloudJsonError } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);

const origin = "https://api.midnightcord.fr";
const mediaType = "application/vnd.midnightcord.cloud+json";
const credential = `mc1.${"H".repeat(42)}A`;
const ciphertext = Buffer.alloc(29);
ciphertext[0] = 1;

const checksumBytes = bytes => createHash("sha256").update(bytes).digest("base64url");
const data = ciphertext.toString("base64url");
const checksum = checksumBytes(ciphertext);
const updatedAt = "2026-12-11T12:00:00.000Z";

function entry(key = "settings", version = 1, bytes = ciphertext) {
    const checksum = checksumBytes(bytes);
    return { key, version, checksum, size: bytes.length, updatedAt, etag: `"${version}-${checksum}"` };
}

function response(data, status = 200) {
    return { status, ok: status >= 200 && status < 300, text: () => JSON.stringify(data) };
}

function fixture(fetch, digest = undefined, options = undefined) {
    const calls = [];
    let active = credential;
    const client = createSunbirdCloudJsonClient(async (url, init) => {
        calls.push({ url, init });
        return fetch(url, init);
    }, () => active, digest, options);
    return { client, calls, setCredential(value) { active = value; } };
}

function errorCode(code) {
    return error => error instanceof SunbirdCloudJsonError && error.code === code
        && !error.message.includes(credential) && !error.message.includes("upstream-private");
}

test("construction has no network side effects and reads only the authorized Cloud manifest", async () => {
    const manifest = { schema: 1, entries: [entry(), entry("quickCss", 9)] };
    const { client, calls } = fixture(() => response({ ...manifest, unneeded: "ignored" }));
    assert.deepEqual(calls, []);
    assert.deepEqual(await client.getManifest(), manifest);
    assert.deepEqual(calls, [{ url: `${origin}/v1/cloud/manifest`, init: { method: "GET", headers: { Accept: mediaType, Authorization: `Bearer ${credential}` } } }]);
});

test("the read-only QuickCSS client filters settings metadata and refuses every other data or mutation route", async () => {
    const settings = entry();
    const css = entry("quickCss");
    const { client, calls } = fixture(() => response({ schema: 1, entries: [settings, css] }), undefined, { quickCssOnly: "read" });
    assert.deepEqual(await client.getManifest(), { schema: 1, entries: [css] });
    const upload = { data, checksum, ifMatch: css.etag };
    for (const attempt of [
        () => client.getSettings(settings), () => client.getHistory("settings"), () => client.getHistoryRevision(settings),
        () => client.putSettings(upload), () => client.putQuickCss(upload),
        () => client.deleteItem(settings), () => client.deleteItem(css), () => client.deleteAccount()
    ]) await assert.rejects(attempt, errorCode("invalid_request"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, origin + "/v1/cloud/manifest");
});

test("the writable QuickCSS client allows an exact QuickCSS PUT and still excludes settings and deletions", async () => {
    const settings = entry();
    const css = entry("quickCss");
    const saved = entry("quickCss", 2);
    const { client, calls } = fixture((_url, init) => init.method === "PUT" ? response(saved)
        : response({ schema: 1, entries: [settings, css] }), undefined, { quickCssOnly: "write" });
    assert.deepEqual(await client.getManifest(), { schema: 1, entries: [css] });
    const upload = { data, checksum, ifMatch: css.etag };
    for (const attempt of [
        () => client.getSettings(settings), () => client.getHistory("settings"), () => client.getHistoryRevision(settings),
        () => client.putSettings(upload), () => client.deleteItem(settings), () => client.deleteItem(css), () => client.deleteAccount()
    ]) await assert.rejects(attempt, errorCode("invalid_request"));
    assert.deepEqual(await client.putQuickCss(upload), saved);
    assert.deepEqual(calls.map(({ url, init }) => [url, init.method, init.headers["If-Match"]]),
        [[origin + "/v1/cloud/manifest", "GET", undefined], [origin + "/v1/cloud/data/quickCss", "PUT", css.etag]]);
});

test("reads settings as canonical base64url and independently verifies its envelope and SHA-256", async () => {
    const { client, calls } = fixture(() => response({ entry: entry(), data }));
    const result = await client.getSettings(entry());
    assert.deepEqual(result.entry, entry());
    assert.deepEqual(result.ciphertext, Uint8Array.from(ciphertext));
    assert.equal(result.data, data);
    assert.deepEqual(calls, [{ url: `${origin}/v1/cloud/data/settings`, init: { method: "GET", headers: { Accept: mediaType, Authorization: `Bearer ${credential}` } } }]);
});

test("reads QuickCSS from its allowlisted endpoint using the selected manifest revision", async () => {
    const expected = entry("quickCss", 7);
    const { client, calls } = fixture(() => response({ entry: expected, data }));
    assert.deepEqual(await client.getQuickCss(expected), { entry: expected, data, ciphertext: Uint8Array.from(ciphertext) });
    assert.deepEqual(calls, [{ url: `${origin}/v1/cloud/data/quickCss`, init: {
        method: "GET", headers: { Accept: mediaType, Authorization: `Bearer ${credential}` }
    } }]);

    await assert.rejects(client.getQuickCss(), errorCode("invalid_request"));
    await assert.rejects(client.getQuickCss(entry()), errorCode("invalid_request"));
    assert.equal(calls.length, 1);
});

test("does not substitute a different QuickCSS revision or a settings payload", async () => {
    const expected = entry("quickCss", 3);
    for (const [actual, result] of [
        [entry("quickCss", 4), "version_conflict"],
        [entry("settings", 3), "invalid_response"],
        [{ ...expected, size: expected.size + 1 }, "integrity"]
    ]) {
        const { client } = fixture(() => response({ entry: actual, data }));
        await assert.rejects(client.getQuickCss(expected), errorCode(result));
    }
    const { client } = fixture(() => response({ entry: expected, data: `${data}=` }));
    await assert.rejects(client.getQuickCss(expected), errorCode("invalid_response"));
});

test("bounds the QuickCSS JSON body and envelope without rejecting larger manifest entries", async () => {
    const limit = 256 * 1024 + 29;
    const largest = Buffer.alloc(limit);
    largest[0] = 1;
    const valid = entry("quickCss", 4, largest);
    const oversized = { ...valid, size: limit + 1 };
    const { client, calls } = fixture(url => url.endsWith("/manifest")
        ? response({ schema: 1, entries: [entry(), oversized] })
        : response({ entry: valid, data: largest.toString("base64url") }));
    assert.deepEqual((await client.getManifest()).entries, [entry(), oversized]);
    await assert.rejects(client.getQuickCss(oversized), errorCode("capacity"));
    assert.equal(calls.length, 1);
    assert.equal((await client.getQuickCss(valid)).ciphertext.length, limit);

    const oversizedBody = fixture(() => ({ status: 200, ok: true, text: () => "{".repeat(351_000) }));
    await assert.rejects(oversizedBody.client.getQuickCss(valid), errorCode("invalid_response"));
});

test("rejects malformed, duplicate or unrecognized manifest entries", async () => {
    for (const entries of [[entry(), entry()], [entry("unexpected")], [{ ...entry(), size: 2_097_153 }],
        [{ ...entry(), updatedAt: "not a date" }], [{ ...entry(), etag: `W/${entry().etag}` }], [{ ...entry(), version: 0 }]]) {
        const { client } = fixture(() => response({ schema: 1, entries }));
        await assert.rejects(client.getManifest(), errorCode("invalid_response"));
    }
});

test("rejects a stale manifest precondition without substituting a newer settings package", async () => {
    const { client, calls } = fixture(() => response({ entry: entry("settings", 2), data }));
    await assert.rejects(client.getSettings(entry()), errorCode("version_conflict"));
    assert.equal(calls.length, 1);
    await assert.rejects(client.getSettings(entry("quickCss")), errorCode("invalid_request"));
    assert.equal(calls.length, 1);
});

test("rejects noncanonical encoding and mismatched size, checksum and ciphertext version", async () => {
    const incorrectVersion = Buffer.from(ciphertext);
    incorrectVersion[0] = 2;
    const incorrectHash = Buffer.from(ciphertext);
    incorrectHash[1] = 7;
    const cases = [
        [{ entry: entry(), data: `${data}=` }, "invalid_response"],
        [{ entry: entry(), data: `${data.slice(0, -1)}B` }, "invalid_response"],
        [{ entry: entry(), data: `${data}\n` }, "invalid_response"],
        [{ entry: entry(), data: "A".repeat(Math.ceil(2_097_153 * 4 / 3)) }, "invalid_response"],
        [{ entry: { ...entry(), size: ciphertext.length + 1 }, data }, "integrity"],
        [{ entry: entry("settings", 1, incorrectHash), data }, "integrity"],
        [{ entry: entry("settings", 1, incorrectVersion), data: incorrectVersion.toString("base64url") }, "integrity"]
    ];
    for (const [payload, code] of cases) {
        const { client } = fixture(() => response(payload));
        await assert.rejects(client.getSettings(), errorCode(code));
    }
});

test("history exposes at most the five retained revisions in newest-first order", async () => {
    const versions = [4, 5, 1, 2, 3].map(version => entry("settings", version));
    const { client, calls } = fixture(() => response({ key: "settings", entries: versions }));
    assert.deepEqual(await client.getHistory("settings"), [5, 4, 3, 2, 1].map(version => entry("settings", version)));
    assert.deepEqual(calls, [{ url: `${origin}/v1/cloud/history/settings`, init: {
        method: "GET", headers: { Accept: mediaType, Authorization: `Bearer ${credential}` }
    } }]);

    const empty = fixture(() => response({ key: "quickCss", entries: [] }));
    assert.deepEqual(await empty.client.getHistory("quickCss"), []);
    assert.deepEqual(empty.calls.map(call => call.url), [`${origin}/v1/cloud/history/quickCss`]);
});

test("history refuses unknown items, duplicate revisions, invalid metadata and oversized lists", async () => {
    const valid = entry("settings", 4);
    const wrongEntries = [
        [valid, { ...entry("settings", 4, Buffer.from("another payload")) }],
        [entry("quickCss", 4)],
        [{ ...valid, version: 0 }],
        [{ ...valid, etag: `W/${valid.etag}` }],
        [{ ...valid, updatedAt: "not a date" }],
        Array.from({ length: 6 }, (_, index) => entry("settings", index + 1))
    ];
    for (const entries of wrongEntries) {
        const { client } = fixture(() => response({ key: "settings", entries }));
        await assert.rejects(client.getHistory("settings"), errorCode("invalid_response"));
    }

    const wrongItem = fixture(() => response({ key: "quickCss", entries: [] }));
    await assert.rejects(wrongItem.client.getHistory("settings"), errorCode("invalid_response"));
    const oversizedBody = fixture(() => ({ status: 200, ok: true, text: () => `${JSON.stringify({ key: "settings", entries: [] })}${" ".repeat(4096)}` }));
    await assert.rejects(oversizedBody.client.getHistory("settings"), errorCode("invalid_response"));

    const invalid = fixture(() => assert.fail("unexpected request"));
    for (const key of ["", "theme", "quickCss/4", "../manifest", "settings?redirect=1", null]) {
        await assert.rejects(invalid.client.getHistory(key), errorCode("invalid_request"));
    }
    assert.deepEqual(invalid.calls, []);
});

test("history reads exactly the selected validated encrypted version for either item", async () => {
    for (const key of ["settings", "quickCss"]) {
        const expected = entry(key, 17);
        const { client, calls } = fixture(() => response({ data, entry: expected }));
        assert.deepEqual(await client.getHistoryRevision(expected), { entry: expected, data, ciphertext: Uint8Array.from(ciphertext) });
        assert.deepEqual(calls, [{ url: `${origin}/v1/cloud/history/${key}/17`, init: {
            method: "GET", headers: { Accept: mediaType, Authorization: `Bearer ${credential}` }
        } }]);
    }

    const invalid = fixture(() => assert.fail("unexpected request"));
    for (const expected of [undefined, entry("settings?other=1"), { ...entry(), version: "1/2" }, entry("settings", 0), entry("quickCss", Infinity)]) {
        await assert.rejects(invalid.client.getHistoryRevision(expected), errorCode("invalid_request"));
    }
    const large = Buffer.alloc(256 * 1024 + 30);
    large[0] = 1;
    await assert.rejects(invalid.client.getHistoryRevision(entry("quickCss", 12, large)), errorCode("capacity"));
    assert.deepEqual(invalid.calls, []);
});

test("history refuses a different item, revision, checksum, timestamp or size and never falls back to the current item", async () => {
    const expected = entry("quickCss", 7);
    const changed = Buffer.from(ciphertext);
    changed[1] = 7;
    const cases = [
        [response({ data, entry: entry("settings", 7) }), "invalid_response"],
        [response({ data, entry: entry("quickCss", 8) }), "version_conflict"],
        [response({ data, entry: entry("quickCss", 7, changed) }), "version_conflict"],
        [response({ data: changed.toString("base64url"), entry: expected }), "integrity"],
        [response({ data, entry: { ...expected, updatedAt: "2026-12-10T12:00:00.000Z" } }), "integrity"],
        [response({ data, entry: { ...expected, size: expected.size + 1 } }), "integrity"],
        [response({ data: `${data}=`, entry: expected }), "invalid_response"],
        [{ status: 404, ok: false, text: () => assert.fail("missing history body read") }, "not_found"]
    ];
    for (const [result, code] of cases) {
        const { client, calls } = fixture(() => result);
        await assert.rejects(client.getHistoryRevision(expected), errorCode(code));
        assert.deepEqual(calls.map(call => call.url), [`${origin}/v1/cloud/history/quickCss/7`]);
    }
});

test("history checks the session before dispatch, after the response and after checksum verification", async () => {
    const never = fixture(() => assert.fail("stale request"));
    await assert.rejects(never.client.getHistory("settings", () => false), errorCode("credential_changed"));
    await assert.rejects(never.client.getHistoryRevision(entry(), () => false), errorCode("credential_changed"));
    assert.deepEqual(never.calls, []);

    let active = true;
    const switched = fixture(() => {
        active = false;
        return { status: 200, ok: true, text: () => assert.fail("stale history body read") };
    });
    await assert.rejects(switched.client.getHistory("settings", () => active), errorCode("credential_changed"));

    let finishHash;
    const hashing = new Promise(resolve => { finishHash = resolve; });
    let startedHashing;
    const started = new Promise(resolve => { startedHashing = resolve; });
    const verifying = fixture(() => response({ data, entry: entry() }), () => {
        startedHashing();
        return hashing;
    });
    active = true;
    const read = verifying.client.getHistoryRevision(entry(), () => active);
    await started;
    active = false;
    finishHash(checksum);
    await assert.rejects(read, errorCode("credential_changed"));
});

test("uses the required conditional write and checks the published revision for update and creation", async () => {
    const existing = fixture(() => response(entry("settings", 8)));
    assert.deepEqual(await existing.client.putSettings({ data, checksum, ifMatch: entry("settings", 7).etag }), entry("settings", 8));
    assert.deepEqual(existing.calls, [{ url: `${origin}/v1/cloud/data/settings`, init: { method: "PUT", headers: {
        Accept: mediaType, Authorization: `Bearer ${credential}`, "Content-Type": mediaType,
        "If-Match": entry("settings", 7).etag, "X-Midnightcord-Checksum": checksum
    }, body: JSON.stringify({ data }) } }]);

    const create = fixture(() => response(entry(), 201));
    assert.deepEqual(await create.client.putSettings({ data, checksum, ifMatch: "*" }), entry());
    assert.equal(create.calls[0].init.headers["If-Match"], "*");

    const wrongVersion = fixture(() => response(entry("settings", 9)));
    await assert.rejects(wrongVersion.client.putSettings({ data, checksum, ifMatch: entry("settings", 7).etag }), errorCode("invalid_response"));
});

test("uploads the QuickCSS envelope only to its existing revision and verifies the returned metadata", async () => {
    const bytes = Buffer.concat([ciphertext, Buffer.from([1])]);
    const original = entry("quickCss", 7);
    const updated = entry("quickCss", 8, bytes);
    const upload = { data: bytes.toString("base64url"), checksum: updated.checksum, ifMatch: original.etag };
    const { client, calls } = fixture(() => response(updated));
    assert.deepEqual(await client.putQuickCss(upload), updated);
    assert.deepEqual(calls, [{ url: `${origin}/v1/cloud/data/quickCss`, init: { method: "PUT", headers: {
        Accept: mediaType, Authorization: `Bearer ${credential}`, "Content-Type": mediaType,
        "If-Match": original.etag, "X-Midnightcord-Checksum": updated.checksum
    }, body: JSON.stringify({ data: upload.data }) } }]);

    for (const invalid of [entry("settings", 8, bytes), entry("quickCss", 9, bytes), { ...updated, size: updated.size + 1 }, original]) {
        const { client } = fixture(() => response(invalid));
        await assert.rejects(client.putQuickCss(upload), errorCode("invalid_response"));
    }
});

test("accepts a QuickCSS creation only with the initial committed revision, including a cleared envelope", async () => {
    const upload = { data, checksum, ifMatch: "*" };
    const expected = entry("quickCss");
    const { client, calls } = fixture(() => response(expected, 201));
    assert.deepEqual(await client.putQuickCss(upload), expected);
    assert.equal(calls[0].init.headers["If-Match"], "*");

    const wrongVersion = fixture(() => response(entry("quickCss", 2), 201));
    await assert.rejects(wrongVersion.client.putQuickCss(upload), errorCode("invalid_response"));
    const changedStatus = fixture(() => response(expected, 200));
    await assert.rejects(changedStatus.client.putQuickCss(upload), errorCode("unavailable"));
});

test("rejects QuickCSS without a valid precondition and oversized envelopes before fetching", async () => {
    const bytes = Buffer.concat([ciphertext, Buffer.from([1])]);
    const { client, calls } = fixture(() => assert.fail("unexpected request"));
    const upload = { data: bytes.toString("base64url"), checksum: checksumBytes(bytes), ifMatch: entry("quickCss").etag };
    for (const invalid of [
        { ...upload, ifMatch: "" },
        { ...upload, ifMatch: `W/${entry("quickCss").etag}` },
        { ...upload, data: "A".repeat(Math.ceil((256 * 1024 + 30) * 4 / 3)) }
    ]) await assert.rejects(client.putQuickCss(invalid), errorCode("invalid_request"));
    assert.deepEqual(calls, []);
});

test("does not retry a QuickCSS conflict, dispatch a stale request, or return a stale acknowledgment", async () => {
    const bytes = Buffer.concat([ciphertext, Buffer.from([1])]);
    const updated = entry("quickCss", 8, bytes);
    const upload = { data: bytes.toString("base64url"), checksum: updated.checksum, ifMatch: entry("quickCss", 7).etag };
    const conflict = fixture(() => ({ status: 412, ok: false, text: () => assert.fail("conflict body read") }));
    await assert.rejects(conflict.client.putQuickCss(upload), errorCode("version_conflict"));
    assert.equal(conflict.calls.length, 1);

    let active = true;
    let finishHash;
    const stale = fixture(() => assert.fail("stale request"), () => new Promise(resolve => { finishHash = resolve; }));
    const pending = stale.client.putQuickCss(upload, () => active);
    active = false;
    finishHash(updated.checksum);
    await assert.rejects(pending, errorCode("credential_changed"));
    assert.deepEqual(stale.calls, []);

    active = true;
    const inFlight = fixture(() => { active = false; return response(updated); });
    await assert.rejects(inFlight.client.putQuickCss(upload, () => active), errorCode("credential_changed"));
    assert.equal(inFlight.calls.length, 1);
});

test("rejects invalid ciphertext, checksum or preconditions before sending any PUT", async () => {
    const { client, calls } = fixture(() => assert.fail("unexpected request"));
    for (const ifMatch of ["", `W/${entry().etag}`, `${entry().etag}\n`, '"9007199254740991-' + checksum + '"']) {
        await assert.rejects(client.putSettings({ data, checksum, ifMatch }), errorCode("invalid_request"));
    }
    const otherChecksum = checksumBytes(new Uint8Array([0]));
    await assert.rejects(client.putSettings({ data, checksum: otherChecksum, ifMatch: "*" }), errorCode("integrity"));
    await assert.rejects(client.putSettings({ data: `${data}=`, checksum, ifMatch: "*" }), errorCode("invalid_request"));
    assert.deepEqual(calls, []);
});

test("reports optimistic conflicts without reading error bodies or retrying", async () => {
    const { client, calls } = fixture(() => ({ status: 412, ok: false, text: () => assert.fail("conflict body read") }));
    await assert.rejects(client.putSettings({ data, checksum, ifMatch: entry().etag }), errorCode("version_conflict"));
    assert.equal(calls.length, 1);
});

test("discards stale reads and prevents a credential switch during checksum verification from issuing a PUT", async () => {
    let releaseResponse, releaseHash;
    const read = fixture(() => new Promise(resolve => { releaseResponse = resolve; }));
    const pendingRead = read.client.getSettings();
    read.setCredential(null);
    releaseResponse({ status: 200, ok: true, text: () => assert.fail("stale body read") });
    await assert.rejects(pendingRead, errorCode("credential_changed"));

    const write = fixture(() => assert.fail("unexpected request"), () => new Promise(resolve => { releaseHash = resolve; }));
    const pendingWrite = write.client.putSettings({ data, checksum, ifMatch: "*" });
    write.setCredential(`mc1.${"J".repeat(42)}A`);
    releaseHash(checksum);
    await assert.rejects(pendingWrite, errorCode("credential_changed"));
    assert.equal(write.calls.length, 0);

    let active = true;
    const stopped = fixture(() => assert.fail("stopped settings session"), () => new Promise(resolve => { releaseHash = resolve; }));
    const pendingSettings = stopped.client.putSettings({ data, checksum, ifMatch: "*" }, () => active);
    active = false;
    releaseHash(checksum);
    await assert.rejects(pendingSettings, errorCode("credential_changed"));
    assert.equal(stopped.calls.length, 0);
});

test("redacts transport, digest and body errors and rejects credentials of the wrong scope", async () => {
    const transport = fixture(() => { throw Error(`upstream-private ${credential}`); });
    await assert.rejects(transport.client.getManifest(), errorCode("unavailable"));
    const digest = fixture(() => response({ entry: entry(), data }), () => { throw Error(`upstream-private ${credential}`); });
    await assert.rejects(digest.client.getSettings(), errorCode("integrity"));
    const body = fixture(() => ({ status: 200, ok: true, text: () => `upstream-private ${credential}` }));
    await assert.rejects(body.client.getManifest(), errorCode("invalid_response"));
    for (const value of ["bad-token", `mct1.${"k".repeat(43)}`, `mcc1-${"Z".repeat(43)}`, `${credential}\n`, null]) {
        body.setCredential(value);
        await assert.rejects(body.client.getManifest(), errorCode("credential_required"));
    }
    assert.equal(body.calls.length, 1);
});

test("dispatches only bodyless conditional item deletion for the selected settings or QuickCSS revision", async () => {
    let bodiesRead = 0;
    const { client, calls } = fixture(() => ({ status: 204, ok: true, text() { bodiesRead++; } }));
    for (const key of ["settings", "quickCss"]) {
        const expected = entry(key, 7);
        assert.equal(await client.deleteItem(expected, () => true), undefined);
        assert.deepEqual(calls.at(-1), {
            url: `${origin}/v1/cloud/data/${key}`,
            init: { method: "DELETE", headers: { Accept: mediaType, Authorization: `Bearer ${credential}`, "If-Match": expected.etag } }
        });
    }
    assert.equal(bodiesRead, 0);
});

test("rejects malformed, wildcard or foreign deletion metadata before dispatch", async () => {
    const expected = entry("quickCss", 4);
    const { client, calls } = fixture(() => assert.fail("unexpected request"));
    for (const value of [
        undefined, null, expected.etag,
        { ...expected, key: "account" }, { ...expected, key: "settings?redirect=1" },
        { ...expected, etag: "*" }, { ...expected, etag: `${expected.etag}\nX-Foo: bar` },
        { ...expected, etag: entry("quickCss", 5).etag },
        { ...expected, checksum: "invalid" }, { ...expected, version: 0 },
        { ...expected, size: 2_097_153 }, { ...expected, updatedAt: "different shape" }
    ]) {
        await assert.rejects(client.deleteItem(value), errorCode("invalid_request"));
    }
    assert.deepEqual(calls, []);
});

test("account deletion is fixed to the Cloud account route and its required confirmation header", async () => {
    let bodiesRead = 0;
    const { client, calls, setCredential } = fixture(() => ({ status: 204, ok: true, text() { bodiesRead++; } }));
    assert.equal(await client.deleteAccount(), undefined);
    assert.deepEqual(calls, [{
        url: `${origin}/v1/cloud/account`,
        init: {
            method: "DELETE",
            headers: { Accept: mediaType, Authorization: `Bearer ${credential}`, "X-Midnightcord-Confirm": "delete-account" }
        }
    }]);
    setCredential(`mct1.${"k".repeat(43)}`);
    await assert.rejects(client.deleteAccount(), errorCode("credential_required"));
    await assert.rejects(client.deleteItem(entry()), errorCode("credential_required"));
    assert.equal(calls.length, 1);
    assert.equal(bodiesRead, 0);
});

test("requires a 204 deletion acknowledgment without reading response bodies or retrying", async () => {
    const statuses = [
        [401, false, "unauthorized"], [403, false, "unauthorized"], [404, false, "not_found"],
        [412, false, "version_conflict"], [429, false, "rate_limited"], [500, false, "unavailable"],
        [200, true, "unavailable"], [201, true, "unavailable"], [202, true, "unavailable"],
        [204, false, "unavailable"], [205, true, "unavailable"]
    ];
    for (const [status, ok, code] of statuses) {
        let bodiesRead = 0;
        const { client, calls } = fixture(() => ({ status, ok, text() { bodiesRead++; return "upstream-private"; } }));
        await assert.rejects(client.deleteItem(entry()), errorCode(code));
        await assert.rejects(client.deleteAccount(), errorCode(code));
        assert.equal(calls.length, 2);
        assert.equal(bodiesRead, 0);
    }
    const failure = fixture(() => { throw Error(`upstream-private ${credential}`); });
    await assert.rejects(failure.client.deleteItem(entry()), errorCode("unavailable"));
    await assert.rejects(failure.client.deleteAccount(), errorCode("unavailable"));
    assert.equal(failure.calls.length, 2);
});

test("checks deletion guards on both sides of the request and ignores a replaced Cloud identity", async () => {
    const refused = fixture(() => assert.fail("stale deletion dispatched"));
    await assert.rejects(refused.client.deleteItem(entry(), () => false), errorCode("credential_changed"));
    await assert.rejects(refused.client.deleteAccount(() => false), errorCode("credential_changed"));
    assert.deepEqual(refused.calls, []);

    const noContent = { status: 204, ok: true, text() { assert.fail("stale acknowledgment body read"); } };
    let active = true;
    const switched = fixture(() => {
        active = false;
        return noContent;
    });
    await assert.rejects(switched.client.deleteItem(entry(), () => active), errorCode("credential_changed"));
    assert.equal(switched.calls.length, 1);

    let finish;
    const replaced = fixture(() => new Promise(resolve => { finish = resolve; }));
    const pending = replaced.client.deleteAccount(() => true);
    replaced.setCredential(`mc1.${"J".repeat(42)}A`);
    finish(noContent);
    await assert.rejects(pending, errorCode("credential_changed"));
    assert.equal(replaced.calls.length, 1);
});
