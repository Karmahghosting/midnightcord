/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerWasmSettingsBackup } from "../wasm-settings-backup.mts";

test("a rejected approval from a previous account cannot close the active account's consent", async () => {
    let account = "123456789012345678";
    let onSwitch, onUnload;
    const requests = [];
    const module = registerWasmSettingsBackup({
        settings: { requestSidecarRead(id) {
            assert.equal(id, "Midnightcord-NotificationVolume");
            const approval = Promise.withResolvers();
            const record = { approval, closes: 0 };
            const lease = {
                approved: approval.promise, read: () => ({ notificationVolume: 42, unrelated: true }),
                close() { record.closes++; }
            };
            requests.push(record);
            return lease;
        } },
        ui: { currentPlace: () => ({ currentUserId: account }) },
        onAccountSwitch(handler) { onSwitch = handler; },
        onUnload(handler) { onUnload = handler; }
    });
    const read = module.readOnlySettings.sunbirdNotificationVolume.read;
    const requestVolume = () => module.buttons.find(button => button.label === "Inclure le volume dans mes sauvegardes").onPress();
    assert.equal(read(), undefined);
    requestVolume();
    assert.equal(read(), undefined);
    account = "223456789012345678";
    onSwitch();
    assert.equal(requests[0].closes, 1);
    requestVolume();
    requests[0].approval.reject(new Error("ancienne demande"));
    requests[1].approval.resolve(true);
    await setImmediate();
    assert.equal(read(), 42);
    assert.equal(requests[1].closes, 0);
    account = "323456789012345678";
    assert.equal(read(), undefined);
    assert.equal(requests[1].closes, 1);
    onUnload();
    assert.deepEqual(module.buttons, []);
});


test("separates provider permissions and rejects an invalid or revoked voice settings snapshot", async () => {
    const calls = new Map();
    const journalId = "Midnightcord-VoiceChannelLog";
    const voiceId = "Midnightcord-UserVoiceShow";
    const module = registerWasmSettingsBackup({
        settings: { requestSidecarRead(id) {
            assert.ok(!calls.has(id));
            const approval = Promise.withResolvers();
            const call = { approval, reads: 0, closed: 0 };
            calls.set(id, call);
            return {
                approved: approval.promise,
                read() { call.reads++; return call.settings; },
                close() { call.closed++; }
            };
        } },
        ui: { currentPlace: () => ({ currentUserId: "123456789012345678" }) },
        onAccountSwitch() {},
        onUnload() {}
    });
    const click = label => module.buttons.find(button => button.label === label).onPress();
    const read = key => module.readOnlySettings[key].read();
    click("Inclure les réglages du journal vocal dans mes sauvegardes");
    click("Inclure les réglages de l’état vocal dans mes sauvegardes");
    assert.deepEqual([...calls.keys()], [journalId], "only one native prompt can be pending");
    const journal = calls.get(journalId);
    journal.settings = { logJoinLeave: false, logMuteDeafen: true, logVideo: true, logStream: false, logSoundboard: false, ignoreBlockedUsers: true, soundboardVolume: 0.5 };
    assert.equal(read("sunbirdVoiceLogJoinLeave"), undefined);
    assert.equal(journal.reads, 0);
    journal.approval.resolve(true);
    await setImmediate();
    assert.equal(read("sunbirdVoiceLogJoinLeave"), false);
    assert.equal(read("sunbirdVoiceLogMuteDeafen"), true);
    assert.equal(read("sunbirdVoiceLogVideo"), true);
    assert.equal(read("sunbirdVoiceLogStream"), false);
    assert.equal(read("sunbirdVoiceLogSoundboard"), false);
    assert.equal(read("sunbirdVoiceLogIgnoreBlocked"), true);
    assert.equal(read("sunbirdVoiceLogVolume"), 0.5);
    assert.equal(read("sunbirdVoiceShowMembers"), undefined);

    click("Inclure les réglages de l’état vocal dans mes sauvegardes");
    const voice = calls.get(voiceId);
    voice.settings = { showInMemberList: false, showInMessages: true };
    voice.approval.resolve(true);
    await setImmediate();
    assert.equal(read("sunbirdVoiceShowMembers"), false);
    assert.equal(read("sunbirdVoiceShowMessages"), true);

    click("Retirer les réglages du journal vocal des sauvegardes");
    assert.equal(journal.closed, 1);
    assert.equal(read("sunbirdVoiceLogJoinLeave"), undefined);
    assert.equal(read("sunbirdVoiceShowMessages"), true);
    voice.settings.showInMessages = "false";
    assert.equal(read("sunbirdVoiceShowMembers"), undefined);
    assert.equal(voice.closed, 1);
});

