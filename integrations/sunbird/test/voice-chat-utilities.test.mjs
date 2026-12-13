/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerVoiceChatUtilities } from "../voice-chat-utilities.mts";

const account = "100000000000000001";
const second = "100000000000000002";
const third = "100000000000000003";
const fourth = "100000000000000004";
const guild = "200000000000000001";
const room = "300000000000000001";
const destination = "300000000000000002";
const selected = { target: "channel", id: room, channelId: room, guildId: guild, currentUserId: account };
const voice = (user, channel = room) => ({ user_id: user, guild_id: guild, channel_id: channel });

function fixture(t, { enabled = true, native = true, insert = async () => true } = {}) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB)");
    database.prepare("INSERT INTO meta VALUES ('me', ?)").run(JSON.stringify({ id: account }));
    database.prepare("INSERT INTO channels VALUES (?, ?)").run(guild.padStart(20, "0") + ":" + room.padStart(20, "0"),
        JSON.stringify({ id: room, guild_id: guild, type: 2 }));

    const callbacks = { account: [], unload: [] };
    const hooks = new Map(), menus = [], pages = [], notices = [], insertions = [], sleeps = [];
    const prefs = { voiceChatUtilitiesEnabled: enabled };
    const place = { currentUserId: account, channelId: destination, guildId: guild };
    let activePage, render, schema, clock = 0;
    const module = registerVoiceChatUtilities({
        platform: "windows",
        settings: { define(spec) { schema = spec; return prefs; } },
        ui: {
            supportsVisibleChannelDecorationContext: true,
            supportsRevocablePageOnClose: native,
            currentPlace: () => ({ ...place }),
            addChannelDecoration(options) {
                render = options.render;
                return Object.assign(() => { render = undefined; }, { update() {} });
            },
            addMenuAction(spec) {
                const menu = { ...spec, closed: false };
                menus.push(menu);
                return () => { menu.closed = true; };
            },
            openRevocablePage(spec) {
                const page = { spec, revoked: false, revoke() {
                    if (this.revoked) return;
                    this.revoked = true;
                    if (activePage === this) activePage = undefined;
                    spec.onClose();
                } };
                pages.push(page);
                activePage = page;
                return page;
            },
            async insertComposerForForeground(options) {
                assert.equal(activePage, undefined, "dismiss the preview before handing off to the native composer");
                insertions.push(options);
                return insert(options);
            },
            toast: value => notices.push(value)
        },
        gateway: { guildCreate: "create", voiceStateUpdate: "voice", voiceStateUpdateBatch: "batch", channelUpdate: "channel-update" },
        hook(signal, handler) { hooks.set(signal, handler.after); },
        stores: { async sql(query, ...values) {
            return database.prepare(query).all(Object.fromEntries(values.map((value, i) => [`?${i + 1}`, value])));
        } },
        sleep() { return new Promise(resolve => sleeps.push(resolve)); },
        onAccountSwitch(fn) { callbacks.account.push(fn); },
        onUnload(fn) { callbacks.unload.push(fn); }
    }, { enabled }, () => clock);
    return {
        module, place, pages, notices, insertions,
        get schema() { return schema; },
        get menu() { return menus.at(-1); },
        enable(value) { prefs.voiceChatUtilitiesEnabled = value; schema.voiceChatUtilitiesEnabled.onChange(); },
        switchTo(value) { place.currentUserId = value; callbacks.account.forEach(fn => fn(value)); },
        unload() { callbacks.unload.forEach(fn => fn()); },
        observe(signal, payload, ok = true) { hooks.get(signal)?.(payload, ok); },
        async seed(users = [account, third, second], visible = true) {
            render?.({ channelId: room, currentUserId: account, ...(visible && { visible: true }) });
            await setImmediate();
            this.observe("create", { id: guild, voice_states: users.map(user => voice(user)) });
        },
        async tick(ms) {
            clock += ms;
            for (const resolve of sleeps.splice(0)) resolve();
            await setImmediate();
        },
        press(context = selected) { this.menu?.onPress(context); },
        action() { return pages.at(-1).spec.sections.find(section => section.type === "buttons").buttons[0].onPress; }
    };
}

