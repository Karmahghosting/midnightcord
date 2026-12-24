/* SPDX-License-Identifier: GPL-3.0-or-later */
import assert from "node:assert/strict";
import { test } from "node:test";

import { registerShowSongName } from "../show-song-name.mts";

const account = "123456789012345678";
const guild = "223456789012345678";
const userId = "323456789012345678";
const song = { type: 2, name: "Spotify", details: "Orbit", state: "Artist", timestamps: { start: 100, end: 10000 } };
const event = { user: { id: userId }, guild_id: guild, status: "online", activities: [song] };

function fixture(enabled = true) {
    const hooks = {}, before = {}, ui = {}, renders = {}, draws = [], waits = [];
    let switchTo, unload, schema, foreground = account, time = 5000;
    const values = {};
    const mount = key => ({ render }) => {
        renders[key] = render;
        return Object.assign(() => { delete renders[key]; }, { update(id) { draws.push([key, id]); } });
    };
    const place = { currentUserId: account, guildId: guild };
    ui.currentPlace = () => place;
    ui.addMemberDecoration = mount("list");
    ui.addProfileSection = mount("profile");
    const plugin = registerShowSongName({
        ui, discord: { foregroundUser: () => foreground },
        sleep(ms) { assert.equal(ms, 15000); return new Promise(resolve => waits.push(resolve)); },
        settings: { define(spec) {
            schema = spec.showSongNameEnabled;
            values.showSongNameEnabled = schema.default;
            return values;
        } },
        gateway: { presenceUpdate: "presence", ready: "ready", guildMemberListUpdate: "members",
            readySupplemental: "supplemental", guildMembersChunk: "chunk" },
        hook(key, handler) { hooks[key] = handler.after; before[key] = handler.before; },
        onAccountSwitch(fn) { switchTo = fn; },
        onUnload(fn) { unload = fn; }
    }, { enabled }, () => time);
    plugin.refresh();
    return {
        hooks, before, renders, draws, waits, switchTo, unload, place,
        change(value) { values.showSongNameEnabled = value; schema.onChange(); },
        foreground(id) { foreground = id; },
        async expire() { time = 20000; waits.shift()(); await Promise.resolve(); }
    };
}

test("initial Spotify titles follow the active guild and disappear on a new member snapshot", () => {
    const f = fixture();
    const ready = { user: { id: account }, guilds: [{ id: guild, presences: [event] }] };
    f.hooks.ready({ ...ready, user: { id: userId } }, true);
    assert.equal(f.renders.list({ userId }), null);
    f.hooks.ready(ready, true);
    assert.equal(f.renders.list({ userId }), "♫ Orbit");
    f.place.guildId = userId;
    assert.equal(f.renders.list({ userId }), null);
    f.place.guildId = guild;
    const member = { user: { id: userId }, presence: { status: "online", activities: [] } };
    f.hooks.members({ guild_id: guild, ops: [{ op: "UPDATE", item: { member } }] }, true);
    assert.equal(f.renders.list({ userId }), null);
});

test("native Spotify status requests DETAILS locally without replacing artist metadata or duplicating the title", () => {
    const f = fixture();
    const other = { ...song, name: "Other", status_display_type: 1 };
    const track = { ...song, status_display_type: 1, timestamps: { start: "100", end: "10000" } };
    const original = { ...event, activities: [other, track], extra: "kept" };
    const updated = f.before.presence(original);
    assert.deepEqual(updated, { ...original, activities: [other, { ...track, status_display_type: 2 }] });
    assert.equal(track.status_display_type, 1);
    assert.equal(updated.activities[1].state, "Artist");
    assert.equal(f.before.presence(updated), undefined);
    f.hooks.presence(updated, true);
    assert.equal(f.renders.list({ userId }), null);
    assert.equal(f.renders.profile({ userId }), "♫ Orbit");
    f.hooks.presence(original, true);
    assert.equal(f.renders.list({ userId }), "♫ Orbit");
    assert.equal(f.draws.length, 4);
});

test("member list updates and chunks select the track only for matching users in the active guild", () => {
    const f = fixture();
    assert.equal(f.before.ready, undefined);
    assert.equal(f.before.supplemental, undefined);
    const presence = { status: "online", activities: [song] };
    const item = { member: { user: { id: userId }, presence } };
    const unrelated = { member: { user: { id: account }, presence: event } };
    const payload = { guild_id: guild, ops: [{ op: "SYNC", items: [unrelated, item] }, { op: "UPDATE", item }] };
    const updated = f.before.members(payload);
    assert.equal(updated.ops[0].items[0], unrelated);
    assert.equal(updated.ops[0].items[1].member.presence.activities[0].status_display_type, 2);
    assert.equal(updated.ops[1].item.member.presence.activities[0].status_display_type, 2);
    assert.equal(song.status_display_type, undefined);
    assert.equal(f.before.members({ ...payload, guild_id: userId }), undefined);
    const chunk = { guild_id: guild, presences: [event] };
    assert.equal(f.before.chunk(chunk).presences[0].activities[0].status_display_type, 2);
    assert.equal(f.before.chunk({ ...chunk, unsafe: Number.MAX_SAFE_INTEGER + 1 }), undefined);
});

