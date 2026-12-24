/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerCopyStatusUrls } from "../copy-status-urls.mts";

const account = "123456789012345678", otherAccount = "234567890123456789";
const guild = "323456789012345678", otherGuild = "423456789012345678";
const user = "523456789012345678", otherUser = "623456789012345678";
const channel = "723456789012345678", otherChannel = "823456789012345678";
const menu = { target: "user", id: user, userId: user, currentUserId: account };
const first = "https://example.test/one?a=1&b=2#link", second = "https://example.test/two";
const activity = { name: "Jeu", buttons: ["Site", "Suivre"], metadata: { button_urls: [first, second] } };
const event = { user: { id: user }, guild_id: guild, status: "online", activities: [activity] };
const friends = [{ owner: 1, id: null }, { owner: 0, id: user }];

function fixture({ enabled = true, without, read = async () => friends, copy = () => {} } = {}) {
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const state = { now: 1_800_000_000_000, account, removed: false };
    const hooks = {}, pages = [], copies = [], notices = [], reads = [];
    let schema, action, unload, switchAccount;
    const host = {
        gateway: { ready: "ready", readySupplemental: "supplemental", guildMembersChunk: "chunk", presenceUpdate: "presence" },
        hook(signal, handler) { hooks[signal] = handler.after; },
        settings: { define(options) {
            schema = options;
            state.copyStatusUrlsEnabled = options.copyStatusUrlsEnabled.default;
            return state;
        } },
        discord: { foregroundUser: () => state.account },
        stores: { sql(query, ...args) { reads.push(args); return read(); } },
        ui: {
            currentPlace: () => ({ ...place }),
            supportsRevocablePageOnClose: true,
            addMenuAction(spec) { action = spec; return () => { state.removed = true; }; },
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { this.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            copy(text) { copy(text); copies.push(text); },
            toast: message => notices.push(message)
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    if (without) delete host.ui[without];
    const module = registerCopyStatusUrls(host, { enabled }, () => state.now);
    return {
        module, action, state, place, pages, copies, notices, reads, hooks,
        preview: () => pages.at(-1).sections.filter(section => section.type === "code"),
        press: (index = 0) => pages.at(-1).sections.filter(section => section.type === "buttons")[index].buttons[0].onPress(),
        toggle(value) { state.copyStatusUrlsEnabled = value; schema.copyStatusUrlsEnabled.onChange(); },
        switchTo(id) { place.currentUserId = state.account = id; switchAccount(id); },
        presence(fields = {}, ok = true) { hooks.presence({ ...event, ...fields }, ok); },
        open(context = menu) { action.visible(context); action.onPress(context); },
        ready: () => hooks.ready({}, true),
        unload: () => unload()
    };
}

test("CopyStatusUrls requires the user menu, revocable pages and clipboard, and only handles opted-in events", () => {
    for (const without of ["addMenuAction", "supportsRevocablePageOnClose", "openRevocablePage", "copy"])
        assert.equal(fixture({ without }).module, undefined);
    const f = fixture({ enabled: false });
    f.presence();
    f.toggle(true);
    assert.equal(f.action.visible(menu), false);
    f.presence({}, false);
    assert.equal(f.action.visible(menu), false);
    f.presence();
    assert.equal(f.action.visible(menu), true);
    for (const wrong of [{ target: "channel" }, { id: otherUser }, { userId: otherUser }, { currentUserId: otherAccount }])
        assert.equal(f.action.visible({ ...menu, ...wrong }), false);
    f.toggle(false);
    assert.equal(f.action.visible(menu), false);
    f.unload();
    assert.equal(f.state.removed, true);
});

test("initial guild activities support copying on demand and a later member snapshot revokes an open preview", () => {
    const f = fixture();
    const ready = { user: { id: account }, guilds: [{ id: guild, presences: [event] }] };
    f.hooks.ready({ ...ready, user: { id: otherAccount } }, true);
    assert.equal(f.action.visible(menu), false);
    f.hooks.ready(ready, true);
    f.open();
    assert.deepEqual(f.copies, []);
    assert.deepEqual(f.preview().map(item => item.text), [first, second]);
    f.hooks.chunk({ guild_id: guild, presences: [{ ...event, status: "offline" }] }, true);
    assert.equal(f.action.visible(menu), false);
    f.press();
    assert.deepEqual(f.copies, []);
});

test("merged friend activity still requires a current friendship before exposing any link", async () => {
    const f = fixture({ read: async () => [] });
    f.hooks.ready({ user: { id: account }, relationships: [{ id: user, type: 1 }] }, true);
    f.hooks.supplemental({ merged_presences: { friends: [{ user_id: user, status: "online", activities: [activity] }] } }, true);
    assert.equal(f.action.visible(menu), true);
    f.open();
    await setImmediate();
    assert.equal(f.reads.length, 1);
    assert.equal(f.pages.length, 0);
    assert.deepEqual(f.copies, []);
});

test("CopyStatusUrls previews button links in order and copies only a selected URL without opening or reading it", () => {
    const f = fixture();
    f.presence();
    f.action.onPress(menu);
    assert.equal(f.pages.length, 0);
    f.open();
    assert.deepEqual(f.preview().map(({ title, text }) => [title, text]), [["Jeu · Site", first], ["Jeu · Suivre", second]]);
    assert.deepEqual(f.copies, []);
    f.presence();
    f.press(1);
    assert.deepEqual(f.copies, [second]);
    assert.deepEqual(f.reads, []);
    f.action.onPress(menu);
    assert.equal(f.pages.length, 1);
});

test("CopyStatusUrls ignores unsafe URLs, preserves missing button positions and deduplicates explicit activity links", () => {
    const f = fixture();
    for (const bad of [null, 3, "file:///status", "javascript:alert(1)", "https://a@b.test/", "https://user:name@b.test/",
        "https://example.test/a\nb", "https://example.test\\a", "https://example.test/\u202e", first + "x".repeat(2048)]) {
        f.presence({ activities: [null, { name: "X", url: bad }] });
        assert.equal(f.action.visible(menu), false);
    }
    f.presence({ activities: [{
        ...activity, metadata: { button_urls: [null, second] }, state_url: first,
        assets: { large_url: second }, details_url: "data:text/html,hi"
    }] });
    f.open();
    assert.deepEqual(f.preview().map(({ title, text }) => [title, text]), [["Jeu · Suivre", second], ["Jeu · Statut", first]]);
    f.press(0);
    assert.deepEqual(f.copies, [second]);
});

test("CopyStatusUrls checks only the selected account's friend when opening a guild-less presence", async () => {
    const f = fixture();
    f.presence({ guild_id: null });
    assert.equal(f.action.visible(menu), true);
    assert.deepEqual(f.reads, []);
    f.action.onPress(menu);
    assert.equal(f.pages.length, 0);
    await setImmediate();
    assert.deepEqual(f.reads, [[account, JSON.stringify([user])]]);
    f.press();
    assert.deepEqual(f.copies, [first]);

    const missing = fixture({ read: async () => [{ owner: 1, id: null }] });
    missing.presence({ guild_id: null });
    missing.open();
    await setImmediate();
    assert.equal(missing.pages.length, 0);
    assert.match(missing.notices[0], /compte/);

    const switched = fixture();
    switched.presence({ guild_id: null });
    switched.open();
    switched.switchTo(otherAccount);
    switched.switchTo(account);
    await setImmediate();
    assert.deepEqual(switched.pages, []);
    assert.deepEqual(switched.notices, []);
});

test("CopyStatusUrls rejects outdated menus and clicks after navigation, activity, account or lifecycle changes", () => {
    for (const change of [
        f => { f.place.channelId = otherChannel; },
        f => { f.place.guildId = otherGuild; },
        f => { f.state.account = otherAccount; },
        f => { f.switchTo(otherAccount); f.switchTo(account); },
        f => f.presence({ status: "offline" }),
        f => f.presence({ activities: [{ ...activity, metadata: { button_urls: [second] } }] }),
        f => f.presence({ activities: [] }),
        f => { f.state.now += 15 * 60_000; },
        f => { f.toggle(false); f.toggle(true); },
        f => f.ready(),
        f => f.unload()
    ]) {
        const f = fixture();
        f.presence();
        f.open();
        f.action.visible(menu);
        change(f);
        f.action.onPress(menu);
        assert.equal(f.pages.length, 1);
        f.press();
        assert.deepEqual(f.copies, []);
    }
});

test("CopyStatusUrls enforces individual activity expiry, page closure and errors from the clipboard", () => {
    const f = fixture({ copy() { throw new Error("clipboard unavailable"); } });
    f.presence({ guild_id: otherGuild });
    assert.equal(f.action.visible(menu), false);
    f.presence({ activities: [{ ...activity, timestamps: { end: f.state.now + 100 } }, { name: "Autre", url: first + "2" }] });
    f.open();
    f.state.now += 100;
    f.press();
    assert.deepEqual(f.notices, []);
    f.press(2);
    assert.match(f.notices[0], /Impossible de copier/);
    f.pages[0].onClose();
    f.press(2);
    assert.equal(f.notices.length, 1);
});
