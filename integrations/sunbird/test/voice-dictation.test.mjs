/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerVoiceDictation } from "../voice-dictation.mts";

const library = { url: "https://downloads.example.invalid/native/Midnightcord-Voice-Dictation-x64.dll", sha256: "ab".repeat(32) };
const accountId = "123456789012345678";
const channelId = "223456789012345678";
const guildId = "323456789012345678";
const turn = () => new Promise(resolve => setImmediate(resolve));

function fixture({ enabled = false, composer = true, config = library, platform = "windows" } = {}) {
    const calls = [];
    const sheets = [];
    const copies = [];
    const writes = [];
    const notices = [];
    const waits = [];
    const loads = [];
    const state = { voiceDictationEnabled: enabled, voiceDictationLanguage: "fr-FR" };
    let response = "playing";
    let place = { currentUserId: accountId, channelId, guildId };
    let schema, button, visual, account, unload;
    const module = registerVoiceDictation({
        platform,
        settings: { define(settings) { schema = settings; return state; } },
        native: {
            load(url, digest) { loads.push({ url, digest }); return Promise.resolve(7); },
            call(id, symbol, input) {
                const action = symbol.slice("midnightcord_dictation_".length);
                assert.equal(symbol, `midnightcord_dictation_${action}`);
                calls.push([id, action, input]);
                if (action === "start") return "52";
                if (action === "poll") return response;
                if (action === "finish") return "finishing";
                if (action === "cancel") return "cancelled";
                assert.fail(symbol);
            }
        },
        ui: {
            showSheet(options) { return new Promise(resolve => sheets.push({ ...options, resolve })); },
            copy(text) { copies.push(text); },
            toast(text) { notices.push(text); },
            ...(composer && {
                currentPlace: () => place,
                addComposerButton(options) {
                    button = options;
                    return Object.assign(() => { button = undefined; }, { update(options) { visual = options; } });
                },
                async insertComposerForForeground(options) { writes.push(options); return true; }
            })
        },
        sleep(ms) { return new Promise(resolve => waits.push({ ms, resolve })); },
        onAccountSwitch(fn) { account = fn; },
        onUnload(fn) { unload = fn; }
    }, config, { enabled, language: "fr-FR" });
    return {
        module, calls, loads, sheets, copies, writes, notices, waits,
        get schema() { return schema; },
        get button() { return button; },
        get visual() { return visual; },
        setEnabled(value) { state.voiceDictationEnabled = value; schema.voiceDictationEnabled.onChange(); },
        pressSettings() { schema.voiceDictationToggle.onPress(); },
        changeResponse(value) { response = value; },
        changePlace(value) { place = value; },
        switchAccount() { account("123456789012345679"); },
        unload() { unload(); }
    };
}

test("requires native settings enablement and explicit microphone consent before loading", async () => {
    const f = fixture();
    assert.equal(f.module.title, "VoiceDictation");
    assert.equal(f.schema.voiceDictationLanguage.default, "fr");
    f.pressSettings();
    assert.equal(f.button, undefined);
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.loads, []);
    f.setEnabled(true);
    assert.equal(f.button.backpackId, "voice-dictation");
    f.button.onPress();
    f.button.onPress();
    assert.equal(f.sheets.length, 1);
    assert.match(f.sheets[0].text, /microphone par défaut jusqu’à dix secondes/);
    assert.deepEqual(f.calls, []);
    f.sheets[0].resolve(1);
    await turn();
    assert.deepEqual(f.loads, []);
    assert.deepEqual(f.calls, []);
});

test("ends the recording on a second click and inserts the preview into the exact foreground draft on request", async () => {
    const f = fixture({ enabled: true });
    f.button.onPress();
    f.sheets[0].resolve(0);
    await turn();
    assert.deepEqual(f.loads, [{ url: library.url, digest: library.sha256 }]);
    assert.deepEqual(f.calls, [[7, "start", "fr"], [7, "poll", "52"]]);
    assert.equal(f.waits[0].ms, 200);
    assert.equal(f.visual.label, "Terminer la dictée");
    f.button.onPress();
    assert.deepEqual(f.calls.at(-1), [7, "finish", "52"]);
    f.changeResponse("text:Bonjour !");
    f.waits[0].resolve();
    await turn();
    assert.equal(f.sheets[1].text, "Bonjour !");
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.copies, []);
    f.sheets[1].resolve(0);
    await turn();
    assert.deepEqual(f.writes, [{ accountId, channelId, text: "Bonjour ! " }]);
    assert.deepEqual(f.copies, []);
    assert.deepEqual(f.calls.at(-1), [7, "poll", "52"]);
});

test("cancels the worker on channel change and ignores a confirmed preview after account switch", async () => {
    const f = fixture({ enabled: true });
    f.pressSettings();
    f.sheets[0].resolve(0);
    await turn();
    f.changePlace({ currentUserId: accountId, channelId: "223456789012345679", guildId });
    f.changeResponse("text:À garder privé");
    f.waits[0].resolve();
    await turn();
    assert.deepEqual(f.calls.at(-1), [7, "cancel", "52"]);
    assert.equal(f.sheets.length, 1);
    f.pressSettings();
    f.sheets[1].resolve(0);
    await turn();
    assert.equal(f.sheets[2].text, "À garder privé");
    f.switchAccount();
    f.sheets[2].resolve(0);
    await turn();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.copies, []);
});

test("offers only explicit copy of the preview on a host without a foreground composer", async () => {
    const f = fixture({ enabled: true, composer: false });
    f.changeResponse("text:Résultat local");
    f.pressSettings();
    f.sheets[0].resolve(0);
    await turn();
    assert.deepEqual(f.sheets[1].options, ["Copier", "Fermer"]);
    assert.deepEqual(f.copies, []);
    f.sheets[1].resolve(0);
    await turn();
    assert.deepEqual(f.copies, ["Résultat local"]);
    assert.deepEqual(f.writes, []);
});

test("discloses missing recognizers and invalidates capture on unload", async () => {
    const f = fixture({ enabled: true });
    f.changeResponse("no-recognizer");
    f.pressSettings();
    f.sheets[0].resolve(0);
    await turn();
    assert.match(f.notices[0], /moteur de reconnaissance Windows installé/);
    f.changeResponse("playing");
    f.button.onPress();
    f.sheets[1].resolve(0);
    await turn();
    f.unload();
    f.waits[0].resolve();
    await turn();
    assert.equal(f.button, undefined);
    assert.deepEqual(f.calls.at(-1), [7, "cancel", "52"]);
    assert.equal(f.sheets.length, 2);
});

test("keeps VoiceDictation unavailable on an unsupported platform or with an unpinned library", () => {
    assert.equal(fixture({ enabled: true, platform: "linux" }).module, undefined);
    assert.equal(fixture({ enabled: true, config: { ...library, sha256: "1" } }).module, undefined);
    assert.equal(fixture({ enabled: true, config: { ...library, url: "https://example.invalid/another.dll" } }).module, undefined);
});
