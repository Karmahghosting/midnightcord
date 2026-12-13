/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerDynamicIslande } from "../dynamic-islande.mts";
import { portableSettingFields } from "../portable-settings.mjs";
import { registerPrivacyShield } from "../privacy-shield.mts";

const owner = "123456789012345678";
const other = "223456789012345678";
const channel = "323456789012345678";
const start = Date.parse("2026-12-13T21:15:00Z");

function fixture(defaults, configure = () => {}) {
    let active = owner;
    let now = start;
    const panels = [], sleepers = [], switches = [], unloads = [], shown = [];
    const hooks = new Map(), definitions = {}, settings = {};
    const host = {
        platform: "windows",
        settings: { define(schema) {
            Object.assign(definitions, schema);
            for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ currentUserId: active }),
            addUserPanel(spec) {
                const panel = { spec, open: true };
                panels.push(panel);
                return Object.assign(() => { panel.open = false; }, { update(next) { panel.spec = next; } });
            },
            notify(spec) { shown.push(spec); return () => {}; }
        },
        gateway: { voiceStateUpdate: "voice", voiceStateUpdateBatch: "batch", ready: "ready" },
        hook(signal, handler) { hooks.set(signal, handler); },
        onAccountSwitch(fn) { switches.push(fn); },
        onUnload(fn) { unloads.push(fn); },
        sleep(ms) { return new Promise(resolve => sleepers.push({ resolve, at: now + ms })); }
    };
    configure(host);
    const island = registerDynamicIslande(host, defaults, () => now);
    const currentPanel = () => panels.findLast(panel => panel.open)?.spec;
    return {
        host, island, definitions, shown, currentPanel,
        set(key, state) { settings[key] = state; definitions[key].onChange(); },
        button(label) {
            const button = currentPanel()?.buttons.find(button => button.label === label);
            assert.ok(button, "Missing panel action: " + label);
            return button;
        },
        async advance(ms) {
            now += ms;
            for (const item of sleepers.splice(0)) if (item.at <= now) item.resolve(); else sleepers.push(item);
            await setImmediate();
        },
        emit(signal, event, ok = true) { hooks.get(signal).after(event, ok); },
        switchTo(account) { active = account; for (const switched of switches) switched(account); },
        unload() { for (const unload of unloads) unload(); }
    };
}

function ownVoice(properties = {}) {
    return { user_id: owner, channel_id: channel, session_id: "one-room", ...properties };
}

test("settings toggle mounts the optional idle clock and closes it on disable or account loss", async () => {
    const f = fixture({ keepIslandVisible: true });
    assert.equal(f.definitions.dynamicIslandeEnabled.type, "switch");
    f.island.refresh();
    assert.equal(f.currentPanel(), undefined);
    f.set("dynamicIslandeEnabled", true);
    const previous = f.currentPanel().title;
    assert.match(previous, /^\d{2}:\d{2}$/u);
    await f.advance(60_000);
    assert.notEqual(f.currentPanel().title, previous);
    const old = f.button("Développer");
    f.switchTo(null);
    assert.equal(f.currentPanel(), undefined);
    old.onPress();
    assert.equal(f.currentPanel(), undefined);
    f.switchTo(owner);
    f.set("dynamicIslandeEnabled", false);
    assert.equal(f.currentPanel(), undefined);
});

