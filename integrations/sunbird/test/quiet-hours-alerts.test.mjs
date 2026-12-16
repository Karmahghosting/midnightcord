/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerQuietHoursAlerts } from "../quiet-hours-alerts.mts";

const owner = "100000000000000001";
const another = "100000000000000002";
const sender = "100000000000000003";
const vip = "100000000000000004";
const first = "100000000000000005";
const second = "100000000000000006";

function fixture(quietDigest) {
    let activeAccount = owner;
    let now = new Date(2026, 11, 12, 23);
    let onSwitch;
    let onUnload;
    let fields;
    const settings = {};
    const scheduled = [];
    const toasts = [];
    const host = {
        settings: { define(schema) {
            fields = schema;
            Object.assign(settings, Object.fromEntries(Object.entries(schema).map(([key, spec]) => [key, spec.default])));
            return settings;
        } },
        ui: {
            currentPlace() { return { currentUserId: activeAccount }; },
            toast(message) { toasts.push(message); }
        },
        sleep(ms) {
            assert.equal(ms, 15_000);
            return new Promise(resolve => scheduled.push(resolve));
        },
        onAccountSwitch(listener) { onSwitch = listener; },
        onUnload(listener) { onUnload = listener; }
    };
    const { allowAlert } = registerQuietHoursAlerts(host, () => now, { quietDigest });
    return {
        host, scheduled, toasts, allowAlert, settings,
        set(key, value) { settings[key] = value; fields[key].onChange?.(value); },
        move(account) { activeAccount = account; },
        switchTo(account) { activeAccount = account; onSwitch(account); },
        at(hour, minute = 0) { now = new Date(2026, 11, 13, hour, minute); },
        unload() { onUnload(); },
        async tick() { scheduled.shift()?.(); await Promise.resolve(); }
    };
}

test("restores the Classic digest choice without enabling quiet hours, scheduling a summary, or emitting one", async () => {
    const f = fixture(false);
    assert.equal(f.settings.quietHoursAlertsDigest, false);
    assert.equal(f.settings.quietHoursAlertsEnabled, false);
    assert.equal(f.allowAlert(owner, sender, first), true);
    assert.deepEqual(f.scheduled, []);
    assert.deepEqual(f.toasts, []);

    f.set("quietHoursAlertsEnabled", true);
    assert.equal(f.allowAlert(owner, sender, first), false);
    assert.deepEqual(f.scheduled, []);
    f.set("quietHoursAlertsDigest", true);
    assert.deepEqual(f.toasts, []);
    assert.deepEqual(f.scheduled, []);

    assert.equal(f.allowAlert(owner, sender, second), false);
    f.at(8);
    f.set("quietHoursAlertsDigest", true);
    assert.deepEqual(f.toasts, []);
    await f.tick();
    assert.deepEqual(f.toasts, ["Heures calmes · alertes masquées pour 1 message."]);
});

test("quiet hours cover the local overnight interval, with VIPs and one count per message", async () => {
    const f = fixture();
    assert.equal(f.allowAlert(owner, sender, first), true);
    assert.equal(f.scheduled.length, 0);
    f.set("quietHoursAlertsEnabled", true);
    f.set("quietHoursAlertsVipUsers", `invalid, ${vip}`);
    assert.equal(f.allowAlert(owner, sender, first), false);
    assert.equal(f.allowAlert(owner, vip, second), true);
    f.at(7, 59);
    assert.equal(f.allowAlert(owner, sender, first), false);
    assert.equal(f.allowAlert(owner, sender, second), false);
    assert.equal(f.scheduled.length, 1);
    f.at(8);
    await f.tick();
    assert.deepEqual(f.toasts, ["Heures calmes · alertes masquées pour 2 messages."]);
    assert.equal(f.scheduled.length, 0);
    assert.equal(f.allowAlert(owner, sender, first), true);
});

test("disabling the summary or switching accounts clears in-memory counts", async () => {
    const f = fixture();
    f.set("quietHoursAlertsEnabled", true);
    assert.equal(f.allowAlert(owner, sender, first), false);
    f.set("quietHoursAlertsDigest", false);
    assert.equal(f.allowAlert(owner, sender, second), false);
    await f.tick();
    assert.equal(f.scheduled.length, 0);
    f.set("quietHoursAlertsDigest", true);
    assert.equal(f.allowAlert(owner, sender, first), false);
    f.switchTo(another);
    assert.equal(f.allowAlert(owner, sender, second), false);
    assert.equal(f.allowAlert(another, sender, first), false);
    f.at(8);
    await f.tick();
    assert.deepEqual(f.toasts, ["Heures calmes · alertes masquées pour 1 message."]);
});

test("an unconfirmed foreground account, disabled schedule and unloaded module expose no summary", async () => {
    const f = fixture();
    f.set("quietHoursAlertsEnabled", true);
    f.set("quietHoursAlertsStart", "25:00");
    assert.equal(f.allowAlert(owner, sender, first), true);
    f.set("quietHoursAlertsStart", "22:00");
    assert.equal(f.allowAlert(owner, sender, first), false);
    f.move(another);
    f.at(8);
    await f.tick();
    f.switchTo(owner);
    f.at(23);
    assert.equal(f.allowAlert(owner, sender, second), false);
    f.unload();
    f.at(8);
    await f.tick();
    assert.deepEqual(f.toasts, []);
});
