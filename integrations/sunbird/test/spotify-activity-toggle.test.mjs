/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerSpotifyActivityToggle } from "../spotify-activity-toggle.mts";

const owner = "123456789012345678";
const other = "223456789012345678";
const verify = "Vérifier mon activité Spotify";
const hide = "Masquer mon activité Spotify";
const show = "Afficher mon activité Spotify";

function fixture(defaults = { enabled: true }, { panel = true } = {}) {
    const accounts = new Map([[owner, true], [other, false]]);
    const settings = {}, reads = [], writes = [], buttons = [], notices = [], choices = [], hooks = [];
    const state = { user: owner, foreground: owner, answer: 0 };
    let schema, switched, unload;
    const plugin = registerSpotifyActivityToggle({
        settings: {
            define(spec) {
                schema = spec;
                for (const [key, field] of Object.entries(spec)) if (field.type === "switch") settings[key] = field.default;
                return settings;
            }
        },
        discord: {
            foregroundUser: () => state.foreground,
            async getSpotifyActivityForForeground(id) {
                reads.push(id);
                const visible = accounts.get(id);
                if (state.readGate) await state.readGate;
                return visible;
            },
            async setSpotifyActivityForForeground(id, expected, visible) {
                writes.push([id, expected, visible]);
                if (state.writeGate) await state.writeGate;
                if (state.error || id !== state.foreground || accounts.get(id) !== expected) throw new Error("refused");
                if (!state.unchanged) accounts.set(id, visible);
                return accounts.get(id);
            }
        },
        ui: {
            currentPlace: () => ({ currentUserId: state.user }),
            ...(panel && { addAccountButton(spec) {
                const button = { ...spec, removed: false };
                buttons.push(button);
                return Object.assign(() => { button.removed = true; }, {
                    update(patch) { Object.assign(button, patch); }
                });
            } }),
            async choose(options) { choices.push(options); return state.answer; },
            toast: text => notices.push(text)
        },
        gateway: { ready: "READY" },
        hook(signal, handler) { hooks.push([signal, handler]); },
        onAccountSwitch(fn) { switched = fn; },
        onUnload(fn) { unload = fn; }
    }, defaults);
    return {
        accounts, settings, state, reads, writes, buttons, notices, choices, schema, plugin, unload, hooks,
        button: () => buttons.at(-1),
        switchTo(id) { state.foreground = state.user = id; switched(id); },
        set(key, enabled) { settings[key] = enabled; schema[key].onChange(); },
        async press(context) { buttons.at(-1).onPress(context); await setImmediate(); }
    };
}

test("disabled by default, activation and button preferences never alter the account", async () => {
    const f = fixture({});
    assert.equal(f.plugin.title, "SpotifyActivityToggle");
    f.plugin.refresh();
    f.schema.spotifyActivityToggleManage.onPress();
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.buttons, []);
    f.set("spotifyActivityToggleEnabled", true);
    f.plugin.refresh();
    assert.equal(f.button().label, verify);
    await setImmediate();
    assert.equal(f.button().label, hide);
    assert.equal(f.buttons.length, 1);
    f.set("spotifyActivityToggleShowAccountButton", false);
    assert.ok(f.button().removed);
    f.set("spotifyActivityToggleEnabled", false);
    f.plugin.buttons[0].onPress();
    await f.press();
    assert.deepEqual(f.reads, [owner]);
    assert.deepEqual(f.writes, []);
});

test("the bundle can replace initial defaults with stored settings before its first refresh", async () => {
    const f = fixture();
    f.settings.spotifyActivityToggleEnabled = false;
    f.plugin.refresh();
    assert.ok(f.button().removed);
    f.settings.spotifyActivityToggleEnabled = true;
    f.settings.spotifyActivityToggleShowAccountButton = false;
    f.plugin.refresh();
    assert.equal(f.buttons.length, 1);
    f.settings.spotifyActivityToggleShowAccountButton = true;
    f.plugin.refresh();
    await setImmediate();
    assert.equal(f.buttons.length, 2);
    assert.equal(f.button().label, hide);
    assert.deepEqual(f.writes, []);
});

test("panel toggles only the foreground account, including a confirmed false response", async () => {
    const f = fixture();
    await setImmediate();
    const before = f.button().icon;
    await f.press({ currentUserId: owner });
    assert.equal(f.accounts.get(owner), false);
    assert.equal(f.button().label, show);
    assert.notEqual(f.button().icon, before);
    await f.press();
    assert.equal(f.button().label, hide);
    assert.deepEqual(f.writes, [[owner, true, false], [owner, false, true]]);
    assert.deepEqual(f.notices, ["Activité Spotify masquée.", "Activité Spotify affichée."]);
    assert.deepEqual(f.choices, []);
    assert.deepEqual(f.settings, { spotifyActivityToggleEnabled: true, spotifyActivityToggleShowAccountButton: true });
    const first = f.button();
    f.switchTo(other);
    await setImmediate();
    assert.ok(first.removed);
    first.onPress();
    await f.press({ currentUserId: owner });
    f.state.foreground = owner;
    await f.press();
    assert.equal(f.writes.length, 2);
    f.state.foreground = other;
    await f.press();
    assert.deepEqual(f.writes.at(-1), [other, false, true]);
});

