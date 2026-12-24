/* SPDX-License-Identifier: GPL-3.0-or-later */
import assert from "node:assert/strict";
import { test } from "node:test";

import { registerPlatformIndicators } from "../platform-indicators.mts";
import preferencesModule from "../preferences.ts";

const userId = "423456789012345679";
const account = "123456789012345678";
const guild = "323456789012345679";
const update = { guild_id: guild, status: "online", user: { id: userId }, client_status: { desktop: "online", mobile: "dnd" } };

function fixture(defaults = { enabled: true }) {
    const hooks = {}, settings = {}, renders = {}, draws = [];
    let schema, onSwitch, onUnload;
    const mount = key => ({ render }) => {
        renders[key] = render;
        return Object.assign(() => { delete renders[key]; }, { update(id) { draws.push([key, id]); } });
    };
    const place = { currentUserId: account, guildId: guild };
    let foreground = account;
    const plugin = registerPlatformIndicators({
        ui: {
            currentPlace: () => place, addMemberDecoration: mount("list"),
            addMessageHeaderDecoration: mount("messages"), addProfileSection: mount("profile")
        },
        discord: { foregroundUser: () => foreground },
        settings: { define(spec) {
            schema = spec;
            for (const [k, v] of Object.entries(spec)) settings[k] = v.default;
            return settings;
        } },
        gateway: { presenceUpdate: "presence", ready: "ready", readySupplemental: "supplemental", guildCreate: "guild",
            guildMembersChunk: "chunk", guildMemberListUpdate: "members" },
        hook(key, { after }) { hooks[key] = after; },
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { onUnload = fn; }
    }, defaults);
    plugin.refresh();
    draws.length = 0;
    return {
        settings, renders, draws, hooks, place, onSwitch, onUnload,
        setForeground(value) { foreground = value; },
        change(key, value) { settings[key] = value; schema[key].onChange(); }
    };
}

test("draws only explicit device statuses and refreshes the affected user once", () => {
    const f = fixture();
    f.hooks.presence(update, true);
    assert.equal(f.renders.profile({ userId }), "Ordinateur · Mobile");
    assert.deepEqual(f.renders.list({ userId }).icons.map(icon => icon.color), [0xff23a55a, 0xfff23f43]);
    assert.deepEqual(f.renders.list({ userId }), f.renders.messages({ userId }));
    f.hooks.presence(update, true);
    assert.deepEqual(f.draws, [["list", userId], ["messages", userId], ["profile", userId]]);
    f.change("platformIndicatorsMobileColor", false);
    assert.equal(f.renders.list({ userId }).icons[1].color, 0xff23a55a);
    f.hooks.presence({ ...update, client_status: { mobile: "offline", web: "idle", unknown: "online" } }, true);
    assert.equal(f.renders.profile({ userId }), "Web");
    for (const patch of [{ status: "offline" }, { status: "invisible" }, { client_status: null }, { client_status: { mobile: "bogus" } }]) {
        f.hooks.presence(update, true);
        f.hooks.presence({ ...update, ...patch }, true);
        assert.equal(f.renders.messages({ userId }), null);
    }
});

test("resets on a new session and ignores failed events, unrelated guilds and stale accounts", () => {
    const f = fixture();
    f.hooks.presence(update, false);
    f.hooks.presence({ ...update, guild_id: account }, true);
    f.hooks.presence(null, true);
    assert.equal(f.renders.profile({ userId }), null);
    f.hooks.presence({ ...update, guild_id: null }, true);
    assert.ok(f.renders.profile({ userId }));
    f.hooks.ready({}, true);
    assert.equal(f.renders.profile({ userId }), null);
    f.hooks.presence(update, true);
    f.setForeground(userId);
    assert.equal(f.renders.messages({ userId }), null);
    f.onSwitch(userId);
    f.hooks.presence(update, true);
    f.place.currentUserId = userId;
    assert.equal(f.renders.messages({ userId }), null);
    const stale = f.renders.list;
    f.onUnload();
    f.hooks.presence(update, true);
    assert.equal(stale({ userId }), null);
    assert.deepEqual(f.renders, {});
});