test("restores a supported quick reaction count with numeric preview and its own native consent", async () => {
    const writes = [];
    const module = registerWasmSettingsBackup({
        settings: {
            requestSidecarRead(id) {
                assert.equal(id, "Midnightcord-MoreQuickReactions");
                return { approved: Promise.resolve(true), read: () => ({ reactionCount: 5 }), close() {} };
            },
            requestSidecarWrite(...args) {
                writes.push(args);
                return { result: Promise.resolve("applied"), close() {} };
            }
        },
        ui: { currentPlace: () => ({ currentUserId: "123456789012345678" }) },
        onAccountSwitch() {},
        onUnload() {}
    });
    const incoming = reactionCount => ({ MoreQuickReactions: { reactionCount, rows: 4 } });
    assert.deepEqual(module.prepareWasmRestore(incoming(10)), []);
    module.buttons.find(button => button.label === "Inclure le nombre de réactions rapides dans mes sauvegardes").onPress();
    await setImmediate();
    assert.equal(module.readOnlySettings.sunbirdQuickReactionCount.read(), 5);
    for (const invalid of [0, 2.5, 21, 42, "10"]) assert.deepEqual(module.prepareWasmRestore(incoming(invalid)), []);
    const [plan] = module.prepareWasmRestore(incoming(10));
    assert.equal(plan.preview, "Nombre de réactions rapides · 5 → 10");
    assert.equal(plan.previous, 5);
    const operation = plan.begin();
    assert.equal(await operation.result, "applied");
    operation.close();
    assert.deepEqual(writes, [["Midnightcord-MoreQuickReactions", "reactionCount", 5, 10]]);
});


test("a volume import compares the own approved snapshot and revokes an outstanding write on account switch", async () => {
    const id = "Midnightcord-NotificationVolume";
    let foreground = "123456789012345678";
    let value = 42;
    let onSwitch;
    const writes = [];
    const module = registerWasmSettingsBackup({
        settings: {
            requestSidecarRead(peer) {
                assert.equal(peer, id);
                return { approved: Promise.resolve(true), read: () => ({ notificationVolume: value }), close() {} };
            },
            requestSidecarWrite(...args) {
                const operation = { args, closes: 0, pending: Promise.withResolvers() };
                writes.push(operation);
                return {
                    result: operation.pending.promise,
                    close() { operation.closes++; operation.pending.resolve("denied"); }
                };
            }
        },
        ui: { currentPlace: () => ({ currentUserId: foreground }) },
        onAccountSwitch(handler) { onSwitch = handler; },
        onUnload() {}
    });
    const volumePlan = notificationVolume => module.prepareWasmRestore({ NotificationVolume: { notificationVolume } })[0];
    assert.equal(volumePlan(0), undefined, "host capability alone cannot access the volume");
    module.buttons.find(button => button.label === "Inclure le volume dans mes sauvegardes").onPress();
    await setImmediate();
    assert.equal(volumePlan(42), undefined);
    assert.equal(volumePlan("20"), undefined);
    assert.equal(volumePlan(101), undefined);
    assert.equal(volumePlan(Number.NaN), undefined);

    const stale = volumePlan(0);
    value = 55;
    assert.equal(stale.previous, 42);
    assert.equal(stale.isUnchanged(), false);
    assert.equal(stale.begin(), null);
    assert.deepEqual(writes, []);

    const plan = volumePlan(0);
    assert.equal(plan.previous, 55);
    const operation = plan.begin();
    assert.deepEqual(writes[0].args, [id, "notificationVolume", 55, 0]);
    assert.equal(plan.begin(), null);
    foreground = "223456789012345678";
    onSwitch();
    assert.equal(await operation.result, "denied");
    operation.close();
    assert.equal(writes[0].closes, 1);
    assert.equal(plan.isUnchanged(), false);
    assert.equal(volumePlan(0), undefined);
});


