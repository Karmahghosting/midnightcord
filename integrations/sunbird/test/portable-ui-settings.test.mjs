/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerCloudSettingsImport } from "../cloud-settings-import.mts";
import { registerDeclutter } from "../declutter.mts";
import { registerDisableCallIdle } from "../disable-call-idle.mts";
import { registerNoPendingCount } from "../no-pending-count.mts";
import preferencesModule from "../preferences.ts";

const { mergeSunbirdDirectPreferences, mergeSunbirdPreferences, readSunbirdDirectPreferences, readSunbirdPreferencesFromObject } = preferencesModule;
const account = "1290070000000000001";

function fixture(preferences = {}, writable = true) {
    const values = {};
    const definitions = {};
    const states = {};
    const hidden = new Set();
    const badges = new Set();
    const timers = new Set();
    const previews = [];
    const replies = [];
    const copies = [];
    let command;
    function activate(set, key) {
        set.add(key);
        return () => { set.delete(key); };
    }

    const host = {
        platform: "windows",
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) {
                    definitions[key] = spec;
                    values[key] = spec.default;
                    Object.defineProperty(states, key, {
                        get: () => values[key],
                        ...(writable && { set(value) { values[key] = value; } })
                    });
                }
                return states;
            }
        },
        commands: { register(registered) { command = registered; } },
        ui: {
            hide: id => activate(hidden, id),
            hideCount: count => activate(badges, count),
            disableCallIdle: timer => activate(timers, timer),
            copy(text) { copies.push(JSON.parse(text)); },
            showSheet(sheet) {
                const pending = Promise.withResolvers();
                previews.push({ sheet, confirm: pending.resolve });
                return pending.promise;
            }
        },
        onAccountSwitch() { },
        onUnload() { }
    };

    registerDeclutter(host, preferences.Declutter).refresh();
    registerNoPendingCount(host, preferences.NoPendingCount).refresh();
    registerDisableCallIdle(host, preferences.DisableCallIdle).refresh();
    const importer = registerCloudSettingsImport(host, definitions, states);

    return {
        hidden, badges, timers, previews, replies,
        restore(plugins) {
            return command.execute("", {
                currentUserId: account,
                options: { fichier: { data: Buffer.from(JSON.stringify({ plugins })) } },
                reply(message) { replies.push(message); return "fixture-reply"; }
            });
        },
        copy() {
            importer.buttons[0].onPress();
            return copies.at(-1);
        }
    };
}

test("boots native UI preferences from Classic data and copies canonical portable options", () => {
    const preferences = readSunbirdPreferencesFromObject({
        plugins: {
            Declutter: {
                enabled: true, removeGiftButton: false, removeShopAboveDM: true,
                removeQuestsAboveDM: true, removeQuestsAboveDms: false, removeProfileEffect: false
            },
            NoPendingCount: { enabled: true, hideFriendRequestsCount: false, hideMessageRequestsCount: true, hidePremiumOffersCount: true },
            DisableCallIdle: { enabled: false }
        }
    });
    assert.deepEqual(preferences, {
        Declutter: { enabled: true, removeGiftButton: false, removeShopAboveDms: true, removeQuestsAboveDms: false },
        NoPendingCount: { enabled: true, hideFriendRequestsCount: false, hideMessageRequestsCount: true },
        DisableCallIdle: { enabled: false }
    });
    const tool = fixture(preferences);
    assert.deepEqual([...tool.hidden], ["dm.nitro", "dm.shop"]);
    assert.deepEqual([...tool.badges], ["messageRequests"]);
    assert.equal(tool.timers.size, 0);
    assert.deepEqual(tool.copy(), { plugins: preferences });
});

test("restores and re-exports only equivalent options on the writable SDK", async () => {
    const tool = fixture();
    const pending = tool.restore({
        Declutter: { enabled: true, removeGiftButton: false, removeShopAboveDms: true, removeQuestsAboveDM: true, removeNameplate: false },
        NoPendingCount: { enabled: true, hideFriendRequestsCount: false, hidePremiumOffersCount: true },
        DisableCallIdle: { enabled: true }
    });
    assert.deepEqual([...tool.hidden], []);
    assert.equal(tool.previews.length, 1);
    tool.previews[0].confirm(0);
    await pending;
    assert.deepEqual([...tool.hidden], ["dm.nitro", "dm.shop", "dm.quests"]);
    assert.deepEqual([...tool.badges], ["messageRequests"]);
    assert.deepEqual([...tool.timers], ["dmCall", "guildAfk"]);

    assert.deepEqual(tool.copy().plugins, {
        Declutter: { enabled: true, removeGiftButton: false, removeShopAboveDms: true, removeQuestsAboveDms: true },
        NoPendingCount: { enabled: true, hideFriendRequestsCount: false, hideMessageRequestsCount: true },
        DisableCallIdle: { enabled: true }
    });
});

test("readonly SDK settings still export but an import leaves active UI choices alone", async () => {
    const tool = fixture({ NoPendingCount: { enabled: true, hideMessageRequestsCount: false } }, false);
    await tool.restore({ NoPendingCount: { hideFriendRequestsCount: false, hideMessageRequestsCount: true } });
    assert.equal(tool.previews.length, 0);
    assert.match(tool.replies[0], /Aucun réglage modifiable/);
    assert.deepEqual([...tool.badges], ["friendRequests"]);
    assert.deepEqual(tool.copy().plugins.NoPendingCount, {
        enabled: true, hideFriendRequestsCount: true, hideMessageRequestsCount: false
    });
});

