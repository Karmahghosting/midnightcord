/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerAvatarViewer } from "../avatar-viewer.mts";

function fixture() {
    let setting;
    let unload;
    const calls = [];
    const settings = { viewIconsNativeViewerEnabled: false };
    const host = {
        ui: {
            unlockAvatarViewer() {
                calls.push("enable");
                return () => { calls.push("release"); };
            }
        },
        settings: {
            define({ viewIconsNativeViewerEnabled }) {
                setting = viewIconsNativeViewerEnabled;
                settings.viewIconsNativeViewerEnabled = setting.default;
                return settings;
            }
        },
        onUnload: cleanup => { unload = cleanup; }
    };
    return { host, calls, settings, change: () => setting.onChange(), unload: () => unload() };
}

test("enables the native viewer only on opt-in and releases its own handle", () => {
    const { host, calls, settings, change, unload } = fixture();
    const module = registerAvatarViewer(host);
    module.refresh();
    assert.deepEqual(calls, []);
    settings.viewIconsNativeViewerEnabled = true;
    change();
    change();
    assert.deepEqual(calls, ["enable"]);
    settings.viewIconsNativeViewerEnabled = false;
    change();
    change();
    assert.deepEqual(calls, ["enable", "release"]);
    settings.viewIconsNativeViewerEnabled = true;
    change();
    unload();
    module.refresh();
    assert.deepEqual(calls, ["enable", "release", "enable", "release"]);
});

test("defers restored preferences until settings are initialized and retries recoverable host failures", () => {
    const { host, calls, settings, change, unload } = fixture();
    let attempts = 0;
    let releases = 0;
    host.ui.unlockAvatarViewer = () => {
        attempts++;
        if (attempts === 1) throw new Error("Unavailable on this test build");
        calls.push("enable");
        return () => {
            releases++;
            if (releases === 1) throw new Error("Fixture release failure");
            calls.push("release");
        };
    };
    const module = registerAvatarViewer(host, { enabled: true });
    assert.equal(attempts, 0);
    assert.doesNotThrow(() => module.refresh());
    assert.deepEqual(calls, []);
    module.refresh();
    assert.deepEqual(calls, ["enable"]);
    settings.viewIconsNativeViewerEnabled = false;
    assert.doesNotThrow(change);
    assert.deepEqual(calls, ["enable"]);
    unload();
    assert.deepEqual(calls, ["enable", "release"]);
});

test("skips hosts without the public viewer action or an unload callback", () => {
    const { host } = fixture();
    host.settings.define = assert.fail;
    assert.equal(registerAvatarViewer({ ...host, ui: {} }), undefined);
    assert.equal(registerAvatarViewer({ ...host, onUnload: undefined }), undefined);
});
