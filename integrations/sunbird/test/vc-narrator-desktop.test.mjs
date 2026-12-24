/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { build } from "esbuild";

import { portableSettingFields } from "../portable-settings.mjs";

const user = "111111111111111111";
const other = "222222222222222222";
const guild = "333333333333333333";
const channel = "444444444444444444";
const session = "fixture-owned-voice-session";
const library = { url: "https://example.test/Midnightcord-Native-Vc-Narrator-x64.dll", sha256: "ab".repeat(32) };
const classicPreferences = {
    VcNarrator: { enabled: true },
    VcNarratorCustom: { enabled: true, announceOthersMute: true, announceOthersDeafen: true, stateChangeCooldownMs: 250 }
};

function sharedNative() {
    let active;
    let serial = 0;
    return {
        get active() { return active; },
        call(operation, value) {
            if (operation === "midnightcord_narrator_voices") return '[{"key":"abcdef0123456789","label":"Microsoft Hortense"}]';
            if (operation === "midnightcord_narrator_claim") {
                assert.ok(value === "VN2 call" || value === "VN2 preview");
                if (active) return "occupied";
                active = (++serial).toString(16).padStart(16, "0");
                return "ready:" + active;
            }
            if (operation === "midnightcord_narrator_speak_owned") {
                return value.slice(0, 17) === active + "\n" ? "spoken" : "stale";
            }
            if (operation === "midnightcord_narrator_stop_owned") return value === active ? "stopped" : "stale";
            if (operation === "midnightcord_narrator_release") {
                if (value !== active) return "stale";
                active = undefined;
                return "released";
            }
            assert.fail("Unexpected native operation " + operation);
        }
    };
}

async function desktop({ manifest = library, standalone = false, narrator = sharedNative() } = {}) {
    const { outputFiles } = await build({
        entryPoints: [standalone ? "integrations/sunbird/vc-narrator-entry.mjs" : "integrations/sunbird/desktop-suite-entry.mjs"],
        bundle: true, write: false, format: "iife", platform: "neutral", target: "es2020", mainFields: ["main"],
        define: {
            MIDNIGHTCORD_SUNBIRD_PREFERENCES: JSON.stringify(classicPreferences),
            MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY: "null",
            MIDNIGHTCORD_SUNBIRD_NATIVE_VC_NARRATOR: JSON.stringify(manifest),
            MIDNIGHTCORD_SUNBIRD_VC_NARRATOR: JSON.stringify(classicPreferences.VcNarratorCustom)
        }
    });
    const listeners = new Map();
    const accountListeners = [];
    const unloadListeners = [];
    const actions = [];
    const pages = [];
    const calls = [];
    const choices = [];
    const saved = new Map();
    const reads = [];
    let activeOwner = user;
    let schema, settings, definitions = 0;
    runInNewContext(outputFiles[0].text, {
        Uint8Array,
        phoenix: {
            platform: "windows",
            gateway: { ready: "ready", voiceStateUpdate: "voice" },
            on(name, callback) {
                if (!listeners.has(name)) listeners.set(name, []);
                listeners.get(name).push(callback);
            },
            settings: {
                define(next) {
                    schema = next;
                    definitions++;
                    settings = Object.fromEntries(Object.entries(schema).map(([key, spec]) => [key, spec.default]));
                    return settings;
                }
            },
            storage: { get: key => saved.get(key), set: (key, value) => saved.set(key, value) },
            discord: { foregroundUser: () => activeOwner },
            stores: { async sql(_query, ...args) {
                reads.push(args);
                return [{ owner: user, id: channel, guild, type: 2, name: "Salon de test" }];
            } },
            native: {
                async load(url, sha) { calls.push(["load", url, sha]); return 7; },
                call(handle, operation, value) {
                    assert.equal(handle, 7);
                    calls.push([operation, value]);
                    return narrator.call(operation, value);
                }
            },
            ui: {
                currentPlace: () => ({ currentUserId: user, channelId: channel, guildId: guild }),
                addComposerButton(options) { actions.push(options); return () => {}; },
                addMessageAction() { return () => {}; },
                openPage(options) { pages.push(options); return { close() {} }; },
                async showSheet() { assert.fail("The narrator chooses voices through its existing native dialog"); },
                copy() { assert.fail("The narrator does not access the clipboard"); },
                async choose(options) { choices.push(options); return 1; },
                toast() {}
            },
            async sleep() {},
            onAccountSwitch(listener) { accountListeners.push(listener); },
            onUnload(listener) { unloadListeners.push(listener); }
        }
    });
    assert.equal(definitions, 1);
    const dispatch = (name, value) => { for (const handle of listeners.get(name) ?? []) handle(value, true); };
    return {
        schema, settings, calls, choices, pages, saved, reads,
        ready() { dispatch("ready", { user: { id: user, username: "Sujet" }, session_id: session }); },
        voice() { dispatch("voice", {
            user_id: user, guild_id: guild, channel_id: channel, session_id: session,
            self_mute: false, self_deaf: false, mute: false, deaf: false
        }); },
        backpack() { actions.find(({ label }) => label === "Backpack").onPress({ currentUserId: user }); },
        setEnabled(value) { settings.vcNarratorEnabled = value; schema.vcNarratorEnabled.onChange(); },
        switchTo(id) { activeOwner = id; for (const listener of accountListeners) listener(id); },
        unload() { for (const listener of unloadListeners) listener(); }
    };
}