test("the button refreshes stale or unknown state without reversing an external change", async () => {
    const f = fixture();
    await setImmediate();
    f.accounts.set(owner, false);
    await f.press();
    assert.equal(f.button().label, show);
    f.accounts.delete(owner);
    await f.press();
    assert.equal(f.button().label, verify);
    f.accounts.set(owner, true);
    await f.press();
    assert.equal(f.button().label, hide);
    assert.deepEqual(f.writes, []);
});

test("settings and Backpack require an explicit choice, including without panel support", async () => {
    for (const panel of [true, false]) {
        const f = fixture({ enabled: true, location: panel ? "TOOLBOX" : "PANEL" }, { panel });
        assert.deepEqual(f.buttons, []);
        f.schema.spotifyActivityToggleManage.onPress();
        await setImmediate();
        assert.deepEqual(f.choices[0].options, ["Annuler", hide]);
        assert.deepEqual(f.writes, []);
        f.state.answer = 1;
        f.plugin.buttons[0].onPress();
        await setImmediate();
        assert.deepEqual(f.writes, [[owner, true, false]]);
        f.schema.spotifyActivityToggleManage.onPress();
        await setImmediate();
        assert.deepEqual(f.choices.at(-1).options, ["Annuler", show]);
        assert.deepEqual(f.writes.at(-1), [owner, false, true]);
    }
});

test("pending reads and confirmation cannot toggle a newly selected account or survive teardown", async () => {
    const f = fixture();
    await setImmediate();
    const read = Promise.withResolvers();
    f.state.readGate = read.promise;
    f.button().onPress();
    f.state.readGate = undefined;
    f.switchTo(other);
    read.resolve();
    await setImmediate();
    assert.equal(f.button().label, show);
    const answer = Promise.withResolvers();
    f.state.answer = answer.promise;
    f.plugin.buttons[0].onPress();
    await setImmediate();
    f.switchTo(owner);
    answer.resolve(1);
    await setImmediate();
    const final = Promise.withResolvers();
    f.state.answer = final.promise;
    f.schema.spotifyActivityToggleManage.onPress();
    await setImmediate();
    f.unload();
    final.resolve(1);
    await f.press();
    assert.ok(f.button().removed);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.notices, []);
});

test("double clicks and re-mounts cannot issue parallel writes for one account", async () => {
    const f = fixture();
    await setImmediate();
    const gate = Promise.withResolvers();
    f.state.writeGate = gate.promise;
    await f.press();
    await f.press();
    f.switchTo(other);
    await setImmediate();
    assert.equal(f.button().label, show);
    f.switchTo(owner);
    await f.press();
    gate.resolve();
    await setImmediate();
    assert.deepEqual(f.writes, [[owner, true, false]]);
    assert.deepEqual(f.notices, []);
    assert.equal(f.button().label, show);
});

test("refusal or rejection is not retried or announced as a successful write", async () => {
    for (const flag of ["unchanged", "error"]) {
        const f = fixture();
        f.state[flag] = true;
        await setImmediate();
        await f.press();
        assert.deepEqual(f.writes, [[owner, true, false]]);
        assert.equal(f.accounts.get(owner), true);
        assert.equal(f.button().label, flag === "error" ? verify : hide);
        assert.match(f.notices[0], /Impossible|pas confirmé/u);
    }
});

test("no registration on an older SDK", () => {
    assert.equal(registerSpotifyActivityToggle({ discord: {} }), undefined);
});

test("READY of the active account re-reads the visibility once, other accounts are ignored", async () => {
    const f = fixture();
    f.plugin.refresh();
    await setImmediate();
    assert.equal(f.reads.length, 1);
    const [[signal, handler]] = f.hooks;
    assert.equal(signal, "READY");
    handler.after({ user: { id: other } }, true);
    handler.after({ user: { id: owner } }, false);
    await setImmediate();
    assert.equal(f.reads.length, 1);
    f.accounts.set(owner, false);
    handler.after({ user: { id: owner } }, true);
    await setImmediate();
    assert.deepEqual(f.reads, [owner, owner]);
    assert.equal(f.button().label, show);
    let release;
    f.state.readGate = new Promise(resolve => { release = resolve; });
    handler.after({ user: { id: owner } }, true);
    handler.after({ user: { id: owner } }, true);
    f.state.readGate = undefined;
    release();
    await setImmediate();
    await setImmediate();
    assert.equal(f.reads.length, 4);
});