test("uses scoped voice and Spotify activity, with live share timing and stale controls guarded", async () => {
    const f = fixture({ enabled: true });
    let activations = 0;
    let redraws = 0;
    f.island.onPlaybackPresentationChange(() => { redraws++; });
    registerPrivacyShield(f.host, {}, f.island);
    const spotify = {
        account: owner, service: "Spotify", playing: true,
        panel: { title: "Test audio", subtitle: "Artiste", progress: { value: 0.4, start: "0:20", end: "0:50" },
            buttons: [{ label: "Pause", onPress() { activations++; } }] }
    };
    f.emit("voice", ownVoice({ user_id: other, self_stream: true }));
    assert.equal(f.currentPanel(), undefined);
    f.emit("voice", ownVoice({ self_mute: true, self_stream: true }));
    assert.equal(f.currentPanel().title, "Tu partages ton écran");
    await f.advance(2_000);
    assert.match(f.currentPanel().subtitle, /0:02/u);
    f.emit("voice", ownVoice({ self_mute: true }));
    assert.match(f.currentPanel().subtitle, /0:02/u);
    assert.equal(f.island.presentPlayback(spotify), true);
    f.button("Activité suivante").onPress();
    assert.equal(f.currentPanel().title, "Test audio");
    f.button("Développer").onPress();
    const pause = f.button("Pause");
    pause.onPress();
    assert.equal(activations, 1);
    assert.match(f.currentPanel().subtitle, /Partage d’écran · Spotify · Appel Discord/u);
    f.button("Activité suivante").onPress();
    assert.match(f.currentPanel().subtitle, /^Micro coupé/u);
    pause.onPress();
    assert.equal(activations, 1);
    f.set("dynamicIslandeSpotifyPanel", true);
    assert.equal(redraws, 1);
    assert.equal(f.island.presentPlayback(spotify), false);
    f.emit("voice", ownVoice({ channel_id: null, session_id: "not-current" }));
    assert.equal(f.currentPanel().title, "Appel Discord");
    f.emit("voice", ownVoice({ channel_id: null }));
    assert.equal(f.currentPanel().title, "Test audio");
    f.set("dynamicIslandeSpotifyPanel", false);
    assert.equal(f.island.presentPlayback({ ...spotify, playing: false }), true);
    await f.advance(30_000);
    assert.equal(f.currentPanel(), undefined);
    assert.equal(f.island.presentPlayback({ ...spotify, playing: false }), true);
    assert.equal(f.currentPanel(), undefined);
    f.switchTo(other);
    assert.equal(f.island.presentPlayback(spotify), false);
    assert.equal(f.currentPanel(), undefined);
    f.unload();
});

test("uses transient generic message labels and honors the existing share privacy guard", async () => {
    const f = fixture({ enabled: true });
    const guarded = registerPrivacyShield(f.host, { enabled: true }, f.island);
    guarded.ui.notify({ title: "Nouvelle mention Discord", body: "Contenu à ne pas afficher" });
    assert.equal(f.currentPanel().title, "Nouvelle mention");
    assert.equal(f.currentPanel().subtitle, "Dynamic Island");
    f.emit("voice", ownVoice({ self_stream: true }));
    assert.equal(f.currentPanel().title, "Tu partages ton écran");
    guarded.ui.notify({ title: "Nouveau message privé Discord", body: "Contenu masqué" });
    assert.equal(f.shown.length, 1);
    assert.equal(f.currentPanel().title, "Tu partages ton écran");
    f.emit("voice", ownVoice({ self_stream: false }));
    guarded.ui.notify({ title: "Nouveau message privé Discord", body: "Contenu toujours absent du panneau" });
    assert.equal(f.currentPanel().title, "Nouveau message privé");
    await f.advance(6_000);
    assert.equal(f.currentPanel().title, "Appel Discord");
    guarded.ui.notify({ title: "Notification extérieure à Midnightcord" });
    assert.equal(f.currentPanel().title, "Appel Discord");
    f.switchTo(other);
    assert.equal(f.currentPanel(), undefined);
});

test("registers the supported Classic settings for import and Cloud without mapping unavailable controls", () => {
    const fields = portableSettingFields.filter(field => field.plugin === "DynamicIslande");
    const f = fixture();
    assert.deepEqual(fields.map(field => field.option), ["enabled", "keepIslandVisible", "showSpotifyIsland", "showSpotifyPanel",
        "showVoiceIsland", "showScreenShareIsland", "morphNotifications"]);
    assert.ok(fields.every(field => f.definitions[field.key]?.type === "switch"));
    assert.equal(fixture({}, host => { delete host.ui.addUserPanel; }).island, undefined);
});