const items = fixture => fixture.pages.at(-1).sections.flatMap(section => section.buttons ?? []);
const speaks = fixture => fixture.calls.filter(([name]) => name === "midnightcord_narrator_speak_owned")
    .map(([, argument]) => JSON.parse(argument.slice(17)));

test("the pinned narrator imports announcement choices and a Classic cooldown without local activation", async () => {
    const absent = await desktop({ manifest: null });
    assert.equal(absent.schema.vcNarratorEnabled, undefined);
    absent.unload();
    const narratorFields = portableSettingFields.filter(field => field.key === "vcNarratorEnabled"
        || field.plugin === "VcNarrator" || field.plugin === "VcNarratorCustom");
    assert.deepEqual(narratorFields.map(({ plugin, option, key }) => [plugin, option, key]), [
        ["VcNarratorCustom", "announceOthersMute", "announceOthersMute"],
        ["VcNarratorCustom", "announceOthersDeafen", "announceOthersDeafen"],
        ["VcNarratorCustom", "announceOthersStream", "announceOthersStream"],
        ["VcNarratorCustom", "announceSelfStream", "announceSelfStream"],
        ["VcNarratorCustom", "stateChangeCooldownMs", "stateChangeCooldownMs"]
    ]);
    for (const standalone of [false, true]) {
        const fixture = await desktop({ standalone });
        assert.equal(fixture.schema.vcNarratorEnabled.type, "switch");
        assert.equal(fixture.settings.vcNarratorEnabled, false);
        assert.equal(fixture.settings.announceOthersMute, true);
        assert.equal(fixture.settings.announceOthersDeafen, true);
        assert.equal(fixture.settings.announceOthersStream, false);
        assert.equal(fixture.settings.announceSelfStream, false);
        const cooldown = fixture.schema.stateChangeCooldownMs;
        assert.deepEqual([cooldown.type, cooldown.writable, cooldown.min, cooldown.max, cooldown.default],
            ["number", true, 0, 10_000, 250]);
        assert.equal(fixture.settings.stateChangeCooldownMs, 250);
        fixture.ready();
        fixture.voice();
        await setImmediate();
        assert.deepEqual(fixture.calls, []);
        assert.deepEqual(fixture.reads, []);
        fixture.unload();
    }
});

