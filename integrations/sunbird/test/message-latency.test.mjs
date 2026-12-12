/*
 * Midnightcord port of the MessageLatency plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerMessageLatency } from "../message-latency.mts";

const sent = 375_000_000_000;
const legacyAndroidOffset = 1_471_228_928;
const snowflake = time => (BigInt(time) << 22n).toString();

function fixture(ui = {}) {
    let accessory;
    let unload;
    let removes = 0;
    const settings = {};
    const module = registerMessageLatency({
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        },
        ui: {
            ...ui,
            addMessageAccessory(options) {
                accessory = options;
                return Object.assign(() => { removes++; }, { update() { } });
            }
        },
        onUnload(callback) { unload = callback; }
    }, { enabled: true });

    return {
        module, settings, accessory, unload, getRemoves: () => removes,
        label(delta, messageOverrides = {}, context = {}) {
            const message = {
                id: snowflake(sent + delta), nonce: snowflake(sent),
                author: { id: "123456789012345678" }, ...messageOverrides
            };
            return accessory.render({ messageId: message.id, message, ...context });
        }
    };
}

test("rounds the signed delay before checking the Classic threshold", () => {
    const { settings, label } = fixture();
    assert.match(label(1_500), /2 s$/);
    assert.equal(label(-1_500), undefined);
    assert.match(label(-2_500), /^Horloge.*2 s$/);

    settings.messageLatencyShowMillis = true;
    assert.equal(label(1_500), undefined);
    assert.match(label(-2_500), /^Horloge.*2\.5 s$/);

    settings.messageLatencyThreshold = 0;
    assert.match(label(0), /0 s$/);
});

test("corrects the historical Android offset independently of the indicator switch", () => {
    const { settings, label } = fixture();
    assert.equal(label(-legacyAndroidOffset), "Ancien client Android probable");
    assert.match(label(-legacyAndroidOffset + 2_800), /2 s · ancien client Android probable$/);

    settings.messageLatencyShowMillis = true;
    assert.match(label(-legacyAndroidOffset + 2_800), /2\.8 s · ancien client Android probable$/);
    assert.match(label(-legacyAndroidOffset + 86_400_000), /· ancien client Android probable$/);
    assert.doesNotMatch(label(-legacyAndroidOffset + 86_400_001), /ancien client Android/);

    settings.messageLatencyDetectLegacy = false;
    assert.equal(label(-legacyAndroidOffset), undefined);
    assert.match(label(-legacyAndroidOffset + 2_800), /2\.8 s$/);
});

test("uses a verified cached message nonce and account when hiding the sender's own indicator", () => {
    const native = { isNativeDesktopMessageAccessory: true };
    assert.equal(fixture(native).module, undefined);
    const { label, settings, accessory, unload, getRemoves } = fixture({ ...native, supportsMessageAccessoryHeader: true });
    assert.equal(accessory.placement, "header");
    assert.equal(accessory.render({ messageId: snowflake(sent) }), undefined);
    assert.equal(label(2_000, {}, { messageId: snowflake(sent + 1_000) }), undefined);
    assert.equal(label(2_000, { nonce: Number(snowflake(sent)) }), undefined);
    assert.equal(label(2_000, { nonce: snowflake(sent) + "\n" }), undefined);
    settings.messageLatencyIgnoreSelf = true;
    assert.equal(label(2_000), undefined);
    assert.equal(label(2_000, {}, { currentUserId: "123456789012345678" }), undefined);
    assert.match(label(2_000, {}, { currentUserId: "123456789012345679" }), /2 s$/);
    unload();
    assert.equal(getRemoves(), 1);
    assert.equal(label(2_000, {}, { currentUserId: "123456789012345679" }), undefined);
});
