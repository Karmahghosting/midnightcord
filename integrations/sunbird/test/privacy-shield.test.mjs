/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerPrivacyShield } from "../privacy-shield.mts";
import { registerNoDmWhileStreaming } from "../no-dm-while-streaming.mts";
import { registerPrivateNotifications } from "../private-notifications.mts";

const owner = "123456789012345678";
const other = "223456789012345678";
const channel = "323456789012345678";
const streamSession = "own-voice-session";

function fixture(preferences, changeHost = () => {}) {
    let activeAccount = owner;
    let schema, onAccount, onUnload;
    const hooks = new Map(), shown = [], toasts = [];
    const host = {
        platform: "windows",
        gateway: { voiceStateUpdate: "voice", voiceStateUpdateBatch: "batch", ready: "ready" },
        hook(signal, handler) { hooks.set(signal, handler); },
        onAccountSwitch(fn) { onAccount = fn; },
        onUnload(fn) { onUnload = fn; },
        settings: { define(spec) {
            schema = spec;
            return settings;
        } },
        ui: {
            currentPlace() { return { currentUserId: activeAccount }; },
            notify(options) {
                const item = { options, closes: 0 };
                shown.push(item);
                return () => { item.closes++; };
            },
            toast(value) { toasts.push(value); }
        }
    };
    const settings = { privacyShieldEnabled: preferences?.enabled === true, privacyShieldHideNotificationPreviews: preferences?.hideNotificationPreviews !== false };
    changeHost(host);
    const shield = registerPrivacyShield(host, preferences);
    return {
        shield, ui: host.ui, schema, shown, toasts,
        emit(signal, value, ok = true) { hooks.get(signal).after(value, ok); },
        set(key, value) { settings[key] = value; schema[key].onChange(value); },
        switchTo(account) { activeAccount = account; onAccount(account); },
        moveForeground(account) { activeAccount = account; },
        unload() { onUnload(); }
    };
}

function voice(value = {}) {
    return { user_id: owner, channel_id: channel, session_id: streamSession, self_stream: true, ...value };
}

test("private alerts follow the foreground share independently of the PrivacyShield switch", () => {
    const f = fixture();
    const scope = { accountId: owner, guildId: null, channelId: channel };
    const settings = {};
    const plugin = registerNoDmWhileStreaming({ settings: { define(schema) {
        Object.assign(settings, Object.fromEntries(Object.entries(schema).map(([key, spec]) => [key, spec.default])));
        return settings;
    } } }, { enabled: true }, f.shield.isSharing);
    assert.equal(plugin.suppress(scope, 1), false);
    f.emit("voice", voice({ user_id: other }));
    assert.equal(plugin.suppress(scope, 1), false);
    f.emit("voice", voice());
    assert.equal(f.shield.mayShowMessagePreviews(), true);
    assert.equal(plugin.suppress(scope, 1), true);
    assert.equal(plugin.suppress(scope, 3), false);
    settings.noDmWhileStreamingGroups = true;
    assert.equal(plugin.suppress(scope, 3), true);
    assert.equal(plugin.suppress(scope, undefined), false);
    assert.equal(plugin.suppress({ ...scope, guildId: other }, 1), false);
    assert.equal(plugin.suppress({ ...scope, accountId: other }, 1), false);
    settings.noDmWhileStreamingEnabled = false;
    assert.equal(plugin.suppress(scope, 1), false);
    settings.noDmWhileStreamingEnabled = true;
    f.emit("voice", voice({ self_stream: false }));
    assert.equal(plugin.suppress(scope, 1), false);
    f.emit("voice", voice());
    f.switchTo(other);
    f.switchTo(owner);
    assert.equal(plugin.suppress(scope, 1), false);
    f.emit("voice", voice());
    f.unload();
    assert.equal(plugin.suppress(scope, 1), false);
});

