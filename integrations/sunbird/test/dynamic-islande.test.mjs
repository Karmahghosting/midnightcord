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
    const hooks = new Map(), listeners = new Map(), definitions = {}, settings = {};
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
        on(signal, handler) { listeners.set(signal, handler); },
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
        ready() { listeners.get("ready")?.(); },
        moveTo(account) { active = account; },
        switchTo(account) { active = account; for (const switched of switches) switched(account); },
        unload() { for (const unload of unloads) unload(); }
    };
}

function ownVoice(properties = {}) {
    return { user_id: owner, channel_id: channel, session_id: "one-room", ...properties };
}

function attachFloatingPanels(host, supported = true) {
    const floating = [];
    host.ui.showFloatingPanel = options => {
        const panel = { options, current: options, open: supported };
        floating.push(panel);
        return {
            update(next) {
                if (!panel.open) return false;
                panel.current = next;
                return true;
            },
            close() {
                const wasOpen = panel.open;
                panel.open = false;
                return wasOpen;
            }
        };
    };
    return floating;
}

function floatingButton(panel, label) {
    const action = panel.current.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
    assert.ok(action, "Missing floating panel action: " + label);
    return action;
}

test("the native floating capsule redraws and expands in place without the separate player", async () => {
    let floating;
    const f = fixture({ enabled: true }, host => {
        delete host.ui.addUserPanel;
        floating = attachFloatingPanels(host);
    });
    const playback = {
        account: owner, service: "Spotify", playing: true,
        panel: { title: "Test audio", subtitle: "Artiste", progress: { value: 0.4, start: "0:20", end: "0:50" },
            buttons: [{ label: "Pause", onPress() { pauses++; } }] }
    };
    let pauses = 0;
    assert.equal(f.island.presentPlayback(playback), true);
    assert.equal(floating.length, 1);
    const [panel] = floating;
    assert.equal(panel.current.width, 336);
    floatingButton(panel, "Développer").onPress();
    assert.equal(panel.current.width, 408);
    assert.ok(panel.current.sections.some(section => section.text === "0:20 / 0:50"));
    const pause = floatingButton(panel, "Pause");
    pause.onPress();
    assert.equal(pauses, 1);
    f.island.presentPlayback({ ...playback, panel: { ...playback.panel, title: "Morceau suivant" } });
    assert.equal(panel.current.title, "Morceau suivant");
    assert.equal(floating.length, 1);
    pause.onPress();
    assert.equal(pauses, 1);

    panel.options.onMove(720, 48);
    panel.open = false;
    panel.options.onClose();
    assert.equal(f.island.presentPlayback(playback), false);
    await f.advance(60_000);
    assert.equal(floating.length, 1, "the native close control suspends reopening");
    f.definitions.dynamicIslandeReopen.onPress();
    assert.equal(floating.length, 2);
    assert.deepEqual([floating[1].options.x, floating[1].options.y], [720, 48]);
    f.switchTo(other);
    assert.equal(floating[1].open, false);
});

test("a host with a closed floating-panel handle falls back to the existing native panel", () => {
    let floating;
    const f = fixture({ enabled: true, keepIslandVisible: true }, host => { floating = attachFloatingPanels(host, false); });
    assert.equal(f.currentPanel()?.title.length, 5);
    f.island.observeNotification("Nouvelle mention Discord");
    assert.equal(f.currentPanel()?.title, "Nouvelle mention");
    assert.equal(floating.length, 1);
    f.unload();
    assert.equal(f.currentPanel(), undefined);
});

test("a stale cached desktop account cannot open or act on a strict foreground capsule", () => {
    let selected = null, floating;
    const f = fixture({ enabled: true }, host => {
        floating = attachFloatingPanels(host);
        host.discord = { foregroundUser: () => selected };
    });
    f.island.observeNotification("Nouvelle mention Discord");
    assert.equal(floating.length, 0);
    selected = other;
    f.island.observeVoice({ account: owner, session: "old", channel, sharing: true });
    assert.equal(floating.length, 0);
    f.island.observeVoice({ account: other, session: "new", channel, sharing: true });
    assert.equal(floating.length, 1);
    const [panel] = floating;
    const open = floatingButton(panel, "Développer");
    selected = null;
    open.onPress();
    assert.equal(panel.current.width, 336);
    f.island.refresh();
    assert.equal(panel.open, false);
});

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

test("the persisted idle panel mounts when the foreground account becomes available after startup", async () => {
    let signedIn = false;
    const f = fixture({ enabled: true, keepIslandVisible: true }, host => {
        const currentPlace = host.ui.currentPlace;
        host.ui.currentPlace = () => signedIn ? currentPlace() : { currentUserId: null };
    });
    assert.equal(f.currentPanel(), undefined);
    await f.advance(250);
    signedIn = true;
    await f.advance(500);
    assert.match(f.currentPanel().title, /^\d{2}:\d{2}$/u);
    f.unload();
    assert.equal(f.currentPanel(), undefined);
});

test("native readiness restarts an exhausted idle wait and switches discard old account cues", async () => {
    let signedIn = false;
    const f = fixture({ enabled: true, keepIslandVisible: true }, host => {
        const currentPlace = host.ui.currentPlace;
        host.ui.currentPlace = () => signedIn ? currentPlace() : { currentUserId: null };
    });
    for (const delay of [250, 500, 1_000, 2_000, 4_000]) await f.advance(delay);
    signedIn = true;
    assert.equal(f.currentPanel(), undefined);
    f.ready();
    f.island.observeNotification("Nouvelle mention Discord");
    assert.equal(f.currentPanel().title, "Nouvelle mention");
    f.moveTo(other);
    f.island.refresh();
    assert.match(f.currentPanel().title, /^\d{2}:\d{2}$/u);
    f.switchTo(null);
    assert.equal(f.currentPanel(), undefined);
});

test("disable and unload cancel an idle retry before it can draw", async () => {
    let signedIn = false;
    const f = fixture({ enabled: true, keepIslandVisible: true }, host => {
        const currentPlace = host.ui.currentPlace;
        host.ui.currentPlace = () => signedIn ? currentPlace() : { currentUserId: null };
    });
    f.set("dynamicIslandeEnabled", false);
    signedIn = true;
    await f.advance(300);
    assert.equal(f.currentPanel(), undefined);
    signedIn = false;
    f.set("dynamicIslandeEnabled", true);
    f.unload();
    signedIn = true;
    await f.advance(300);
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
