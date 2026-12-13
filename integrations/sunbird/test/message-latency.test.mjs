/*
 * Midnightcord port of the MessageLatency plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { registerMessageLatency } from "../message-latency.mts";

const sent = 375_000_000_000;
const legacyAndroidOffset = 1_471_228_928;
const snowflake = time => (BigInt(time) << 22n).toString();
const latencyCacheSql = readFileSync(new URL("../rendered-message-scope.sql", import.meta.url), "utf8")
    + readFileSync(new URL("../message-latency/src/cache.sql", import.meta.url), "utf8");

test("the WASM badge reads only visible message metadata from the verified foreground cache", t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages"]) db.exec(`CREATE TABLE ${table} (k TEXT PRIMARY KEY, v BLOB NOT NULL)`);
    const account = "123456789012345679";
    const guild = "223456789012345679";
    const channel = "323456789012345679";
    const author = "423456789012345679";
    const alternateGuild = "523456789012345679";
    const nonce = snowflake(sent);
    const message = snowflake(sent + 2000);
    const padded = id => id.padStart(20, "0");
    const pair = (first, second) => padded(first) + ":" + padded(second);
    const write = (table, key, data) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(key, Buffer.from(JSON.stringify(data)));
    const read = db.prepare(latencyCacheSql);
    read.setReturnArrays(true);
    const checked = (activeGuild = guild, activeAccount = account) => read.all({
        "?1": activeAccount, "?2": channel, "?3": activeGuild, "?4": JSON.stringify([message])
    });
    const server = { id: channel, guild_id: guild, type: 0 };
    const original = { id: message, guild_id: guild, channel_id: channel, nonce, type: 0, author: { id: author }, content: "unread payload" };
    write("meta", "me", { id: account });
    write("channels", pair(guild, channel), server);
    write("messages", pair(channel, message), original);
    assert.deepEqual(checked(), [[message, nonce, author]]);
    assert.deepEqual(checked(""), [[message, nonce, author]]);
    assert.deepEqual(checked(alternateGuild), []);
    assert.deepEqual(checked(guild, author), []);

    for (const patch of [{ flags: 64 }, { flags: 8 }, { author: { id: author, bot: true } }, { type: 6 },
        { channel_id: alternateGuild }, { guild_id: alternateGuild }, { nonce: "not a snowflake" }, { redacted: true }]) {
        write("messages", pair(channel, message), { ...original, ...patch });
        assert.deepEqual(checked(), []);
    }
    write("messages", pair(channel, message), original);
    write("channels", pair(guild, channel), { ...server, hidden: true });
    assert.deepEqual(checked(), []);
    write("channels", pair(guild, channel), server);
    write("channels", pair(alternateGuild, channel), { ...server, guild_id: alternateGuild });
    assert.deepEqual(checked(), []);
});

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