test("streaming filters native MP notifications and holds the sidebar only for the lifetime of the share", () => {
    const f = fixture();
    const changes = [], settings = {};
    let schema, unload, decision, kind = 1;
    const host = {
        gateway: { messageCreate: "messages" },
        hook(signal, handler) { assert.equal(signal, "messages"); decision = handler.suppressNotification; },
        stores: { privateMessageState: () => ({ accountId: owner, kind, hasUnread: false }) },
        settings: { define(spec) {
            schema = spec;
            for (const [k, item] of Object.entries(spec)) settings[k] = item.default;
            return settings;
        } },
        ui: {
            supportsHiddenConversations: true,
            hide(key) { changes.push(key); return () => changes.push("restore"); }
        },
        onUnload(fn) { unload = fn; }
    };
    const plugin = registerNoDmWhileStreaming(host, { enabled: true }, f.shield.isSharing, f.shield.onSharingChange);
    registerPrivateNotifications(host, plugin.native);
    const set = (key, value) => { settings[key] = value; schema[key].onChange?.(value); };
    const message = { author: { id: other }, channel_id: channel, id: "423456789012345678" };
    assert.equal(decision(message), false);
    f.emit("voice", voice());
    assert.equal(decision(message), true);
    assert.equal(decision({ ...message, guild_id: channel }), false);
    assert.equal(decision({ ...message, author: { id: owner } }), false);
    assert.deepEqual(changes, []);
    set("noDmWhileStreamingSidebar", true);
    f.emit("voice", voice());
    f.emit("voice", voice({ session_id: "stale", channel_id: null }));
    assert.deepEqual(changes, ["dm.conversations"]);
    kind = 3;
    assert.equal(decision(message), false);
    set("noDmWhileStreamingGroups", true);
    assert.equal(decision(message), true);
    f.emit("voice", voice({ self_stream: false }));
    assert.equal(decision(message), false);
    assert.deepEqual(changes, ["dm.conversations", "restore"]);
    f.emit("voice", voice());
    f.switchTo(other);
    assert.deepEqual(changes.slice(2), ["dm.conversations", "restore"]);
    assert.equal(decision(message), false);
    f.switchTo(owner);
    set("noDmWhileStreamingManual", true);
    assert.equal(decision(message), true);
    assert.equal(plugin.suppress({ accountId: owner, guildId: null }, 1), true);
    set("noDmWhileStreamingEnabled", false);
    assert.deepEqual(changes.slice(4), ["dm.conversations", "restore"]);
    assert.equal(decision(message), false);
    set("noDmWhileStreamingEnabled", true);
    unload();
    f.emit("voice", voice());
    assert.equal(decision(message), false);
    assert.deepEqual(changes.slice(6), ["dm.conversations", "restore"]);
});

test("native settings loaded after registration restore the saved manual mode exactly once", () => {
    const f = fixture();
    const saved = {};
    let rowsHidden = 0;
    const plugin = registerNoDmWhileStreaming({
        settings: { define() { return saved; } },
        ui: {
            supportsHiddenConversations: true,
            hide() { rowsHidden++; return () => { rowsHidden--; }; }
        }
    }, {}, f.shield.isSharing, f.shield.onSharingChange);
    assert.equal(rowsHidden, 0);
    Object.assign(saved, { noDmWhileStreamingEnabled: true, noDmWhileStreamingManual: true, noDmWhileStreamingSidebar: true });
    plugin.module.refresh();
    plugin.module.refresh();
    assert.equal(rowsHidden, 1);
    saved.noDmWhileStreamingManual = false;
    plugin.module.refresh();
    assert.equal(rowsHidden, 0);
});

test("manual protection works without the new sidebar API and never offers an inert sidebar switch", () => {
    const f = fixture();
    const settings = { noDmWhileStreamingEnabled: true, noDmWhileStreamingManual: true };
    const plugin = registerNoDmWhileStreaming({ settings: { define(options) {
        assert.ok(!("noDmWhileStreamingSidebar" in options));
        return settings;
    } } }, {}, f.shield.isSharing, f.shield.onSharingChange);
    const scope = { accountId: owner, guildId: null };
    assert.equal(plugin.suppress(scope, 1), true);
    assert.equal(plugin.suppress(scope, 3), false);
    settings.noDmWhileStreamingManual = false;
    assert.equal(plugin.suppress(scope, 1), false);
});

test("PrivacyShield registers only when the documented native notification and voice observation interfaces are available", () => {
    for (const change of [
        host => { host.platform = "android"; },
        host => { delete host.gateway.voiceStateUpdate; },
        host => { delete host.hook; },
        host => { delete host.ui.notify; },
        host => { delete host.ui.currentPlace; },
        host => { host.hook = () => { throw Error("not available"); }; }
    ]) {
        const f = fixture({}, change);
        assert.equal(f.shield, undefined);
        assert.equal(f.schema, undefined);
    }
    const f = fixture();
    assert.equal(f.shield.module.title, "PrivacyShield");
    assert.equal(f.schema.privacyShieldEnabled.default, false);
    assert.equal(f.schema.privacyShieldHideNotificationPreviews.default, true);
});

