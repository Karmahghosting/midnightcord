/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerMicLoopbackTester } from "../mic-loopback-tester.mts";

const library = { url: "https://downloads.example.invalid/native/Midnightcord-Mic-Loopback-x64.dll", sha256: "ab".repeat(32) };
const start = "midnightcord_mic_loopback_start";
const status = "midnightcord_mic_loopback_status";
const stop = "midnightcord_mic_loopback_stop";
const turn = () => new Promise(resolve => setImmediate(resolve));

function fixture({ enabled = false, accountButton = true, showSheet = true, config = library, platform = "windows" } = {}) {
    let settings, account, unload, panel, render;
    let nativeState = "playing";
    let mounts = 0;
    const configLoads = [];
    const calls = [];
    const notices = [];
    const consents = [];
    const sleeps = [];
    const switches = { micLoopbackTesterEnabled: enabled };
    const host = {
        platform,
        settings: { define(schema) { settings = schema; return switches; } },
        native: {
            load(url, digest) { return new Promise(resolve => configLoads.push({ url, digest, resolve })); },
            call(id, name, input) {
                calls.push([id, name, input]);
                if (name === start) return "72";
                if (name === status) return nativeState;
                if (name === stop) return "stopping";
                assert.fail(name);
            }
        },
        ui: {
            choose(options) { return new Promise(resolve => consents.push({ surface: "choose", options, resolve })); },
            ...(showSheet && {
                showSheet(options) { return new Promise(resolve => consents.push({ surface: "sheet", options, resolve })); }
            }),
            toast(text) { notices.push(text); },
            ...(accountButton && {
                addAccountButton(options) {
                    panel = options.onPress;
                    render = options;
                    mounts++;
                    return Object.assign(() => { panel = undefined; }, { update(patch) { render = patch; } });
                }
            })
        },
        sleep(ms) { return new Promise(resolve => sleeps.push({ ms, resolve })); },
        onAccountSwitch(fn) { account = fn; },
        onUnload(fn) { unload = fn; }
    };
    const module = registerMicLoopbackTester(host, config, { enabled });
    return {
        module, configLoads, calls, consents, notices, sleeps,
        get mounts() { return mounts; },
        get label() { return render?.label; },
        get button() { return panel; },
        setEnabled(value) { switches.micLoopbackTesterEnabled = value; settings.micLoopbackTesterEnabled.onChange(); },
        pressSettings() { settings.micLoopbackTesterToggle.onPress(); },
        status(value) { nativeState = value; },
        switchAccount() { account("123456789012345679"); },
        unload() { unload(); }
    };
}

test("requires a settings enable and a native confirmation before opening the audio library", async () => {
    const f = fixture();
    assert.equal(f.module.title, "MicLoopbackTester");
    f.pressSettings();
    assert.equal(f.configLoads.length, 0);
    assert.equal(f.consents.length, 0);
    f.setEnabled(true);
    assert.equal(f.mounts, 1);
    f.button();
    assert.equal(f.configLoads.length, 0);
    assert.deepEqual(f.calls, []);
    assert.equal(f.consents[0].surface, "sheet");
    assert.match(f.consents[0].options.text, /microphone jusqu’à dix secondes/);
    assert.match(f.consents[0].options.options[0], /Écouter le micro.*dix secondes/);
    f.consents[0].resolve(1);
    await turn();
    assert.equal(f.configLoads.length, 0);
    assert.match(f.label, /Test du microphone/);
});

test("the native settings fallback discloses microphone use and duration in the action label", async () => {
    const f = fixture({ enabled: true, accountButton: false, showSheet: false });
    f.pressSettings();
    assert.equal(f.consents[0].surface, "choose");
    assert.match(f.consents[0].options.message, /microphone jusqu’à dix secondes/);
    assert.match(f.consents[0].options.options[0], /Écouter le micro.*dix secondes/);
    f.consents[0].resolve(1);
    await turn();
    assert.deepEqual(f.calls, []);
});

test("starts once from the account button and cancels the exact worker on a second click", async () => {
    const f = fixture({ enabled: true });
    f.button();
    f.consents[0].resolve(0);
    await turn();
    assert.deepEqual(f.configLoads.map(({ url, digest }) => [url, digest]), [[library.url, library.sha256]]);
    f.configLoads[0].resolve(8);
    await turn();
    assert.deepEqual(f.calls, [[8, start, "listen"], [8, status, "72"]]);
    assert.equal(f.sleeps[0].ms, 200);
    assert.match(f.label, /Arrêter/);
    f.button();
    assert.deepEqual(f.calls.at(-1), [8, stop, "72"]);
    f.sleeps[0].resolve();
    await turn();
    assert.equal(f.calls.length, 3);
    assert.match(f.label, /Test du microphone/);
});

test("account switches and unloads safely revoke pending confirmations or loading", async () => {
    const f = fixture({ enabled: true, accountButton: false });
    f.pressSettings();
    f.switchAccount();
    f.consents[0].resolve(0);
    await turn();
    assert.equal(f.configLoads.length, 0);
    f.pressSettings();
    f.consents[1].resolve(0);
    await turn();
    assert.equal(f.configLoads.length, 1);
    f.unload();
    f.configLoads[0].resolve(8);
    await turn();
    assert.deepEqual(f.calls, []);
});

test("stops playback on a switch, reports native ending locally, and leaves no running callback", async () => {
    const f = fixture({ enabled: true });
    f.button();
    f.consents[0].resolve(0);
    await turn();
    f.configLoads[0].resolve(8);
    await turn();
    f.switchAccount();
    assert.deepEqual(f.calls.at(-1), [8, stop, "72"]);
    f.sleeps[0].resolve();
    f.button();
    f.consents[1].resolve(0);
    await turn();
    f.status("stopped");
    f.sleeps[1].resolve();
    await turn();
    assert.equal(f.configLoads.length, 1);
    assert.equal(f.notices.length, 0);
    f.setEnabled(false);
    assert.equal(f.button, undefined);
});

test("is available for the Windows x64 signed artifact only", () => {
    for (const options of [
        { platform: "linux", enabled: true },
        { config: { ...library, url: "https://example.invalid/another.dll" }, enabled: true },
        { config: { ...library, sha256: "x".repeat(64) }, enabled: true }
    ]) {
        const f = fixture(options);
        assert.equal(f.module, undefined);
        assert.equal(f.mounts, 0);
        assert.deepEqual(f.calls, []);
    }
});

test("turning the module off stops an active test and removes the account button", async () => {
    const f = fixture({ enabled: true });
    f.pressSettings();
    f.consents[0].resolve(0);
    await turn();
    f.configLoads[0].resolve(8);
    await turn();
    f.setEnabled(false);
    assert.deepEqual(f.calls, [[8, start, "listen"], [8, status, "72"], [8, stop, "72"]]);
    assert.equal(f.button, undefined);
    f.sleeps[0].resolve();
    await turn();
    assert.equal(f.calls.length, 3);
});
