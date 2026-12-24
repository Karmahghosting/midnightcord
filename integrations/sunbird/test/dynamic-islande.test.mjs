/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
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

async function voiceRoster(t, options = {}) {
    const guild = "423456789012345678";
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE members(k TEXT PRIMARY KEY, v BLOB)");
    db.prepare("INSERT INTO meta VALUES ('me', ?)").run(JSON.stringify({ id: owner }));
    const key = id => guild.padStart(20, "0") + ":" + id.padStart(20, "0");
    db.prepare("INSERT INTO channels VALUES (?, ?)").run(key(channel), JSON.stringify({ id: channel, guild_id: guild, type: 2 }));
    db.prepare("INSERT INTO members VALUES (?, ?)").run(key(other), JSON.stringify({
        user: { id: other, username: "Basile" }, guild_id: guild, nick: "Basile du salon"
    }));
    let render;
    const f = fixture({ enabled: true }, host => {
        host.discord = { foregroundUser: () => owner };
        host.ui.currentPlace = () => ({ currentUserId: owner, guildId: guild });
        host.ui.supportsVisibleChannelDecorationContext = true;
        host.ui.addChannelDecoration = action => {
            render = action.render;
            return Object.assign(() => {}, { update() {} });
        };
        host.gateway.guildCreate = "guild";
        host.stores = { async sql(query, ...values) {
            const rows = db.prepare(query).all(Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value])));
            if (query.includes("JOIN members")) await options.pending;
            return rows;
        } };
    });
    render({ currentUserId: owner, channelId: channel, visible: true });
    await setImmediate();
    const peer = { user_id: other, guild_id: guild, channel_id: channel };
    f.emit("guild", { id: guild, voice_states: [ownVoice({ guild_id: guild }), peer] });
    const call = { account: owner, session: "one-room", channel };
    f.island.observeVoice(call);
    return { ...f, peer, call, db };
}

test("expanded voice participants come from the verified room and follow leaves and sharing", async t => {
    const f = await voiceRoster(t);
    assert.doesNotMatch(f.currentPanel().subtitle, /Basile/);
    f.button("Développer").onPress();
    await setImmediate();
    assert.match(f.currentPanel().subtitle, /2 participants · Basile du salon/);
    f.island.observeVoice({ ...f.call, sharing: true });
    assert.doesNotMatch(f.currentPanel().subtitle, /Basile/);
    f.island.observeVoice({ ...f.call, sharing: false });
    await setImmediate();
    assert.match(f.currentPanel().subtitle, /Basile/);
    f.emit("voice", { ...f.peer, channel_id: null });
    await f.advance(1000);
    assert.match(f.currentPanel().subtitle, /1 participant/);
    assert.doesNotMatch(f.currentPanel().subtitle, /Basile/);
    f.set("dynamicIslandeCallParticipants", false);
    assert.doesNotMatch(f.currentPanel().subtitle, /participant/);
});

test("participant names never come from the wrong account or a stale call", async t => {
    const first = await voiceRoster(t);
    first.db.prepare("UPDATE meta SET v = ?").run(JSON.stringify({ id: other }));
    first.button("Développer").onPress();
    await setImmediate();
    assert.doesNotMatch(first.currentPanel().subtitle, /Basile/);
    let release;
    const f = await voiceRoster(t, { pending: new Promise(resolve => { release = resolve; }) });
    f.button("Développer").onPress();
    f.emit("voice", { ...f.peer, channel_id: null });
    release();
    await setImmediate();
    assert.doesNotMatch(f.currentPanel().subtitle, /Basile/);
    f.switchTo(other);
    assert.equal(f.currentPanel(), undefined);
});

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

test("expanded calls run only explicit native actions and follow confirmed voice state in both directions", async () => {
    const actions = [];
    let floating;
    const f = fixture({ enabled: true }, host => {
        floating = attachFloatingPanels(host);
        host.discord = { foregroundUser: () => owner, async voice(action) { actions.push(action); } };
    });
    registerPrivacyShield(f.host, {}, f.island);
    f.emit("voice", ownVoice({ self_mute: false, self_deaf: false }));
    const [panel] = floating;
    const buttons = () => panel.current.sections.flatMap(section => section.buttons ?? []);
    assert.deepEqual(buttons().map(button => button.label), ["Développer"]);
    floatingButton(panel, "Développer").onPress();
    assert.deepEqual(buttons().map(button => button.label), ["Réduire", "Couper le micro", "Couper le son", "Quitter l’appel"]);
    assert.ok(buttons().every(button => button.icon?.startsWith("<svg")));
    assert.equal(floatingButton(panel, "Quitter l’appel").danger, true);
    assert.deepEqual(actions, []);
    const mute = floatingButton(panel, "Couper le micro");
    mute.onPress();
    mute.onPress();
    await setImmediate();
    mute.onPress();
    assert.deepEqual(actions, ["toggleMute"]);
    assert.equal(panel.current.sections[0].text, "Connecté en vocal");
    f.emit("voice", ownVoice({ self_mute: true }));
    assert.equal(panel.current.sections[0].text, "Micro coupé");
    floatingButton(panel, "Réactiver le micro").onPress();
    await setImmediate();
    f.emit("voice", ownVoice({ self_mute: false }));
    floatingButton(panel, "Couper le son").onPress();
    await setImmediate();
    f.emit("voice", ownVoice({ self_deaf: true }));
    assert.equal(panel.current.sections[0].text, "Son coupé");
    floatingButton(panel, "Réactiver le son").onPress();
    await setImmediate();
    f.emit("voice", ownVoice({ self_deaf: false }));
    const leave = floatingButton(panel, "Quitter l’appel");
    leave.onPress();
    await setImmediate();
    assert.equal(panel.open, true);
    f.emit("voice", ownVoice({ channel_id: null }));
    assert.equal(panel.open, false);
    leave.onPress();
    assert.deepEqual(actions, ["toggleMute", "toggleMute", "toggleDeafen", "toggleDeafen", "leave"]);
});