test("Backpack exposes the same voice choice and preview as the native settings", async () => {
    const fixture = await desktop();
    fixture.backpack();
    const voice = items(fixture).find(({ label }) => label === fixture.schema.vcNarratorVoice.title);
    const preview = items(fixture).find(({ label }) => label === fixture.schema.vcNarratorSample.title);
    const phrase = items(fixture).find(({ label }) => label === fixture.schema.vcNarratorPreview.title);
    assert.ok(voice && preview && phrase);
    voice.onPress();
    await setImmediate();
    assert.deepEqual(fixture.calls[0], ["load", library.url, library.sha256]);
    assert.deepEqual(Array.from(fixture.choices[0].options), ["Voix Windows par défaut", "Microsoft Hortense"]);
    assert.equal(fixture.saved.get("voice:" + user), "abcdef0123456789");
    assert.equal(speaks(fixture).length, 0);
    assert.ok(!fixture.calls.some(([name]) => name === "midnightcord_narrator_stop_owned"));
    preview.onPress();
    await setImmediate();
    assert.equal(speaks(fixture)[0].voice, "abcdef0123456789");
    phrase.onPress();
    await setImmediate();
    assert.equal(fixture.choices[1].options.length, 7);
    assert.equal(speaks(fixture)[1].text, "alex a quitté l’appel");
    assert.equal(fixture.reads.length, 0);
    assert.equal(fixture.settings.vcNarratorEnabled, false);
    fixture.unload();
});

test("the catalogue toggle enables only attested voice events and revokes narration on account change", async () => {
    const fixture = await desktop();
    fixture.ready();
    fixture.schema.midnightcordPlugins.onPress();
    items(fixture).find(({ label }) => label === "Activer Narrateur vocal").onPress();
    assert.equal(fixture.settings.vcNarratorEnabled, true);
    fixture.voice();
    await setImmediate();
    assert.equal(fixture.reads[0][0], user);
    assert.match(speaks(fixture)[0].text, /rejoint l’appel/u);
    items(fixture).find(({ label }) => label === "Désactiver Narrateur vocal").onPress();
    assert.equal(fixture.settings.vcNarratorEnabled, false);
    assert.equal(fixture.calls.at(-1)[0], "midnightcord_narrator_release");
    items(fixture).find(({ label }) => label === "Activer Narrateur vocal").onPress();
    fixture.voice();
    await setImmediate();
    assert.equal(speaks(fixture).length, 2);
    fixture.switchTo(other);
    assert.equal(fixture.calls.at(-1)[0], "midnightcord_narrator_release");
    fixture.ready();
    fixture.voice();
    await setImmediate();
    assert.equal(speaks(fixture).length, 2);
    fixture.unload();
});

test("the suite and standalone share one speaker, and unloading the active owner transfers eligibility", async () => {
    const narrator = sharedNative();
    const suite = await desktop({ narrator });
    const standalone = await desktop({ narrator, standalone: true });
    for (const fixture of [suite, standalone]) {
        fixture.setEnabled(true);
        fixture.ready();
        fixture.voice();
    }
    await setImmediate();
    assert.equal(speaks(suite).length + speaks(standalone).length, 1);
    const winner = speaks(suite).length ? suite : standalone;
    const other = winner === suite ? standalone : suite;
    const first = narrator.active;
    assert.ok(first);
    other.setEnabled(false);
    assert.equal(narrator.active, first);
    assert.ok(!other.calls.some(([name]) => name === "midnightcord_narrator_release"));
    winner.unload();
    assert.equal(narrator.active, undefined);
    other.setEnabled(true);
    other.voice();
    await setImmediate();
    assert.equal(speaks(other).length, 1);
    assert.notEqual(narrator.active, first);
    assert.equal(narrator.call("midnightcord_narrator_stop_owned", first), "stale");
    assert.ok(narrator.active);
    other.unload();
    assert.equal(narrator.active, undefined);
});
