/* SPDX-License-Identifier: GPL-3.0-or-later */
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerDontRoundMyTimestamps } from "../dont-round-my-timestamps.mts";

const now = Date.parse("2024-02-29T12:00:00Z");
const id = "123456789012345678", channel = "234567890123456789";
const tag = time => "<t:" + time / 1000 + ":R>";

function fixture(enabled = true) {
    const settings = {}, timers = [];
    let item, change, unload;
    let updates = 0, removed = 0;
    registerDontRoundMyTimestamps({
        settings: { define(schema) {
            settings.dontRoundMyTimestampsEnabled = schema.dontRoundMyTimestampsEnabled.default;
            change = schema.dontRoundMyTimestampsEnabled.onChange;
            return settings;
        } },
        ui: { addMessageAccessory(spec) {
            item = spec;
            return Object.assign(() => removed++, { update() { updates++; } });
        } },
        sleep(delay) { assert.equal(delay, 60000); return new Promise(resolve => timers.push(resolve)); },
        onUnload(fn) { unload = fn; }
    }, { enabled }, () => now);
    return {
        settings, timers, change, unload, counts: () => [updates, removed],
        render(content, overrides = {}) {
            return item.render({ messageId: id, channelId: channel, message: { id, channel_id: channel, content, ...overrides } })?.text;
        }
    };
}

test("completed units are floored equally into the past and future", () => {
    const { render } = fixture();
    for (const [seconds, text] of [[119, "1 minute"], [7199, "1 heure"], [86399, "23 heures"], [172799, "1 jour"]]) {
        assert.equal(render(tag(now - seconds * 1000)), "Il y a " + text);
        assert.equal(render(tag(now + seconds * 1000)), "Dans " + text);
    }
    assert.equal(render(tag(now)), "À l’instant");
    assert.equal(render(tag(now + 1000)), "Dans moins d’une minute");
});

test("calendar anniversaries handle leap years and the final day of February", () => {
    const { render } = fixture();
    assert.equal(render(tag(Date.parse("2016-07-12T12:00Z"))), "Il y a 7 ans");
    assert.equal(render(tag(Date.parse("2024-01-31T12:00Z"))), "Il y a 1 mois");
    assert.equal(render(tag(Date.parse("2024-01-31T12:01Z"))), "Il y a 28 jours");
    assert.equal(render(tag(Date.parse("2025-02-28T12:00Z"))), "Dans 1 an");
});

test("does not expose hidden, mismatched, escaped or non-relative content", () => {
    const { render, timers } = fixture();
    const t = tag(now);
    for (const content of ["||" + t + "||", "\u0060" + t + "\u0060", "\\" + t, "<t:123:F>", "<t:999999999999:R>", "a".repeat(4000) + t])
        assert.equal(render(content), undefined);
    for (const row of [{ id: channel }, { channel_id: id }, { flags: 64 }, { type: 6 }, { deleted: true }, { hidden: true }, { redacted: true }])
        assert.equal(render(t, row), undefined);
    assert.equal(timers.length, 0);
});

test("keeps visible relative timestamps alongside code, links and spoilers", () => {
    const { render } = fixture();
    const visible = tag(now - 3600_000);
    const hidden = tag(now + 3600_000);
    for (const skip of ["||" + hidden + "||", "\u0060" + hidden + "\u0060", "https://example.org/" + hidden, "\\" + hidden]) {
        assert.equal(render(skip + " " + visible), "Il y a 1 heure");
    }
    assert.equal(render(visible + " ||" + hidden), "Il y a 1 heure");
    assert.equal(render("[lien](https://example.org/" + hidden + ")"), undefined);
});

test("only three unique tags are shown and one timer is shared until the next render", async () => {
    const f = fixture(false);
    assert.equal(f.render(tag(now)), undefined);
    f.settings.dontRoundMyTimestampsEnabled = true;
    f.change();
    const tags = [0, 0, 1, 2, 3].map(offset => tag(now - offset * 60000)).join(" ");
    assert.equal(f.render(tags), "À l’instant · Il y a 1 minute · Il y a 2 minutes");
    f.render(tags);
    assert.equal(f.timers.length, 1);
    f.timers.shift()();
    await Promise.resolve();
    assert.deepEqual(f.counts(), [2, 0]);
    assert.equal(f.timers.length, 0);
    f.render(tags);
    f.unload();
    f.timers.shift()();
    await Promise.resolve();
    assert.deepEqual(f.counts(), [2, 1]);
    assert.equal(f.render(tags), undefined);
});