test("voice actions reject stale sessions, accounts, settings, notifications and unloaded panels", () => {
    const actions = [];
    let selected = owner;
    const f = fixture({ enabled: true }, host => {
        host.discord = { foregroundUser: () => selected, async voice(action) { actions.push(action); } };
    });
    registerPrivacyShield(f.host, {}, f.island);
    f.emit("voice", ownVoice({ self_mute: false, self_deaf: false }));
    f.button("Développer").onPress();
    const old = f.button("Quitter l’appel");
    selected = null;
    old.onPress();
    selected = owner;
    f.moveTo(other);
    old.onPress();
    f.moveTo(owner);
    f.emit("voice", ownVoice({ session_id: "next", channel_id: other }));
    old.onPress();
    assert.deepEqual(f.currentPanel().buttons.map(item => item.label), ["Réduire", "Quitter l’appel"]);
    const leave = f.button("Quitter l’appel");
    f.island.observeNotification("Nouvelle mention Discord");
    leave.onPress();
    f.button("Fermer l’alerte").onPress();
    const current = f.button("Quitter l’appel");
    f.set("dynamicIslandeCallControls", false);
    current.onPress();
    assert.deepEqual(f.currentPanel().buttons.map(item => item.label), ["Réduire"]);
    f.set("dynamicIslandeCallControls", true);
    const beforeSwitch = f.button("Quitter l’appel");
    f.switchTo(other);
    f.switchTo(owner);
    beforeSwitch.onPress();
    f.emit("voice", ownVoice());
    f.button("Développer").onPress();
    const last = f.button("Quitter l’appel");
    f.unload();
    last.onPress();
    assert.deepEqual(actions, []);
});

test("voice failures are private, never retry and do not surface in a later call", async () => {
    const actions = [], errors = [];
    let reject;
    const f = fixture({ enabled: true }, host => {
        host.ui.toast = message => errors.push(message);
        host.discord = {
            foregroundUser: () => owner,
            voice(action) {
                actions.push(action);
                if (actions.length === 1) throw new Error("private native detail");
                return new Promise((_, fail) => { reject = fail; });
            }
        };
    });
    registerPrivacyShield(f.host, {}, f.island);
    f.emit("voice", ownVoice({ self_mute: false, self_deaf: false }));
    f.button("Développer").onPress();
    f.button("Couper le son").onPress();
    assert.equal(errors.length, 1);
    assert.doesNotMatch(errors[0], /private/u);
    f.button("Quitter l’appel").onPress();
    f.button("Couper le son").onPress();
    f.emit("voice", ownVoice({ session_id: "replacement" }));
    reject(new Error("private"));
    await setImmediate();
    assert.equal(errors.length, 1);
    assert.deepEqual(actions, ["toggleDeafen", "leave"]);
});

test("unsupported hosts and the Classic opt-out keep the call display read-only", () => {
    for (const [discord, showCallControls] of [
        [{ foregroundUser: () => owner }, true],
        [{ voice() { assert.fail(); } }, true],
        [{ foregroundUser: () => owner, voice() { assert.fail(); } }, false]
    ]) {
        const f = fixture({ enabled: true, showCallControls }, host => { host.discord = discord; });
        f.island.observeVoice({ account: owner, channel, session: "", muted: true });
        assert.equal(f.currentPanel(), undefined);
        f.island.observeVoice({ account: owner, channel, session: "valid", muted: true });
        f.button("Développer").onPress();
        assert.equal(f.currentPanel().subtitle, "Micro coupé");
        assert.deepEqual(f.currentPanel().buttons.map(item => item.label), ["Réduire"]);
    }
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
        "showVoiceIsland", "showCallControls", "showCallParticipants", "showScreenShareIsland", "morphNotifications"]);
    assert.ok(fields.every(field => f.definitions[field.key]?.type === "switch"));
    assert.equal(fixture({}, host => { delete host.ui.addUserPanel; }).island, undefined);
});
