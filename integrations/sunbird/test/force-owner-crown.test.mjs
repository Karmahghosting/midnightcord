/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { registerForceOwnerCrown } from "../force-owner-crown.mts";

const account = "10000000000000001";
const otherAccount = "10000000000000002";
const owner = "1134567890123456789";
const normalAuthor = "10000000000000003";
const channel = "10000000000000004";
const guild = "10000000000000005";
const messageId = "10000000000000006";
const otherGuild = "10000000000000007";

const pad = id => id.padStart(20, "0");
const composite = (left, right) => pad(left) + ":" + pad(right);
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const queries = [];
    const redraws = [];
    const timers = [];
    let enabled = false;
    let settings, accessory, onAccountSwitch, onUnload;
    const host = {
        settings: { define(schema) {
            settings = schema;
            enabled = schema.forceOwnerCrownEnabled.default;
            return { get forceOwnerCrownEnabled() { return enabled; } };
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAccessory(descriptor) {
                accessory = descriptor;
                return Object.assign(() => redraws.push("removed"), { update: () => redraws.push("updated") });
            }
        },
        stores: { async sql(...args) { queries.push(args); return [{ id: messageId }]; } },
        sleep(delay) { return new Promise(resolve => timers.push({ delay, resolve })); },
        onAccountSwitch(callback) { onAccountSwitch = callback; },
        onUnload(callback) { onUnload = callback; }
    };
    return {
        host, place, queries, redraws, timers,
        get accessory() { return accessory; },
        get settings() { return settings; },
        toggle(value) { enabled = value; settings.forceOwnerCrownEnabled.onChange(); },
        switchTo(value) { onAccountSwitch(value); },
        unload() { onUnload(); },
        draw(id = messageId, extra) { return Promise.resolve(accessory.render({ messageId: id, ...extra })); }
    };
}

function withDatabase(testContext) {
    const f = fixture();
    const db = new DatabaseSync(":memory:");
    testContext.after(() => db.close());
    for (const table of ["meta", "channels", "guilds", "messages"]) {
        db.exec(`CREATE TABLE ${table} (k TEXT NOT NULL PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID`);
    }
    const add = (table, key, value) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(key, Buffer.from(JSON.stringify(value)));
    f.host.stores.sql = async (query, ...values) => {
        f.queries.push([query, ...values]);
        return db.prepare(query).all(Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value])));
    };
    add("meta", "me", { id: account });
    add("guilds", pad(guild), { properties: { owner_id: owner } });
    add("channels", composite(guild, channel), { id: channel, type: 0 });
    const make = ({ id = messageId, channelId = channel, authorId = owner, ...extra } = {}) => {
        add("messages", composite(channel, id), { id, channel_id: channelId, author: { id: authorId }, type: 0, ...extra });
        return id;
    };
    return { ...f, add, make, f };
}

test("registers an opt-in native accessory with required capabilities and removes it on unload", async () => {
    const f = fixture();
    assert.equal(registerForceOwnerCrown({ ...f.host, stores: undefined }), undefined);
    assert.equal(registerForceOwnerCrown(f.host).title, "Couronne du propriétaire");
    assert.equal(f.settings.forceOwnerCrownEnabled.default, false);
    assert.equal(f.accessory.placement, "header");
    assert.equal(await f.draw(), undefined);
    assert.equal(f.queries.length, 0);
    f.toggle(true);
    assert.match((await f.draw()).text, /Propriétaire/);
    f.unload();
    assert.equal(f.redraws.at(-1), "removed");
    assert.equal(await f.draw(), undefined);
});

