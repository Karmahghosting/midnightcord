/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerNotificationVolumeBackup } from "../notification-volume-backup.mts";

test("a rejected approval from a previous account cannot close the active account's consent", async () => {
    let account = "123456789012345678";
    let onSwitch, onUnload;
    const requests = [];
    const module = registerNotificationVolumeBackup({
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
    assert.equal(read(), undefined);
    module.buttons[0].onPress();
    assert.equal(read(), undefined);
    account = "223456789012345678";
    onSwitch();
    assert.equal(requests[0].closes, 1);
    module.buttons[0].onPress();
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
