/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createWasmSettingsSync } from "../wasm-settings-sync.mts";

const account = "123456789012345678";

test("automatic settings require a current Cloud scope and distinct native approval", async () => {
    let owner = account;
    let active = true;
    const calls = [];
    const approvals = [];
    const module = createWasmSettingsSync(id => {
        calls.push(["request", id]);
        const consent = Promise.withResolvers();
        approvals.push(consent);
        return {
            approved: consent.promise,
            read: () => ({ logVideo: true, logStream: false, soundboardVolume: 0.5, foreign: true }),
            async compareAndSet(key, old, next) { calls.push(["write", key, old, next]); return "applied"; },
            close() { calls.push("close"); }
        };
    }, () => owner, () => {});
    assert.deepEqual(module.buttons, []);
    assert.equal(await module.compareAndSet("sunbirdVoiceLogVideo", true, false), "unavailable");
    module.setScope({ accountId: account, active: () => active });
    const button = module.buttons.find(item => item.label === "Synchroniser automatiquement · Journal vocal");
    button.onPress();
    assert.equal(module.canReceive("sunbirdVoiceLogVideo"), false);
    assert.equal(module.read("sunbirdVoiceLogVideo"), undefined);
    approvals[0].resolve(true);
    await Promise.resolve();
    assert.equal(module.read("sunbirdVoiceLogVideo"), true);
    assert.equal(module.read("foreign"), undefined);
    assert.equal(module.canReceive("sunbirdVoiceLogVideo"), true);
    assert.equal(await module.compareAndSet("sunbirdVoiceLogVideo", false, true), "conflict");
    assert.equal(await module.compareAndSet("sunbirdVoiceLogVideo", true, 0), "unavailable");
    assert.deepEqual(calls, [["request", "Midnightcord-VoiceChannelLog"]]);
    assert.equal(await module.compareAndSet("sunbirdVoiceLogVideo", true, false), "applied");
    assert.deepEqual(calls.at(-1), ["write", "logVideo", true, false]);
    assert.equal(await module.compareAndSet("sunbirdVoiceLogVolume", 0.5, 1.01), "unavailable");
    assert.equal(await module.compareAndSet("sunbirdVoiceLogVolume", 0.5, 0.65), "applied");
    assert.deepEqual(calls.at(-1), ["write", "soundboardVolume", 0.5, 0.65]);

    owner = "223456789012345678";
    assert.equal(module.anyReady(), false);
    assert.deepEqual(module.buttons, []);
    assert.equal(await module.compareAndSet("sunbirdVoiceLogVideo", true, false), "unavailable");
    active = false;
    module.setScope();
    assert.equal(calls.at(-1), "close");
});

test("a quiet-hours consent accepts only whole minutes inside the local day", async () => {
    const writes = [];
    const module = createWasmSettingsSync(id => {
        assert.equal(id, "Midnightcord-QuietHoursSounds");
        return {
            approved: Promise.resolve(true),
            read: () => ({ quietHoursEnabled: true, quietStart: 0, quietEnd: 480 }),
            async compareAndSet(key, previous, next) { writes.push([key, previous, next]); return "applied"; },
            close() {}
        };
    }, () => account, () => {});
    module.setScope({ accountId: account, active: () => true });
    module.buttons.find(item => item.label === "Synchroniser automatiquement · Heures calmes").onPress();
    await Promise.resolve();
    assert.equal(module.read("sunbirdQuietStart"), 0);
    for (const invalid of [-1, 0.1, 1440, "22:00"]) {
        assert.equal(await module.compareAndSet("sunbirdQuietStart", 0, invalid), "unavailable");
    }
    assert.equal(await module.compareAndSet("sunbirdQuietStart", 0, 1439), "applied");
    assert.deepEqual(writes, [["quietStart", 0, 1439]]);
});

test("synchs only the general SilentTyping switches and keeps channel exceptions outside its lease", async () => {
    const writes = [];
    const module = createWasmSettingsSync(id => {
        assert.equal(id, "Midnightcord-SilentTyping");
        return {
            approved: Promise.resolve(true),
            read: () => ({ enabledGlobally: true, defaultHidden: false, disabledLocations: "123456789012345678" }),
            async compareAndSet(key, previous, next) { writes.push([key, previous, next]); return "applied"; },
            close() {}
        };
    }, () => account, () => {});
    module.setScope({ accountId: account, active: () => true });
    module.buttons.find(item => item.label === "Synchroniser automatiquement · Saisie silencieuse").onPress();
    await Promise.resolve();
    assert.equal(module.read("sunbirdSilentTypingGlobal"), true);
    assert.equal(module.read("sunbirdSilentTypingDefaultHidden"), false);
    assert.equal(module.read("disabledLocations"), undefined);
    assert.equal(await module.compareAndSet("sunbirdSilentTypingDefaultHidden", false, true), "applied");
    assert.equal(await module.compareAndSet("disabledLocations", false, true), "unavailable");
    assert.deepEqual(writes, [["defaultHidden", false, true]]);
});

