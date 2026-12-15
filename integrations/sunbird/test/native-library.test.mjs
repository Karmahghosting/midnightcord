/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createSunbirdNativeCloud } from "../cloud-native-entropy.mts";
import { bindNativeLibrary } from "../native-library.mts";

const sha256 = "0123456789abcdef".repeat(4);
const remoteUrl = "https://fixtures.invalid/native/Midnightcord-CloudEntropy-x64.dll";

test("binds a cached DLL by hash without reading the remote loader or validating a URL", async () => {
    const calls = [];
    const native = {
        get load() { assert.fail("Cached loading must not look up the remote loader"); },
        async loadCached(...args) {
            assert.equal(this, native);
            calls.push(args);
            return 7;
        }
    };
    const load = bindNativeLibrary(native, { cached: true, sha256 }, () => assert.fail("No URL to validate"));
    assert.deepEqual(calls, []);
    assert.equal(await load(), 7);
    assert.deepEqual(calls, [[sha256]]);
});

test("binds a remote DLL only after its original URL guard has accepted the URL", async () => {
    const calls = [];
    const native = {
        async load(...args) {
            assert.equal(this, native);
            calls.push(args);
            return 3;
        },
        get loadCached() { assert.fail("Remote loading must not look up the cache loader"); }
    };
    const library = { url: remoteUrl, sha256 };
    const allow = candidate => candidate === remoteUrl;
    assert.equal(bindNativeLibrary(native, { ...library, url: remoteUrl + "?changed=1" }, allow), undefined);
    const load = bindNativeLibrary(native, library, allow);
    assert.deepEqual(calls, []);
    assert.equal(await load(), 3);
    assert.deepEqual(calls, [[remoteUrl, sha256]]);
});

test("refuses ambiguous or unverified descriptors and never replaces an unavailable cache loader with a download", () => {
    const native = { load() { assert.fail("No remote request is authorized"); } };
    const allow = () => assert.fail("Invalid descriptors must not reach the URL guard");
    for (const descriptor of [
        { cached: true, sha256 }, { cached: true, url: remoteUrl, sha256 }, { cached: false, url: remoteUrl, sha256 },
        { cached: true, sha256: "a".repeat(63) }, { cached: true, sha256: sha256 + "\n" },
        { url: remoteUrl, sha256: sha256.toUpperCase() }, { sha256 }, null, undefined
    ]) assert.equal(bindNativeLibrary(native, descriptor, allow), undefined);
});

test("an opted-in Cloud library retries by cache hash after an unavailable or invalid library", async () => {
    const calls = [];
    const missing = new Error("Missing fixture DLL");
    let attempt = 0;
    const native = {
        load() { assert.fail("A failed local Cloud load must not download a DLL"); },
        async loadCached(hash) {
            calls.push(["cached", hash]);
            attempt++;
            if (attempt === 1) throw missing;
            return attempt === 2 ? -1 : 42;
        },
        call(id, name) {
            calls.push(["call", id, name]);
            return "1";
        }
    };
    const cloud = createSunbirdNativeCloud(native, { cached: true, sha256 });
    assert.ok(cloud);
    assert.deepEqual(calls, []);
    assert.equal(await cloud.supportsQuickCssOnly(), false);
    assert.equal(await cloud.supportsQuickCssOnly(), false);
    assert.equal(await cloud.supportsQuickCssOnly(), true);
    assert.equal(await cloud.supportsQuickCssOnly(), true);
    assert.deepEqual(calls, [
        ["cached", sha256], ["cached", sha256], ["cached", sha256],
        ["call", 42, "midnightcord_cloud_supports_quickcss_only"], ["call", 42, "midnightcord_cloud_supports_quickcss_only"]
    ]);
});
