/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { createMemberVoiceCount } from "../member-count-voice.mts";

const home = "100000000000000001";
const second = "100000000000000002";
const firstGuest = "100000000000000003";
const secondGuest = "100000000000000004";
const guild = "200000000000000001";
const secondGuild = "200000000000000002";
const voice = "300000000000000001";
const stage = "300000000000000002";
const hidden = "300000000000000003";
const text = "300000000000000004";
const notDrawn = "300000000000000005";
const wrongGuild = "300000000000000006";
const key = (server, id) => server.padStart(20, "0") + ":" + id.padStart(20, "0");

function fixture(t, { enabled = true, supports = true, delayQuery, invalidRemoval = false } = {}) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB)");
    function put(table, k, row) {
        database.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(k, JSON.stringify(row));
    }
    const owner = id => put("meta", "me", { id });
    const channel = (id, fields = {}, server = guild) => put("channels", key(server, id), { id, type: 2, guild_id: server, ...fields });
    owner(home);
    channel(voice);
    channel(stage, { type: 13 });
    channel(hidden, { flags: 1 << 17 });
    channel(text, { type: 0 });
    channel(notDrawn);
    channel(wrongGuild, { guild_id: secondGuild });

    const draws = [];
    const updates = [];
    const renders = [];
    const queries = [];
    const sleeps = [];
    const observers = new Map();
    const gateway = {
        guildCreate: "initial", voiceStateUpdate: "voice", voiceStateUpdateBatch: "batch",
        guildDelete: "guild-delete", guildRoleUpdate: "role-update", guildMemberUpdate: "member-update",
        channelUpdate: "channel-update", channelDelete: "channel-delete", ready: "ready"
    };
    let active = enabled;
    let place = { currentUserId: home, guildId: guild };
    let accountSwitch;
    let unload;
    const feature = createMemberVoiceCount({
        platform: "windows",
        ui: {
            supportsVisibleChannelDecorationContext: supports,
            currentPlace: () => ({ ...place }),
            addChannelDecoration(options) {
                assert.equal(options.observeVisible, true);
                assert.equal(options.side, "end");
                const entry = { ...options, closed: false };
                draws.push(entry);
                return Object.assign(() => { entry.closed = true; }, invalidRemoval ? {} : {
                    update(id) {
                        updates.push(id);
                        if (id) renders.push({ id, text: options.render({ channelId: id }) });
                    }
                });
            }
        },
        gateway,
        hook(signal, handler) { observers.set(signal, handler.after); },
        stores: { async sql(query, id, proof, server) {
            queries.push([id, JSON.parse(proof), server]);
            if (delayQuery) await delayQuery();
            return database.prepare(query).all({ "?1": id, "?2": proof, "?3": server });
        } },
        sleep(ms) { return new Promise(resolve => sleeps.push({ ms, resolve })); },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; }
    }, () => active);
    feature?.refresh();

    return {
        feature, draws, updates, renders, queries, sleeps, owner, channel,
        draw(id, actor = place.currentUserId) { return draws.at(-1)?.render({ channelId: id, currentUserId: actor, visible: true }); },
        read(id) { return draws.at(-1)?.render({ channelId: id }); },
        observe(signal, payload, ok = true) { observers.get(signal)?.(payload, ok); },
        select(value) { place = value; },
        switchTo(value) { place = { ...place, currentUserId: value }; accountSwitch(value); },
        enable(value) { active = value; feature?.refresh(); },
        unload() { unload(); }
    };
}

function initial(...voiceStates) { return { id: guild, voice_states: voiceStates }; }
function state(user, channel, server = guild) { return { user_id: user, channel_id: channel, guild_id: server }; }

test("the server summary includes only proven visible seeded voice rooms and drops incomplete totals", async t => {
    const f = fixture(t);
    const scope = { accountId: home, guildId: guild };
    const summary = () => f.feature.visibleTotal(scope);
    f.draw(voice);
    f.draw(stage);
    f.draw(hidden);
    f.draw(text);
    assert.equal(summary(), undefined);
    await setImmediate();
    assert.equal(summary(), undefined);
    f.observe("initial", initial(state(home, voice), state(firstGuest, stage), state(secondGuest, hidden)));
    assert.deepEqual(summary(), { count: 2, rooms: 2 });
    assert.equal(f.feature.visibleTotal({ ...scope, accountId: second }), undefined);
    assert.equal(f.feature.visibleTotal({ ...scope, guildId: secondGuild }), undefined);
    f.observe("voice", state(firstGuest, hidden));
    assert.deepEqual(summary(), { count: 1, rooms: 2 });
    f.draw(notDrawn);
    assert.equal(summary(), undefined);
    await setImmediate();
    assert.equal(summary(), undefined);
    f.observe("initial", initial());
    assert.deepEqual(summary(), { count: 0, rooms: 3 });
    f.observe("channel-update", { id: voice });
    assert.equal(summary(), undefined);
});

