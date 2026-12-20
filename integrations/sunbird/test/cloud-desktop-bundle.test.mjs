/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";

test("the desktop Cloud button pairs without commands and resumes a two-way merge without replaying it", async () => {
    const sha256 = "ab".repeat(32);
    const { outputFiles } = await build({
        entryPoints: ["integrations/sunbird/desktop-suite-entry.mjs"], bundle: true, write: false,
        format: "iife", platform: "neutral", target: "es2020", mainFields: ["main"],
        define: {
            MIDNIGHTCORD_SUNBIRD_PREFERENCES: "{}",
            MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY: JSON.stringify({ cached: true, sha256 }),
            MIDNIGHTCORD_SUNBIRD_SHARE_SETTINGS: "true"
        }
    });
    const account = "123456789012345678";
    const key = cloudCrypto.createCloudKey();
    const authorization = "Bearer " + await cloudCrypto.deriveCloudAuthorization(key);
    const protectedKey = "cd".repeat(32);
    const profile = "cloudDirectProfile.v1." + account;
    const records = new Map([["cloudOnboarding.v1", "handled"]]);
    const local = { unitConverterUnits: "imperial", viewIconsFormat: "png" };
    const loads = [], calls = [], revisions = [], writes = [], applied = [], prompts = [];
    const backup = (myUnits, format) => ({ settings: { plugins: {
        UnitConverter: { myUnits }, ViewIcons: { format }, ClassicOnly: { enabled: true }
    } } });
    let remote;
    function publish(bytes, version) {
        const checksum = createHash("sha256").update(bytes).digest("base64url");
        const entry = {
            key: "settings", version, checksum, size: bytes.length, etag: '"' + version + '-' + checksum + '"',
            updatedAt: "2026-12-13T10:00:00.000Z"
        };
        remote = { entry, data: Buffer.from(bytes).toString("base64url") };
    }

    async function boot(pair = false) {
        const unload = [];
        const choices = pair ? ["Associer une clé existante", "Envoyer et recevoir les réglages", "Reprendre sur ce PC"] : [];
        const noop = () => () => {};
        let schema;
        let polled = false;
        const phoenix = {
            platform: "windows",
            discord: { foregroundUser: () => account },
            onAccountSwitch() {},
            onUnload(fn) { unload.push(fn); },
            sleep(ms) { if (ms === 60_000) polled = true; return new Promise(() => {}); },
            storage: {
                get: name => records.get(name), set: (name, value) => records.set(name, structuredClone(value)),
                keys: () => [...records.keys()], delete: name => records.delete(name)
            },
            settings: { define(spec) {
                schema = spec;
                const values = Object.fromEntries(Object.entries(spec).map(([name, field]) => [name, field.default]));
                for (const name of Object.keys(local)) {
                    assert.equal(spec[name].type, "select");
                    Object.defineProperty(values, name, {
                        get: () => local[name],
                        set(value) { local[name] = value; applied.push(name); }
                    });
                }
                return values;
            } },
            native: {
                async loadCached(hash) { loads.push(hash); return 7; },
                call(id, name, input) {
                    calls.push(name);
                    if (id !== 7) return;
                    if (name === "midnightcord_cloud_protect" && input === account + ":write:" + key) return protectedKey;
                    if (name === "midnightcord_cloud_unprotect" && input === account + ":write:" + protectedKey) return key;
                    if (name === "midnightcord_cloud_nonce") return randomBytes(12).toString("hex");
                }
            },
            async fetch(url, init) {
                assert.equal(init.headers.Authorization, authorization);
                let body;
                if (url === "https://api.midnightcord.fr/v1/cloud/manifest" && init.method === "GET") {
                    revisions.push(remote.entry.version);
                    body = { schema: 1, entries: [remote.entry] };
                } else {
                    assert.equal(url, "https://api.midnightcord.fr/v1/cloud/data/settings");
                    if (init.method === "PUT") {
                        writes.push(init.headers["If-Match"]);
                        publish(Buffer.from(JSON.parse(init.body).data, "base64url"), remote.entry.version + 1);
                        body = remote.entry;
                    } else {
                        assert.equal(init.method, "GET");
                        body = remote;
                    }
                }
                return { ok: true, status: 200, text: () => JSON.stringify(body) };
            },
            ui: {
                addComposerButton: noop, addMessageAction: noop, openPage: noop, toast() {}, copy() {},
                async chooseLocalFile() { return Buffer.from(key); },
                async showSheet(sheet) {
                    prompts.push(sheet.title);
                    return sheet.options.indexOf(choices.shift());
                }
            }
        };
        runInNewContext(outputFiles[0].text, { phoenix, Uint8Array });
        try {
            if (pair) schema.midnightcordCloud.onPress();
            await setImmediate();
            assert.ok(polled, "the first synchronization must finish and schedule the next poll");
            assert.deepEqual(choices, []);
        } finally {
            for (const close of unload) close();
        }
    }

    publish(await cloudCrypto.encryptCloudPayload(key, JSON.stringify(backup("metric", "webp"))), 1);
    await boot(true);
    assert.deepEqual(local, { unitConverterUnits: "metric", viewIconsFormat: "webp" });
    assert.equal(records.get(profile).mode, "write");
    assert.ok(records.get(profile).checkpoints.settings);
    assert.ok(!JSON.stringify([...records]).includes(key));
    assert.deepEqual(writes, []);

    // While the plugin is unloaded, one setting changes here and the other on a second device.
    local.viewIconsFormat = "jpg";
    publish(await cloudCrypto.encryptCloudPayload(key, JSON.stringify(backup("imperial", "webp"))), 2);
    const previous = remote.entry.etag;
    applied.length = 0;
    await boot();
    assert.deepEqual(local, { unitConverterUnits: "imperial", viewIconsFormat: "jpg" });
    assert.deepEqual(applied, ["unitConverterUnits"]);
    assert.deepEqual(writes, [previous]);
    const merged = await cloudCrypto.decryptCloudPayload(key, Buffer.from(remote.data, "base64url"));
    assert.deepEqual(JSON.parse(merged), backup("imperial", "jpg"));

    applied.length = 0;
    await boot();
    assert.deepEqual(applied, []);
    assert.deepEqual(revisions, [1, 2, 3]);
    assert.deepEqual(writes, [previous]);
    assert.equal(prompts.length, 3);
    assert.deepEqual(loads, [sha256, sha256, sha256]);
    assert.deepEqual(calls, ["midnightcord_cloud_protect", "midnightcord_cloud_unprotect", "midnightcord_cloud_nonce", "midnightcord_cloud_unprotect"]);
});