test("adds the menu only for the joined and verified native voice row", async t => {
    const unsupported = fixture(t, { native: false });
    assert.equal(unsupported.module, undefined);
    assert.equal(unsupported.schema, undefined);
    const f = fixture(t, { enabled: false });
    assert.equal(f.module.title, "VoiceChatUtilities");
    assert.equal(f.schema.voiceChatUtilitiesEnabled.default, false);
    assert.equal(f.menu, undefined);
    f.enable(true);
    await f.seed(undefined, false);
    assert.equal(f.menu.visible(selected), false);
    await f.seed([second, third]);
    assert.equal(f.menu.visible(selected), false, "my own active voice presence is required");
    await f.seed();
    assert.equal(f.menu.visible(selected), true);
    assert.equal(f.menu.visible({ ...selected, currentUserId: second }), false);
    assert.equal(f.menu.visible({ ...selected, guildId: "200000000000000009" }), false);
    assert.equal(f.menu.visible({ ...selected, id: destination }), false);
    f.enable(false);
    assert.equal(f.menu.closed, true);
    assert.equal(f.menu.visible(selected), false);
});

test("previews the exact distinct users, excludes me and inserts into the same local draft once", async t => {
    const pending = Promise.withResolvers();
    const f = fixture(t, { insert: () => pending.promise });
    await f.seed();
    f.press();
    assert.equal(f.pages.length, 1);
    const page = f.pages[0];
    assert.equal(page.spec.sections.find(section => section.type === "code").text, "<@" + second + "> <@" + third + ">");
    assert.deepEqual(f.insertions, []);
    const confirm = f.action();
    confirm();
    confirm();
    f.press();
    assert.equal(f.pages.length, 1);
    assert.equal(page.revoked, true);
    assert.deepEqual(f.insertions, [{ accountId: account, channelId: destination, text: "<@" + second + "> <@" + third + "> " }]);
    pending.resolve(true);
    await setImmediate();
    assert.deepEqual(f.notices, ["Mentions insérées dans le brouillon."]);
});

test("never inserts stale lists after same-size changes, invalidation, or joining another room", async t => {
    for (const change of ["replaced", "channel update", "moved myself"]) {
        const f = fixture(t);
        await f.seed();
        f.press();
        if (change === "replaced") {
            f.observe("batch", { guild_id: guild, voice_states: [voice(second, null), voice(fourth)] });
        } else if (change === "channel update") {
            f.observe("channel-update", { id: room });
        } else {
            f.observe("voice", voice(account, null));
        }
        f.action()();
        await setImmediate();
        assert.deepEqual(f.insertions, [], change);
        assert.match(f.notices[0], /participants ont changé/);
        assert.equal(f.pages[0].revoked, true);
    }
});

test("revokes the preview across accounts, destination changes, expiry, and unload", async t => {
    for (const change of ["account", "destination", "expires", "unload", "close"]) {
        const f = fixture(t);
        await f.seed();
        f.press();
        if (change === "account") f.switchTo(second);
        else if (change === "destination") { f.place.channelId = room; await f.tick(1_000); }
        else if (change === "expires") await f.tick(45_000);
        else if (change === "unload") f.unload();
        else f.pages[0].revoke();
        assert.equal(f.pages[0].revoked, true, change);
        f.action()();
        await setImmediate();
        assert.deepEqual(f.insertions, [], change);
    }
});

test("declines an oversized roster instead of inserting a surprising partial set", async t => {
    const f = fixture(t);
    const others = Array.from({ length: 81 }, (_, index) => String(10_000_000_000_000_000n + BigInt(index)));
    await f.seed([account, ...others]);
    assert.equal(f.menu.visible(selected), false);
    f.press();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.insertions, []);
});