test("enabling the native setting during an observed share dismisses private banners and resumes without replay", () => {
    const f = fixture();
    let opened = 0;
    f.shield.ui.notify({ title: "Contact privé", onPress() { opened++; } });
    f.emit("voice", voice());
    assert.equal(f.shown[0].closes, 0);
    f.set("privacyShieldEnabled", true);
    assert.equal(f.shown[0].closes, 1);
    f.shown[0].options.onPress();
    assert.equal(opened, 0);
    const suppressed = f.shield.ui.notify({ title: "En attente", body: "Contenu privé" });
    suppressed();
    assert.equal(f.shown.length, 1);
    f.ui.notify({ title: "Alerte externe au bouclier" });
    assert.equal(f.shown.length, 2);
    f.emit("voice", voice({ self_stream: false }));
    assert.deepEqual(f.toasts, ["Une notification de message Midnightcord a été masquée pendant le partage."]);
    assert.equal(f.shown.length, 2);
    const remove = f.shield.ui.notify({ title: "Nouvelle alerte", onPress() { opened++; } });
    f.shown[2].options.onPress();
    remove();
    assert.equal(opened, 1);
    assert.equal(f.shown[2].closes, 1);
});

test("malformed, camera-only, failed and foreign states never establish a share", () => {
    const { shield, emit, shown } = fixture({ enabled: true });
    for (const signal of [
        voice({ user_id: other }),
        voice({ channel_id: null }),
        voice({ session_id: "" }),
        voice({ session_id: "stale\n" }),
        voice({ self_stream: undefined, self_video: true })
    ]) emit("voice", signal);
    emit("voice", voice(), false);
    emit("batch", { voice_states: [voice(), voice({ self_stream: false })] });
    emit("batch", Array.from({ length: 129 }, () => voice()));
    shield.ui.notify({ title: "Visible" });
    assert.equal(shown.length, 1);
});

test("partial voice events cannot end sharing, and a matching full state without self_stream ends it", () => {
    const f = fixture({ enabled: true });
    f.emit("batch", { voice_states: [voice({ user_id: other }), voice()] });
    f.emit("voice", voice({ self_stream: undefined, self_mute: true }));
    f.emit("voice", voice({ session_id: "unrelated-session", channel_id: null, self_stream: undefined }));
    f.shield.ui.notify({ title: "Masqué" });
    assert.equal(f.shown.length, 0);
    f.emit("voice", voice({
        self_stream: undefined, deaf: false, mute: false, self_deaf: false, self_mute: false, self_video: false, suppress: false
    }));
    f.shield.ui.notify({ title: "Visible" });
    assert.equal(f.shown.length, 1);
    assert.equal(f.toasts.length, 1);
});

test("a confirmed leave resumes alerts, and account switches and unloads discard old state and handles", () => {
    const f = fixture({ enabled: true });
    f.emit("voice", voice());
    f.shield.ui.notify({ title: "Masqué" });
    f.emit("batch", [voice({ channel_id: null, self_stream: undefined })]);
    f.shield.ui.notify({ title: "Visible" });
    assert.equal(f.shown.length, 1);
    assert.equal(f.toasts.length, 1);
    f.emit("voice", voice());
    f.shield.ui.notify({ title: "Compte précédent" });
    f.moveForeground(other);
    f.shield.ui.notify({ title: "Le nouveau compte" });
    assert.equal(f.shown.length, 2);
    f.switchTo(other);
    assert.equal(f.shown[1].closes, 1);
    f.emit("voice", voice());
    f.shield.ui.notify({ title: "Visible sur le nouveau compte" });
    assert.equal(f.shown.length, 3);
    f.unload();
    assert.equal(f.shown[2].closes, 1);
    assert.equal(f.toasts.length, 1);
});

test("disabling only notification masking during a share restores future alerts", () => {
    const f = fixture({ enabled: true, hideNotificationPreviews: false });
    f.emit("voice", voice());
    f.shield.ui.notify({ title: "Visible" });
    f.set("privacyShieldHideNotificationPreviews", true);
    assert.equal(f.shown[0].closes, 1);
    f.shield.ui.notify({ title: "Masqué" });
    f.set("privacyShieldHideNotificationPreviews", false);
    f.shield.ui.notify({ title: "Visible de nouveau" });
    assert.equal(f.shown.length, 2);
    assert.deepEqual(f.toasts, []);
});