test("requires native visible-row proof and fails closed before counting any voice deltas", async t => {
    const unsupported = fixture(t, { supports: false });
    assert.equal(unsupported.feature, undefined);
    const disabled = fixture(t, { enabled: false });
    assert.deepEqual(disabled.draws, []);
    const badRemoval = fixture(t, { invalidRemoval: true });
    assert.ok(badRemoval.draws[0].closed);
    assert.equal(badRemoval.draw(voice), null);

    const f = fixture(t);
    assert.equal(f.read(voice), null);
    assert.equal(f.draw(notDrawn, second), null);
    assert.equal(f.draw(voice), null);
    await setImmediate();
    f.observe("voice", state(firstGuest, voice));
    assert.equal(f.read(voice), null);
    assert.deepEqual(f.queries, [[home, [[voice, key(guild, voice)]], guild]]);
});

test("uses a full current-guild snapshot, excludes hidden or unobserved data and updates visible counts", async t => {
    const f = fixture(t);
    for (const id of [voice, stage, hidden, text, wrongGuild]) f.draw(id);
    await setImmediate();
    f.observe("initial", initial(
        state(home, voice), state(firstGuest, voice, undefined), state(secondGuest, stage),
        state("100000000000000005", hidden), state("100000000000000006", notDrawn), state("100000000000000007", wrongGuild)
    ));
    assert.equal(f.read(voice), "2 en vocal");
    assert.equal(f.read(stage), "1 en vocal");
    assert.equal(f.read(hidden), null);
    assert.equal(f.read(text), null);
    assert.equal(f.read(wrongGuild), null);

    f.observe("voice", state(firstGuest, hidden));
    assert.equal(f.read(voice), "1 en vocal");
    assert.equal(f.read(hidden), null);
    f.observe("batch", { guild_id: guild, voice_states: [state(secondGuest, voice), state(home, null)] });
    assert.equal(f.read(voice), "1 en vocal");
    assert.equal(f.read(stage), null);
    assert.ok(f.renders.some(row => row.id === stage && row.text === null));
    assert.ok(!f.updates.includes(hidden));

    f.draw(notDrawn);
    await setImmediate();
    f.observe("voice", state("100000000000000008", notDrawn));
    assert.equal(f.read(notDrawn), null);
    f.observe("initial", initial(state("100000000000000008", notDrawn)));
    assert.equal(f.read(notDrawn), "1 en vocal");
});

test("an invalid snapshot or contradictory update removes counts without showing a partial total", async t => {
    const f = fixture(t);
    f.draw(voice);
    await setImmediate();
    f.observe("initial", initial(state(home, voice)), false);
    f.observe("initial", { ...initial(state(home, voice)), id: secondGuild });
    assert.equal(f.read(voice), null);
    f.observe("initial", initial(state(home, voice)));
    f.observe("voice", state(firstGuest, voice, secondGuild));
    assert.equal(f.read(voice), "1 en vocal");
    f.observe("batch", { guild_id: guild, voice_states: [state(firstGuest, voice), { user_id: secondGuest }] });
    assert.equal(f.read(voice), null);
    f.observe("initial", initial(state(home, voice)));
    f.observe("initial", initial(state(home, voice), state(home, voice)));
    f.observe("voice", state(firstGuest, voice));
    assert.equal(f.read(voice), null);
    f.observe("initial", initial(state(home, voice)));
    f.observe("channel-update", { id: voice });
    assert.equal(f.read(voice), null);
});

test("pending visibility results never publish across account changes or disabling", async t => {
    const pending = Promise.withResolvers();
    const f = fixture(t, { delayQuery: () => pending.promise });
    f.draw(voice);
    await setImmediate();
    f.observe("initial", initial(state(home, voice)));
    f.switchTo(second);
    f.owner(second);
    pending.resolve();
    await setImmediate();
    assert.equal(f.read(voice), null);
    f.draw(voice);
    await setImmediate();
    f.observe("initial", initial(state(second, voice)));
    assert.equal(f.read(voice), "1 en vocal");
    f.enable(false);
    assert.ok(f.draws[0].closed);
    assert.equal(f.read(voice), null);
    f.enable(true);
    assert.equal(f.draws.length, 2);
    assert.equal(f.read(voice), null);
    const checked = f.queries.length;
    assert.equal(f.draws[0].render({ channelId: stage, currentUserId: second, visible: true }), null);
    await setImmediate();
    assert.equal(f.queries.length, checked);
    f.unload();
    assert.ok(f.draws[1].closed);
});

test("bound guild navigation clears the native row before its timer can repaint old values", async t => {
    const f = fixture(t);
    f.draw(voice);
    await setImmediate();
    f.observe("initial", initial(state(home, voice)));
    assert.equal(f.read(voice), "1 en vocal");
    f.select({ currentUserId: home, guildId: secondGuild });
    f.sleeps.shift().resolve();
    await setImmediate();
    assert.equal(f.updates.at(-1), undefined);
    assert.equal(f.read(voice), null);
});