test("merges sparse Cloud changes with legacy aliases and unsupported options preserved", () => {
    const remote = {
        Declutter: { removeShopAboveDM: false, removeQuestsAboveDM: true, removeProfileEffect: true, removeGiftButton: true },
        NoPendingCount: { hideFriendRequestsCount: true, hideMessageRequestsCount: false, hidePremiumOffersCount: false },
        DisableCallIdle: { enabled: true }
    };
    const patch = readSunbirdPreferencesFromObject({
        plugins: {
            Declutter: { removeShopAboveDM: true, removeQuestsAboveDms: "false", removeQuestsAboveDM: false, removeGiftButton: "false" },
            NoPendingCount: { hideFriendRequestsCount: false, hidePremiumOffersCount: true },
            DisableCallIdle: { enabled: false }
        }
    }, { preserveMissing: true });
    assert.deepEqual(patch, {
        Declutter: { removeShopAboveDms: true },
        NoPendingCount: { hideFriendRequestsCount: false },
        DisableCallIdle: { enabled: false }
    });
    assert.equal(mergeSunbirdPreferences(remote, patch), 3);
    assert.deepEqual(remote, {
        Declutter: {
            removeShopAboveDM: false, removeQuestsAboveDM: true,
            removeProfileEffect: true, removeGiftButton: true, removeShopAboveDms: true
        },
        NoPendingCount: { hideFriendRequestsCount: false, hideMessageRequestsCount: false, hidePremiumOffersCount: false },
        DisableCallIdle: { enabled: false }
    });
    assert.equal(mergeSunbirdPreferences(remote, patch), 0);
});

test("keeps image address and quiet digest choices independent of device-specific options", () => {
    const remote = {
        ImageFilename: { showFullUrl: false, otherOption: 4 },
        QuietHours: { quietDigest: true, quietHoursEnabled: true, quietVipUsers: "fixture-local-users", quietStart: "22:30" }
    };
    const patch = readSunbirdPreferencesFromObject({ plugins: {
        ImageFilename: { showFullUrl: true, otherOption: 9 },
        QuietHours: { quietDigest: false, quietVipUsers: "fixture-ignored-users", quietStart: "27:00" }
    } }, { preserveMissing: true });
    assert.deepEqual(patch, { ImageFilename: { showFullUrl: true }, QuietHours: { quietDigest: false } });
    assert.equal(mergeSunbirdPreferences(remote, patch), 2);
    assert.deepEqual(remote, {
        ImageFilename: { showFullUrl: true, otherOption: 4 },
        QuietHours: { quietDigest: false, quietHoursEnabled: true, quietVipUsers: "fixture-local-users", quietStart: "22:30" }
    });
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: {
        ImageFilename: { showFullUrl: "true" }, QuietHours: { quietDigest: 1 }
    } }, { preserveMissing: true }), {});
});

test("the Classic narrator snapshot transfers its switches and exact cooldown markers with sparse changes", () => {
    const snapshot = { settings: { plugins: {
        VcNarrator: { enabled: true, announceSelfStream: true },
        VcNarratorCustom: {
            enabled: true, announceOthersMute: false, announceOthersDeafen: true,
            announceOthersStream: true, announceSelfStream: false, voice: "fixture-local-voice",
            userVoiceMap: "fixture-user-voice", joinMessage: "fixture-local-text", stateChangeCooldownMs: 250
        }
    } } };
    const choices = {
        announceOthersMute: false, announceOthersDeafen: true, announceOthersStream: true, announceSelfStream: false,
        stateChangeCooldownMs: 250
    };
    assert.deepEqual(readSunbirdPreferencesFromObject(snapshot), { VcNarratorCustom: choices });
    assert.deepEqual(readSunbirdDirectPreferences(snapshot), { VcNarratorCustom: choices });

    const sparse = readSunbirdDirectPreferences({ plugins: {
        VcNarratorCustom: { announceOthersMute: true, announceOthersStream: "false", enabled: false, stateChangeCooldownMs: 750 }
    } });
    assert.deepEqual(sparse, { VcNarratorCustom: { announceOthersMute: true } });
    for (const value of [0, 250, 500, 1000, 1500, 2500, 5000, 10_000]) {
        assert.deepEqual(readSunbirdDirectPreferences({ plugins: { VcNarratorCustom: { stateChangeCooldownMs: value } } }),
            { VcNarratorCustom: { stateChangeCooldownMs: value } });
    }
    for (const value of [-1, 0.5, 750, "250", 10_001, Infinity]) {
        assert.deepEqual(readSunbirdDirectPreferences({ plugins: { VcNarratorCustom: { stateChangeCooldownMs: value } } }), {});
    }
    assert.equal(mergeSunbirdDirectPreferences(snapshot.settings.plugins, sparse), 1);
    assert.equal(mergeSunbirdDirectPreferences(snapshot.settings.plugins, sparse), 0);
    assert.deepEqual(snapshot.settings.plugins, {
        VcNarrator: { enabled: true, announceSelfStream: true },
        VcNarratorCustom: {
            enabled: true, ...choices, announceOthersMute: true, voice: "fixture-local-voice",
            userVoiceMap: "fixture-user-voice", joinMessage: "fixture-local-text", stateChangeCooldownMs: 250
        }
    });
});
