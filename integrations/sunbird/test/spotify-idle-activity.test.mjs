/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerSpotifyIdleActivity } from "../spotify-idle-activity.mts";

function fixture(preferences) {
    const key = "spotifyActivityWhenIdleEnabled";
    const settings = { [key]: false };
    const calls = [];
    let option;
    let unload;
    const spotify = {
        keepActivityWhenIdle() {
            assert.equal(this, spotify);
            calls.push("keep");
            return () => { calls.push("release"); };
        },
        keepPlayingInVoice() { assert.fail("This adapter only controls presence"); }
    };
    const module = registerSpotifyIdleActivity({
        spotify,
        settings: {
            define(schema) {
                option = schema[key];
                settings[key] = option.default;
                return settings;
            }
        },
        onUnload(cleanup) { unload = cleanup; }
    }, preferences);
    return {
        module, calls, option, unload,
        set(value, notify = true) {
            settings[key] = value;
            if (notify) option.onChange(value);
        }
    };
}

test("requires the published presence capability and reversible unload lifecycle", () => {
    const define = () => assert.fail("Unsupported hosts must not register the setting");
    const host = { settings: { define } };
    assert.equal(registerSpotifyIdleActivity(host), undefined);
    assert.equal(registerSpotifyIdleActivity({ ...host, spotify: { keepActivityWhenIdle() { assert.fail(); } } }), undefined);
    assert.equal(registerSpotifyIdleActivity({ ...host, spotify: { keepPlayingInVoice() { assert.fail(); } }, onUnload() { } }), undefined);
});

test("only migrates the original idle setting when explicitly enabled in the original plugin", () => {
    assert.equal(fixture().option.default, false);
    assert.equal(fixture({ enabled: true }).option.default, false);
    assert.equal(fixture({ enabled: false, keepSpotifyActivityOnIdle: true }).option.default, false);
    const imported = fixture({ enabled: true, keepSpotifyActivityOnIdle: true });
    assert.equal(imported.option.default, true);
    assert.equal(imported.option.type, "switch");
    assert.deepEqual(imported.calls, ["keep"]);
});

test("applies live changes only once, refreshes imported values, and releases on unload", () => {
    const tool = fixture();
    assert.equal(tool.module.title, "Activité Spotify en cas d’inactivité");
    assert.deepEqual(tool.calls, []);
    tool.set(true);
    tool.module.refresh();
    tool.set(true);
    assert.deepEqual(tool.calls, ["keep"]);
    tool.set(false);
    tool.set(false);
    assert.deepEqual(tool.calls, ["keep", "release"]);
    tool.set(true, false);
    assert.deepEqual(tool.calls, ["keep", "release"]);
    tool.module.refresh();
    tool.unload();
    tool.unload();
    tool.set(true);
    tool.module.refresh();
    assert.deepEqual(tool.calls, ["keep", "release", "keep", "release"]);
});