test("initial guild presences and member snapshots paint explicit devices before the first live update", () => {
    const f = fixture();
    const { guild_id, ...row } = update;
    f.hooks.ready({ user: { id: account }, guilds: [{ id: guild, presences: [row] }] }, true);
    assert.equal(f.renders.profile({ userId }), "Ordinateur · Mobile");
    f.place.guildId = account;
    assert.equal(f.renders.profile({ userId }), null);
    f.place.guildId = guild;
    f.hooks.chunk({ guild_id, presences: [{ ...row, status: "offline" }] }, true);
    assert.equal(f.renders.list({ userId }), null);
    const member = { user: { id: userId }, presence: { status: "idle", client_status: { web: "idle" } } };
    f.hooks.members({ guild_id, ops: [{ op: "SYNC", items: [{ member }] }] }, true);
    assert.equal(f.renders.profile({ userId }), "Web");
    f.hooks.members({ guild_id, ops: [{ op: "UPDATE", item: { member: { ...member, presence: { status: "offline" } } } }] }, true);
    assert.equal(f.renders.list({ userId }), null);
    f.hooks.guild({ id: guild, presences: [row] }, true);
    assert.equal(f.renders.profile({ userId }), "Ordinateur · Mobile");
});

test("supplemental merged presences use the active READY guild order and verified friends only once", () => {
    const f = fixture();
    const friend = "723456789012345679";
    const ready = { user: { id: account }, relationships: [{ id: friend, type: 1 }], guilds: [{ id: userId }, { id: guild }] };
    const row = { user_id: userId, status: "online", client_status: { desktop: "online" } };
    const supplemental = { merged_presences: { guilds: [[], [row]], friends: [{ ...row, user_id: friend }, { ...row, user_id: guild }] } };
    f.hooks.supplemental(supplemental, true);
    assert.equal(f.renders.list({ userId }), null);
    f.hooks.ready(ready, true);
    f.draws.length = 0;
    f.hooks.supplemental(supplemental, true);
    assert.equal(f.draws.length, 3);
    assert.equal(f.renders.profile({ userId }), "Ordinateur");
    assert.equal(f.renders.profile({ userId: friend }), "Ordinateur");
    assert.equal(f.renders.profile({ userId: guild }), null);
    f.hooks.presence({ ...update, status: "offline" }, true);
    f.hooks.supplemental(supplemental, true);
    assert.equal(f.renders.list({ userId }), null);
    f.hooks.ready(ready, true);
    f.onSwitch(null);
    f.onSwitch(account);
    f.hooks.supplemental(supplemental, true);
    assert.equal(f.renders.list({ userId: friend }), null);
});

test("malformed or out-of-scope snapshots do not populate the active list", () => {
    const f = fixture();
    const { guild_id, ...row } = update;
    f.hooks.ready({ user: { id: userId }, guilds: [{ id: guild, presences: [row] }] }, true);
    f.hooks.guild({ id: account, presences: [row] }, true);
    f.hooks.chunk({ guild_id, presences: [row] }, false);
    f.hooks.chunk({ guild_id, presences: [{ ...row, user_id: account }, { ...row, guild_id: userId }] }, true);
    f.hooks.chunk({ guild_id, presences: Array(4097).fill(row) }, true);
    f.hooks.members({ guild_id, ops: [{ op: "INSERT", item: { member: { user: { id: account }, presence: row } } }] }, true);
    f.hooks.ready({ user: { id: account }, guilds: [{ id: guild }] }, true);
    f.hooks.supplemental({ merged_presences: { guilds: [[row], []] } }, true);
    assert.equal(f.renders.list({ userId }), null);
    assert.equal(f.renders.list({ userId: account }), null);
});

test("settings are opt-in, portable and independent for profiles, bots and message authors", () => {
    assert.equal(registerPlatformIndicators({ ui: {} }), undefined);
    const prefs = { enabled: false, messages: false, list: false, profiles: true, showBots: false, colorMobileIndicator: true };
    const backup = preferencesModule.readSunbirdPreferencesFromObject({ plugins: { PlatformIndicators: { ...prefs, users: [userId] } } });
    assert.deepEqual(backup.PlatformIndicators, prefs);
    const f = fixture(backup.PlatformIndicators);
    f.hooks.presence(update, true);
    assert.deepEqual(f.renders, {});
    f.change("platformIndicatorsEnabled", true);
    assert.deepEqual(Object.keys(f.renders), ["profile"]);
    assert.equal(f.renders.profile({ userId }), null);
    f.hooks.presence({ ...update, user: { id: userId, bot: true } }, true);
    assert.equal(f.renders.profile({ userId }), null);
    f.change("platformIndicatorsBots", true);
    assert.equal(f.renders.profile({ userId }), "Ordinateur · Mobile");
    f.change("platformIndicatorsEnabled", false);
    assert.deepEqual(f.renders, {});
    f.change("platformIndicatorsEnabled", true);
    assert.equal(f.renders.profile({ userId }), null);
});