test("prepares separate voice restores with Boolean values and binds each write to its approved provider", async () => {
    let account = "123456789012345678";
    let switched;
    const writes = [];
    const snapshots = {
        "Midnightcord-VoiceChannelLog": { logJoinLeave: true, logSoundboard: true, logMuteDeafen: false, logVideo: true, logStream: false, ignoreBlockedUsers: false, soundboardVolume: 0.5 },
        "Midnightcord-UserVoiceShow": { showInMemberList: true, showInMessages: true }
    };
    const module = registerWasmSettingsBackup({
        settings: {
            requestSidecarRead(id) { return { approved: Promise.resolve(true), read: () => snapshots[id], close() {} }; },
            requestSidecarWrite(...args) {
                const result = Promise.withResolvers();
                const record = { args, closed: 0, result };
                writes.push(record);
                return { result: result.promise, close() { record.closed++; result.resolve("denied"); } };
            }
        },
        ui: { currentPlace: () => ({ currentUserId: account }) },
        onAccountSwitch(handler) { switched = handler; },
        onUnload() {}
    });
    const restore = () => module.prepareWasmRestore({
        VoiceChannelLog: { logJoinLeave: "false", logMuteDeafen: false, logVideo: false, logStream: true, ignoreBlockedUsers: true, soundboardVolume: 0.75, undeclared: true },
        UserVoiceShow: { showInMemberList: false }
    });
    assert.deepEqual(restore(), []);
    module.buttons.find(button => button.label === "Inclure les réglages du journal vocal dans mes sauvegardes").onPress();
    await setImmediate();

    const [video, stream, blocked, preview] = restore();
    assert.deepEqual(restore().map(plan => plan.key), ["sunbirdVoiceLogVideo", "sunbirdVoiceLogStream", "sunbirdVoiceLogIgnoreBlocked", "sunbirdVoiceLogVolume"]);
    assert.equal(preview.preview, "Journal vocal · Volume de l’aperçu du soundboard · 0.5 → 0.75");
    assert.equal(preview.previous, 0.5);
    assert.equal(blocked.preview, "Journal vocal · Ignorer les utilisateurs bloqués · désactivé → activé");
    assert.equal(blocked.previous, false);
    assert.equal(video.preview, "Journal vocal · Caméras · activé → désactivé");
    const running = video.begin();
    assert.equal(stream.begin(), null);
    assert.deepEqual(writes[0].args, ["Midnightcord-VoiceChannelLog", "logVideo", true, false]);
    writes[0].result.resolve("applied");
    assert.equal(await running.result, "applied");
    running.close();

    module.buttons.find(button => button.label === "Inclure les réglages de l’état vocal dans mes sauvegardes").onPress();
    await setImmediate();
    const members = restore().find(plan => plan.key === "sunbirdVoiceShowMembers");
    const memberWrite = members.begin();
    assert.deepEqual(writes[1].args, ["Midnightcord-UserVoiceShow", "showInMemberList", true, false]);
    account = "223456789012345678";
    switched();
    assert.equal(await memberWrite.result, "denied");
    assert.deepEqual(writes.map(write => write.closed), [1, 1]);
    assert.deepEqual(restore(), []);
});