test("a replacement approval cannot apply a change authorized by an earlier lease", async () => {
    const calls = [];
    const key = "sunbirdNotificationVolume";
    const module = createWasmSettingsSync(() => ({
        approved: Promise.resolve(true),
        read: () => ({ notificationVolume: 42 }),
        async compareAndSet(option, previous, next) { calls.push([option, previous, next]); return "applied"; },
        close() {}
    }), () => account, () => {});
    module.setScope({ accountId: account, active: () => true });
    module.buttons[0].onPress();
    await Promise.resolve();
    const earlier = module.consentFor(key);
    assert.ok(earlier);
    module.buttons[0].onPress();
    module.buttons[0].onPress();
    await Promise.resolve();
    const current = module.consentFor(key);
    assert.ok(current);
    assert.notEqual(current, earlier);
    assert.equal(module.canReceive(key, earlier), false);
    assert.equal(module.canReceive(key, current), true);
    assert.equal(await module.compareAndSet(key, 42, 0, earlier), "unavailable");
    assert.deepEqual(calls, []);
    assert.equal(await module.compareAndSet(key, 42, 0, current), "applied");
    assert.deepEqual(calls, [["notificationVolume", 42, 0]]);
});

test("CallTimer shares only its three approved Boolean preferences", async () => {
    const writes = [];
    const module = createWasmSettingsSync(id => {
        assert.equal(id, "Midnightcord-CallTimer");
        return {
            approved: Promise.resolve(true),
            read: () => ({ showSeconds: true, allCallTimers: false, trackSelf: false, enabled: true, format: "human" }),
            async compareAndSet(key, previous, next) { writes.push([key, previous, next]); return "applied"; },
            close() {}
        };
    }, () => account, () => {});
    module.setScope({ accountId: account, active: () => true });
    module.buttons.find(item => item.label === "Synchroniser automatiquement · Chronos de l’appel").onPress();
    await Promise.resolve();
    assert.equal(module.read("sunbirdCallTimerSeconds"), true);
    assert.equal(module.read("sunbirdCallTimerParticipants"), false);
    assert.equal(module.read("sunbirdCallTimerTrackSelf"), false);
    assert.equal(module.read("enabled"), undefined);
    assert.equal(module.read("format"), undefined);
    assert.equal(await module.compareAndSet("sunbirdCallTimerParticipants", true, false), "conflict");
    assert.equal(await module.compareAndSet("sunbirdCallTimerParticipants", false, true), "applied");
    assert.deepEqual(writes, [["allCallTimers", false, true]]);
});

test("a temporary native read gap during a write preserves consent", async () => {
    const native = Promise.withResolvers();
    let writing = false;
    let value = 42;
    let closes = 0;
    const module = createWasmSettingsSync(() => ({
        approved: Promise.resolve(true),
        read: () => writing ? null : { notificationVolume: value },
        async compareAndSet(_key, _old, next) {
            writing = true;
            const status = await native.promise;
            if (status === "applied") value = next;
            writing = false;
            return status;
        },
        close() { closes++; }
    }), () => account, () => {});
    module.setScope({ accountId: account, active: () => true });
    module.buttons.find(item => item.label.startsWith("Synchroniser automatiquement")).onPress();
    await Promise.resolve();

    const pending = module.compareAndSet("sunbirdNotificationVolume", 42, 0);
    assert.equal(writing, true);
    assert.equal(module.read("sunbirdNotificationVolume"), undefined);
    assert.equal(module.canReceive("sunbirdNotificationVolume"), true);
    assert.equal(await module.compareAndSet("sunbirdNotificationVolume", 42, 15), "busy");
    assert.equal(closes, 0);

    native.resolve("applied");
    assert.equal(await pending, "applied");
    assert.equal(module.read("sunbirdNotificationVolume"), 0);
    assert.equal(closes, 0);
});

test("replacing or stopping the Cloud session revokes outstanding native leases", async () => {
    const approvals = [];
    const writes = [];
    let closes = 0;
    const module = createWasmSettingsSync(() => {
        const consent = Promise.withResolvers();
        approvals.push(consent);
        return {
            approved: consent.promise, read: () => ({ notificationVolume: 42 }),
            compareAndSet() { const native = Promise.withResolvers(); writes.push(native); return native.promise; },
            close() { closes++; }
        };
    }, () => account, () => {});
    module.setScope({ accountId: account, active: () => true });
    module.buttons[0].onPress();
    module.setScope({ accountId: account, active: () => true });
    module.buttons[0].onPress();
    approvals[0].resolve(true);
    await Promise.resolve();
    assert.equal(module.anyReady(), false);
    approvals[1].resolve(true);
    await Promise.resolve();
    const writing = module.compareAndSet("sunbirdNotificationVolume", 42, 0);
    assert.equal(writes.length, 1);
    module.setScope();
    writes[0].resolve("callback-failed");
    assert.equal(await writing, "applied-stale");
    assert.equal(closes, 2);
    assert.equal(module.read("sunbirdNotificationVolume"), undefined);
});