test("native replacement ignores expired, malformed or unsafe rows and stops with the plugin", () => {
    const f = fixture();
    for (const patch of [
        { user: null }, { status: "offline" }, { guild_id: userId }, { extra: { id: Number.MAX_SAFE_INTEGER + 1 } },
        { activities: [{ ...song, timestamps: { end: "10" } }] }, { activities: [{ ...song, type: 0 }] },
        { activities: [{ ...song, details: "\u202einvalid" }] }, { activities: [{ ...song, status_display_type: 42 }] }
    ]) assert.equal(f.before.presence({ ...event, ...patch }), undefined);
    f.change(false);
    assert.equal(f.before.presence(event), undefined);
    f.change(true);
    f.foreground(userId);
    assert.equal(f.before.presence(event), undefined);
    f.foreground(account);
    f.unload();
    assert.equal(f.before.presence(event), undefined);
});

test("supplemental Spotify rows are bounded, scoped to READY and share one expiry timer", async () => {
    const f = fixture();
    const another = "423456789012345678";
    const track = { status: "online", activities: [song] };
    const merged = { guilds: [[{ ...track, user_id: userId }, { ...track, user_id: another }]] };
    f.hooks.ready({ user: { id: account }, guilds: [{ id: guild }] }, true);
    f.hooks.supplemental({ merged_presences: merged }, true);
    assert.equal(f.renders.list({ userId }), "♫ Orbit");
    assert.equal(f.renders.list({ userId: another }), "♫ Orbit");
    assert.equal(f.waits.length, 1);
    await f.expire();
    assert.equal(f.renders.list({ userId }), null);
    assert.equal(f.renders.list({ userId: another }), null);
    f.hooks.presence({ ...event, activities: [{ ...song, details: "x".repeat(1025), timestamps: undefined }] }, true);
    assert.equal(f.renders.list({ userId }), null);
});

test("Shows the track locally without modifying the artist, ignores unrelated applications", () => {
    const f = fixture();
    f.hooks.presence(event, true);
    for (const render of Object.values(f.renders)) assert.equal(render({ userId }), "♫ Orbit");
    assert.equal(song.state, "Artist");
    f.hooks.presence({ ...event, activities: [{ ...song, name: "Other" }] }, true);
    assert.equal(f.renders.list({ userId }), null);
    f.hooks.presence({ ...event, activities: [{ ...song, details: "\u202eText\r\n" }] }, true);
    assert.equal(f.renders.profile({ userId }), "♫ Text");
    f.hooks.presence({ ...event, status: "offline" }, true);
    assert.equal(f.renders.list({ userId }), null);
});

test("Uses one expiry task for all titles, skips redundant refreshes and drops expired songs", async () => {
    const f = fixture();
    for (let i = 0; i < 10; i++) f.hooks.presence(event, true);
    assert.equal(f.waits.length, 1);
    assert.equal(f.draws.length, 2);
    await f.expire();
    assert.equal(f.draws.length, 4);
    assert.equal(f.waits.length, 0);
    f.hooks.presence(event, true);
    assert.equal(f.renders.list({ userId }), null);
});

test("Only observes the selected account and guild, discards titles on READY or switch", () => {
    const f = fixture();
    f.hooks.presence({ ...event, guild_id: userId }, true);
    f.hooks.presence(event, false);
    assert.equal(f.renders.list({ userId }), null);
    f.hooks.presence(event, true);
    assert.equal(f.renders.list({ userId, currentUserId: userId }), null);
    f.foreground(userId);
    assert.equal(f.renders.list({ userId }), null);
    f.foreground(account);
    f.hooks.ready({}, true);
    assert.equal(f.renders.list({ userId }), null);
    f.hooks.presence(event, true);
    f.switchTo(userId);
    f.switchTo(account);
    assert.equal(f.renders.list({ userId }), null);
});

test("Can be enabled in settings, disabling and unloading remove both surfaces", () => {
    const f = fixture(false);
    f.hooks.presence(event, true);
    assert.deepEqual(f.renders, {});
    f.change(true);
    assert.equal(f.renders.list({ userId }), null);
    f.hooks.presence(event, true);
    f.change(false);
    assert.deepEqual(f.renders, {});
    f.change(true);
    assert.equal(f.renders.list({ userId }), null);
    f.unload();
    assert.deepEqual(f.renders, {});
});
