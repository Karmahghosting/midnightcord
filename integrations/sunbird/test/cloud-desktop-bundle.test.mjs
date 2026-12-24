/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";
import { strFromU8, unzipSync } from "fflate";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { localCloud } from "./local-cloud.mjs";

// Opt in to the built desktop bundle and a specific locally compiled DLL on Windows.
// Neither the synthetic Cloud key nor the protected blob is passed on the command line.
const nativeHash = process.env.MIDNIGHTCORD_TEST_CLOUD_DLL_SHA256;
const library = "dist/sunbird/native/Midnightcord-CloudEntropy-x64.dll";
const settingsPath = "/v1/cloud/data/settings";

async function packagedCoordinator() {
    const archive = await readFile("dist/sunbird/Midnightcord-Sunbird-local.zip");
    const coordinators = Object.values(unzipSync(archive, {
        filter: file => /^plugins\/Midnightcord-(?:DesktopSuite|CloudBidirectional)\.js$/.test(file.name)
    }));
    assert.equal(coordinators.length, 1, "The local package must include exactly one desktop coordinator");
    return strFromU8(coordinators[0]);
}

test("the desktop Cloud button pairs without commands and resumes a two-way merge without replaying it", { timeout: 20000 }, async t => {
    const { request, transport } = await localCloud(t);
    const sha256 = nativeHash || "ab".repeat(32);
    if (nativeHash) {
        assert.equal(process.platform, "win32");
        assert.equal(createHash("sha256").update(await readFile(library)).digest("hex"), nativeHash);
    }
    const source = nativeHash ? await packagedCoordinator() : (await build({
        entryPoints: ["integrations/sunbird/desktop-suite-entry.mjs"], bundle: true, write: false,
        format: "iife", platform: "neutral", target: "es2020", mainFields: ["main"],
        define: {
            MIDNIGHTCORD_SUNBIRD_PREFERENCES: "{}",
            MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY: JSON.stringify({ cached: true, sha256 }),
            MIDNIGHTCORD_SUNBIRD_SHARE_SETTINGS: "true"
        }
    })).outputFiles[0].text;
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
    async function publish(settings, match = "*") {
        const body = await cloudCrypto.encryptCloudPayload(key, JSON.stringify(settings));
        const response = await request(settingsPath, {
            method: "PUT", body,
            headers: {
                Authorization: authorization, "Content-Type": "application/octet-stream",
                "X-Midnightcord-Checksum": await cloudCrypto.checksumBytes(body), "If-Match": match
            }
        });
        assert.ok(response.ok, "the second device must successfully upload its encrypted settings");
        return response.json();
    }

    async function boot(pair = false) {
        const unload = [];
        const choices = pair ? ["Associer une clé existante", "Envoyer et recevoir les réglages", "Reprendre sur ce PC"] : [];
        const noop = () => () => {};
        let schema;
        const polled = Promise.withResolvers();
        const phoenix = {
            platform: "windows",
            discord: { foregroundUser: () => account },
            onAccountSwitch() {},
            onUnload(fn) { unload.push(fn); },
            sleep(ms) { if (ms === 60_000) polled.resolve(); return new Promise(() => {}); },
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
                async loadCached(hash) { assert.equal(hash, sha256); loads.push(hash); return 7; },
                call(id, name, input) {
                    calls.push(name);
                    if (id !== 7) return;
                    if (nativeHash) return execFileSync("python", ["-I", "-B", "integrations/sunbird/test/cloud-abi.py", nativeHash, name], {
                        input: input ?? "", encoding: "utf8", windowsHide: true, timeout: 5000
                    });
                    if (name === "midnightcord_cloud_protect" && input === account + ":write:" + key) return protectedKey;
                    if (name === "midnightcord_cloud_unprotect" && input === account + ":write:" + protectedKey) return key;
                    if (name === "midnightcord_cloud_nonce") return randomBytes(12).toString("hex");
                }
            },
            async fetch(url, init) {
                assert.equal(init.headers.Authorization, authorization);
                const response = await transport(url, init);
                const content = await response.text();
                if (url === "https://api.midnightcord.fr/v1/cloud/manifest" && init.method === "GET") {
                    revisions.push(JSON.parse(content).entries.find(entry => entry.key === "settings").version);
                } else {
                    assert.equal(url, "https://api.midnightcord.fr/v1/cloud/data/settings");
                    if (init.method === "PUT") writes.push(init.headers["If-Match"]);
                    else assert.equal(init.method, "GET");
                }
                return { ok: response.ok, status: response.status, text: () => content };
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
        runInNewContext(source, { phoenix, Uint8Array });
        try {
            if (pair) schema.midnightcordCloud.onPress();
            await polled.promise;
            assert.deepEqual(choices, []);
        } finally {
            for (const close of unload) close();
        }
    }

    const first = await publish(backup("metric", "webp"));
    await boot(true);
    assert.deepEqual(local, { unitConverterUnits: "metric", viewIconsFormat: "webp" });
    assert.equal(records.get(profile).mode, "write");
    assert.ok(records.get(profile).checkpoints.settings);
    assert.ok(!JSON.stringify([...records]).includes(key));
    assert.deepEqual(writes, []);

    // While the plugin is unloaded, one setting changes here and the other on a second device.
    local.viewIconsFormat = "jpg";
    const { etag: previous } = await publish(backup("imperial", "webp"), first.etag);
    applied.length = 0;
    await boot();
    assert.deepEqual(local, { unitConverterUnits: "imperial", viewIconsFormat: "jpg" });
    assert.deepEqual(applied, ["unitConverterUnits"]);
    assert.deepEqual(writes, [previous]);
    const stored = await request(settingsPath, { headers: { Authorization: authorization } });
    assert.equal(stored.status, 200);
    const merged = await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await stored.arrayBuffer()));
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
