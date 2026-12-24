/* SPDX-License-Identifier: GPL-3.0-or-later */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { registerCleanChannelName } from "../clean-channel-name.mts";
import { logCacheKey } from "../message-log-cache-scope.mts";

const owner = "100000000000000001";
const guild = "200000000000000001";
const channelId = "300000000000000001";

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT);");
    db.prepare("INSERT INTO meta VALUES('me',?)").run(JSON.stringify({ id: owner }));
    const save = fields => db.prepare("INSERT OR REPLACE INTO channels VALUES(?,?)").run(logCacheKey(guild, channelId),
        JSON.stringify({ id: channelId, guild_id: guild, type: 0, name: "🎨│ᴅᴇꜱꜱɪɴ", ...fields }));
    save({});
    const settings = { cleanChannelNameEnabled: false };
    const events = {};
    const updates = [];
    let active, stop, change, switched, reads = 0;
    registerCleanChannelName({
        settings: { define(schema) { change = schema.cleanChannelNameEnabled.onChange; return settings; } },
        ui: {
            supportsChannelLabel: true,
            currentPlace: () => ({ currentUserId: owner, guildId: guild }),
            addChannelDecoration(options) {
                assert.equal(options.side, "label");
                active = options;
                return Object.assign(() => { active = undefined; }, { update(id) { updates.push(id); } });
            }
        },
        stores: { async sql(query, ...args) {
            reads++;
            return db.prepare(query).all(Object.fromEntries(args.map((value, i) => ["?" + (i + 1), value])));
        } },
        gateway: { channelUpdate: "update", channelDelete: "delete" },
        on(name, fn) { events[name] = fn; },
        onAccountSwitch(fn) { switched = fn; },
        onUnload(fn) { stop = fn; }
    });
    assert.equal(active, undefined);
    settings.cleanChannelNameEnabled = true;
    change();
    return {
        save, events, stop, switched, updates, reads: () => reads, label: () => active?.render({ channelId }),
        disable() { settings.cleanChannelNameEnabled = false; change(); }
    };
}

test("the native channel list renders a cached label, refreshes renamed rows and restores Discord on disable", async t => {
    const f = fixture(t);
    assert.equal(f.label(), null);
    assert.equal(f.label(), null);
    await setImmediate();
    assert.deepEqual(f.updates, [channelId]);
    assert.equal(f.label(), "dessin");
    assert.equal(f.reads(), 1);
    f.save({ name: "🎤|ʟᴀʙᴏ", type: 2 });
    f.events.update({ id: channelId });
    assert.equal(f.label(), null);
    await setImmediate();
    assert.equal(f.label(), "labo");
    f.disable();
    assert.equal(f.label(), undefined);
});

test("pending labels cannot cross account changes or survive deletion and unload", async t => {
    const f = fixture(t);
    f.label();
    f.switched();
    await setImmediate();
    assert.deepEqual(f.updates, []);
    f.save({ guild_id: owner });
    f.label();
    await setImmediate();
    assert.deepEqual(f.updates, []);
    f.save({ hidden: true });
    f.events.delete({ id: channelId });
    f.label();
    await setImmediate();
    assert.deepEqual(f.updates, [undefined]);
    f.save({});
    f.label();
    f.stop();
    await setImmediate();
    assert.equal(f.label(), undefined);
    assert.deepEqual(f.updates, [undefined]);
});