test("uses the actual account-bound SQLite cache, with no message context, and crowns only the visible owner's messages", async t => {
    const db = withDatabase(t);
    const { f, make } = db;
    registerForceOwnerCrown(f.host, { enabled: true });
    const otherMessage = "10000000000000008";
    const webhook = "10000000000000009";
    const elsewhere = "10000000000000010";
    const hidden = "10000000000000011";
    const reply = "10000000000000012";
    make();
    make({ id: otherMessage, authorId: normalAuthor });
    make({ id: webhook, webhook_id: owner });
    make({ id: elsewhere, channelId: otherGuild });
    make({ id: hidden, flags: 1 << 6 });
    make({ id: reply, type: 19, guild_id: guild });
    const results = await Promise.all([messageId, otherMessage, webhook, elsewhere, hidden, reply].map(id => f.draw(id)));
    assert.deepEqual(results.map(Boolean), [true, false, false, false, false, true]);
    assert.match(results[0].icons[0].svg, /<svg/);
    assert.equal(f.queries.length, 1);
    assert.deepEqual(f.queries[0].slice(1, 6), [account, composite(guild, channel), channel, guild, pad(guild)]);
    assert.doesNotMatch(f.queries[0][0], /\$\.content/);
});

test("withholds the crown when guild, channel, account, visibility or ownership evidence changes", async t => {
    const changes = [
        ["meta", "me", { id: otherAccount }],
        ["guilds", pad(guild), { properties: { id: otherGuild, owner_id: owner } }],
        ["guilds", pad(guild), { id: otherGuild, properties: { id: guild, owner_id: owner } }],
        ["guilds", pad(guild), { id: guild, owner_id: normalAuthor, properties: { id: guild, owner_id: owner } }],
        ["guilds", pad(guild), { properties: { id: guild, owner_id: "123" } }],
        ["channels", composite(guild, channel), { id: channel, type: 3 }],
        ["channels", composite(guild, channel), { id: channel, type: 0, guild_id: otherGuild }],
        ["channels", composite(guild, channel), { id: channel, type: 0, flags: 1 << 17 }]
    ];
    for (const [table, key, replacement] of changes) {
        const { f, add, make } = withDatabase(t);
        registerForceOwnerCrown(f.host, { enabled: true });
        make({ authorId: replacement?.properties?.owner_id === "123" ? "123" : owner });
        add(table, key, replacement);
        assert.equal(await f.draw(), undefined);
        f.unload();
    }
});

test("deduplicates message reads and caps each SQL batch, then refreshes a transferred owner", async t => {
    const { f, add, make } = withDatabase(t);
    registerForceOwnerCrown(f.host, { enabled: true });
    make();
    const ids = Array.from({ length: 60 }, (_, i) => "10000000000000" + String(100 + i));
    for (const id of ids) make({ id });
    const batch = await Promise.all([messageId, messageId, ...ids].map(id => f.draw(id)));
    assert.ok(batch.every(item => item?.text));
    assert.deepEqual(f.queries.map(query => (query.length - 6) / 2), [24, 24, 13]);
    assert.equal(f.timers.length, 1);
    add("guilds", pad(guild), { properties: { id: guild, owner_id: normalAuthor } });
    f.timers[0].resolve();
    await flush();
    assert.equal(f.redraws.at(-1), "updated");
    assert.equal(await f.draw(), undefined);
    assert.equal(f.queries.length, 4);
    f.unload();
});

test("drops in-flight and future callbacks from a previous scope and refuses private or mismatched contexts", async () => {
    const f = fixture();
    const pending = Promise.withResolvers();
    f.host.stores.sql = (...args) => { f.queries.push(args); return pending.promise; };
    registerForceOwnerCrown(f.host, { enabled: true });
    assert.equal(await f.draw(messageId, { channelId: otherGuild }), undefined);
    assert.equal(await f.draw(messageId, { currentUserId: otherAccount }), undefined);
    assert.equal(await f.draw(messageId, { message: { id: messageId, channel_id: otherGuild } }), undefined);
    f.place.guildId = null;
    assert.equal(await f.draw(), undefined);
    assert.equal(f.queries.length, 0);
    f.place.guildId = guild;
    const result = f.draw();
    await flush();
    assert.equal(f.queries.length, 1);
    f.switchTo(otherAccount);
    assert.equal(await result, undefined);
    assert.equal(await f.draw(), undefined, "a lagging place cannot submit another query for the previous account");
    pending.resolve([{ id: messageId }]);
    await flush();
    assert.equal(f.queries.length, 1);
    f.unload();
});
