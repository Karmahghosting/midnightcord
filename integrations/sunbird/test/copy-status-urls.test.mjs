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

function fixture({ enabled = true, without, read = async () => friends, copy = () => {}, metadata, allowed } = {}) {
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const state = { now: 1_800_000_000_000, account, removed: false };
    const hooks = {}, pages = [], copies = [], notices = [], reads = [], requests = [];
    let schema, action, unload, switchAccount;
    const host = {
        gateway: { ready: "ready", readySupplemental: "supplemental", guildMembersChunk: "chunk", presenceUpdate: "presence" },
        hook(signal, handler) { hooks[signal] = handler.after; },
        settings: { define(options) {
            schema = options;
            state.copyStatusUrlsEnabled = options.copyStatusUrlsEnabled.default;
            return state;
        } },
        discord: {
            foregroundUser: () => state.account,
            canReadForForeground: allowed,
            getForForeground: metadata && ((...args) => { requests.push(args); return metadata(); })
        },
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
        module, action, state, place, pages, copies, notices, reads, hooks, requests,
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

const app = "823456789012345678";
const session = "c50b74b4d7f44d30b4e17c26db88a61a";
const pending = {
    name: "Jeu", type: 0, id: "session:activity", created_at: 1_800_000_000_000,
    session_id: session, application_id: app, buttons: ["Site", "Suivre"]
};
const metadata = async () => ({ status: 200, ok: true, text: () => JSON.stringify({ button_urls: [first, second] }) });

test("missing button URLs require a specific click, use the exact activity scope and are previewed before copying", async () => {
    const f = fixture({ metadata });
    f.presence({ activities: [pending] });
    f.open();
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.preview().map(row => row.title), ["Jeu · Site", "Jeu · Suivre"]);
    assert.ok(f.preview().every(row => !row.text.includes(session)));
    const old = f.pages[0];
    f.press(1);
    f.press(0);
    await setImmediate();
    assert.deepEqual(f.requests, [[account, "/users/" + user + "/sessions/" + session + "/activities/" + app + "/metadata"]]);
    assert.equal(old.closed, true);
    assert.equal(f.preview()[1].text, second);
    assert.notEqual(f.preview()[0].text, first);
    assert.deepEqual(f.copies, []);
    old.sections[1].buttons[0].onPress();
    assert.equal(f.requests.length, 1);
    f.press(1);
    assert.deepEqual(f.copies, [second]);
    f.open();
    assert.notEqual(f.preview()[1].text, second);
    assert.equal(f.requests.length, 1);
});

test("inline object buttons, partial metadata and listening activities preserve their original indices", async () => {
    const f = fixture({ metadata });
    f.presence({ activities: [{
        ...pending, buttons: [{ label: "Voir", url: first }, "Suivre"], metadata: { button_urls: [null, second] }
    }] });
    f.open();
    f.press(0);
    f.press(1);
    assert.deepEqual(f.copies, [first, second]);
    assert.deepEqual(f.requests, []);
    f.presence({ activities: [{
        ...pending, type: 2, application_id: null, timestamps: { end: String(f.state.now + 50) },
        metadata: { button_urls: [first] }
    }] });
    f.open();
    f.press(1);
    await setImmediate();
    assert.deepEqual(f.requests, [[account, "/users/" + user + "/sessions/" + session + "/activities/0/metadata"]]);
    assert.deepEqual(f.preview().map(row => row.text), [first, second]);
    f.state.now += 50;
    f.press(1);
    assert.deepEqual(f.copies, [first, second]);
});

test("invalid session or application identities, absent capabilities and rejected routes never send a read", async () => {
    for (const patch of [
        { session_id: undefined }, { session_id: ".." }, { session_id: "a/foo" },
        { session_id: "a%2fb" }, { session_id: "a\n" }, { session_id: "a".repeat(129) },
        { application_id: "0" }, { application_id: 123 }, { application_id: app + "?query" },
        { type: 4 }, { type: "0" }, { created_at: "invalid" }, { buttons: [null, ""] },
        { timestamps: { end: "12345" } }, { timestamps: { end: true } }
    ]) {
        const f = fixture({ metadata });
        f.presence({ activities: [{ ...pending, ...patch }] });
        assert.equal(f.action.visible(menu), false, JSON.stringify(patch));
        assert.deepEqual(f.requests, []);
    }
    const legacy = fixture();
    legacy.presence({ activities: [pending] });
    assert.equal(legacy.action.visible(menu), false);
    const f = fixture({ metadata, allowed: () => false });
    f.presence({ activities: [pending] });
    f.open();
    f.press();
    await setImmediate();
    assert.deepEqual(f.requests, []);
    assert.equal(f.notices.length, 1);
});

test("metadata returned after account, activity, page or navigation changes is discarded without reading its body", async () => {
    for (const change of [
        f => f.switchTo(otherAccount), f => { f.place.channelId = otherChannel; },
        f => f.presence({ activities: [{ ...pending, session_id: "different" }] }),
        f => f.presence({ activities: [{ ...pending, created_at: pending.created_at + 1 }] }),
        f => f.presence({ activities: [{ ...pending, id: "changed" }] }),
        f => f.presence({ status: "offline" }), f => f.pages[0].onClose(), f => f.open(),
        f => { f.state.now += 15 * 60_000; }, f => f.toggle(false), f => f.ready(), f => f.unload()
    ]) {
        let finish;
        const f = fixture({ metadata: () => new Promise(resolve => { finish = resolve; }) });
        f.presence({ activities: [pending] });
        f.open();
        f.press();
        assert.equal(f.requests.length, 1);
        change(f);
        const count = f.pages.length;
        let parsed = false;
        finish({ status: 200, ok: true, text() { parsed = true; return JSON.stringify({ button_urls: [first] }); } });
        await setImmediate();
        assert.equal(parsed, false);
        assert.equal(f.pages.length, count);
        assert.deepEqual(f.copies, []);
        assert.deepEqual(f.notices, []);
    }
});

test("guild-less lookups recheck friendship before sending and before exposing the returned URL", async () => {
    for (const allowedReads of [1, 2]) {
        let count = 0;
        const f = fixture({ metadata, read: async () => ++count <= allowedReads ? friends : [] });
        f.presence({ guild_id: null, activities: [pending] });
        f.open();
        await setImmediate();
        f.press();
        await setImmediate();
        assert.equal(f.requests.length, allowedReads - 1);
        assert.equal(f.pages.length, 1);
        assert.equal(f.pages[0].closed, true);
        assert.deepEqual(f.copies, []);
    }
});

test("empty, malformed, oversized or unsafe metadata never bypasses the selected index or the URL preview", async () => {
    for (const response of [
        { status: 204, ok: true }, { status: 403, ok: false }, { status: 429, ok: false },
        ...["bad", "null", " ".repeat(16_385), ...[[first], [first, "javascript:alert(1)"],
            [first, "https://example.test/a\nb"], [first, second, first], [first, { url: second }]]
            .map(button_urls => JSON.stringify({ button_urls }))]
            .map(body => ({ status: 200, ok: true, text: () => body }))
    ]) {
        const f = fixture({ metadata: async () => response });
        f.presence({ activities: [pending] });
        f.open();
        f.press(1);
        await setImmediate();
        assert.equal(f.requests.length, 1);
        assert.equal(f.notices.length, 1);
        assert.equal(f.pages.length, 1);
        assert.deepEqual(f.copies, []);
    }
});
