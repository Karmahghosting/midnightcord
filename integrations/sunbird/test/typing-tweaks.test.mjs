/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerTypingTweaks } from "../typing-tweaks.mts";

const account = "123456789012345678", otherAccount = "234567890123456789";
const guild = "323456789012345678", otherGuild = "423456789012345678";
const user = "523456789012345678", second = "623456789012345678";
const channel = "723456789012345678", otherChannel = "823456789012345678";
const role = "923456789012345678", higher = "1023456789012345678";
const avatar = "a".repeat(32);
const seconds = 1_800_000_000;
const pad = id => id.padStart(20, "0");
const typing = id => ({
    user_id: id, channel_id: channel, guild_id: guild, timestamp: seconds,
    member: { user: { id, username: "A", avatar }, nick: id === user ? "Alice" : "Bob", roles: [role, higher] }
});

function fixture(t, options = {}, hold) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "relationships", "channels", "guilds"]) db.exec("CREATE TABLE " + table + "(k TEXT PRIMARY KEY, v BLOB)");
    const put = (table, key, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key,
        Buffer.from(typeof value === "string" ? value : JSON.stringify(value)));
    const setOwner = id => put("meta", "me", { id });
    const setChannel = fields => put("channels", pad(guild) + ":" + pad(channel), { id: channel, type: 0, guild_id: guild, ...fields });
    const relationship = (id, fields) => put("relationships", id, fields);
    setOwner(account);
    setChannel();
    put("guilds", pad(guild), { properties: { id: guild }, roles: [
        { id: role, position: 2, color: 0x112233 }, { id: higher, position: 3, colors: { primary_color: 0x456789 } },
        { id: "123456789012345679", position: 9, color: 0xffffff }
    ] });
    const hooks = {}, reads = [], timers = [], updates = [], decorations = new Set(), settings = {};
    const buttons = [], pages = [], opened = [];
    let switches, unload, schema, clock = seconds * 1000;
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const host = {
        platform: "windows",
        gateway: {
            typingStart: "typing", messageCreate: "sent", relationshipAdd: "block", relationshipUpdate: "ignore",
            relationshipRemove: "remove", ready: "ready", channelUpdate: "channel"
        },
        hook(signal, handler) { hooks[signal] = handler.after; },
        settings: { define(spec) {
            schema = spec;
            for (const [key, value] of Object.entries(spec)) settings[key] = value.default;
            return settings;
        } },
        ui: {
            supportsRevocablePageOnClose: true,
            openUrl(url) { opened.push(url); },
            addComposerButton(spec) {
                const button = { ...spec, closed: false };
                buttons.push(button);
                return Object.assign(() => { button.closed = true; }, { update(patch) { Object.assign(button, patch); } });
            },
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { this.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            currentPlace: () => ({ ...place }),
            addChannelDecoration(spec) {
                decorations.add(spec);
                const remove = () => decorations.delete(spec);
                remove.update = id => updates.push(id);
                return remove;
            }
        },
        stores: { async sql(query, ...args) {
            reads.push(args);
            const bindings = Object.fromEntries(args.map((value, i) => ["?" + (i + 1), value]));
            const rows = db.prepare(query).all(bindings);
            await hold?.();
            return rows;
        } },
        sleep: milliseconds => new Promise(resolve => timers.push({ milliseconds, resolve })),
        onAccountSwitch(handler) { switches = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerTypingTweaks(host, { enabled: true, ...options }, () => clock);
    module.refresh();
    return {
        module, place, reads, timers, updates, decorations, settings, setOwner, setChannel, relationship, buttons, pages, opened,
        render(id = channel) { return [...decorations][0]?.render({ channelId: id }); },
        emit(name, event, ok = true) { hooks[name](event, ok); },
        press(id = user, fields = {}) { hooks.typing({ ...typing(id), ...fields }, true); },
        set(key, value) { settings[key] = value; schema[key].onChange(); },
        async advance(ms) {
            clock += ms;
            for (const timer of timers.splice(0)) timer.resolve();
            await setImmediate();
        },
        switchTo(id) { place.currentUserId = id; switches(id); },
        unload() { unload(); }
    };
}

test("TypingTweaks registers once when enabled and shows a round Discord avatar and the highest assigned color only in the selected channel", async t => {
    const f = fixture(t, { enabled: false });
    f.press();
    assert.equal(f.reads.length, 0);
    assert.equal(f.decorations.size, 0);
    f.set("typingTweaksEnabled", true);
    f.module.refresh();
    assert.equal(f.decorations.size, 1);
    assert.equal([...f.decorations][0].side, "end");
    f.press();
    f.press();
    assert.equal(f.render(), null);
    await setImmediate();
    assert.equal(f.reads.length, 1);
    assert.equal(f.render(otherChannel), null);
    const row = f.render();
    assert.equal(row.text, "Alice écrit");
    assert.equal(row.icons[0].uri, "https://cdn.discordapp.com/avatars/" + user + "/" + avatar + ".webp?size=32");
    assert.equal(row.icons[0].radius, 8);
    assert.equal(row.icons[1].color, 0xff456789);
    assert.equal(row.icons[1].frames.length, 6);
    assert.deepEqual(f.updates, [channel]);
    f.set("typingTweaksEnabled", false);
    assert.equal(f.decorations.size, 0);
    await f.advance(1000);
    assert.equal(f.timers.length, 0);
});

test("composer profile access is opt-in, updates a single button and targets only verified typers", async t => {
    const f = fixture(t);
    f.press();
    await setImmediate();
    assert.equal(f.buttons.length, 0);
    f.set("typingTweaksComposer", true);
    f.press();
    assert.equal(f.buttons.length, 0);
    await setImmediate();
    assert.equal(f.buttons[0].label, "Alice écrit");
    assert.equal(f.buttons[0].tint, 0xff456789);
    f.buttons[0].onPress();
    assert.deepEqual(f.opened, ["https://discord.com/users/" + user]);
    f.press(second);
    await setImmediate();
    assert.equal(f.buttons.length, 1);
    assert.equal(f.buttons[0].label, "Alice, Bob écrivent");
    f.buttons[0].onPress();
    const selected = f.pages[0].sections[0].buttons[1];
    selected.onPress();
    selected.onPress();
    assert.deepEqual(f.opened, ["https://discord.com/users/" + user, "https://discord.com/users/" + second]);
});

test("composer profile actions are revoked on expiry, message, blocking, navigation, disable or account change", async t => {
    for (const change of [
        f => f.advance(10_000), f => f.emit("sent", { guild_id: guild, channel_id: channel, author: { id: user } }),
        f => f.emit("block", { id: user, type: 2 }), f => { f.place.channelId = otherChannel; },
        f => f.switchTo(otherAccount), f => f.set("typingTweaksComposer", false), f => f.unload()
    ]) {
        const f = fixture(t);
        f.set("typingTweaksComposer", true);
        f.press();
        f.press(second);
        await setImmediate();
        const button = f.buttons[0];
        button.onPress();
        const choice = f.pages[0].sections[0].buttons[0];
        await change(f);
        choice.onPress();
        assert.deepEqual(f.opened, []);
        assert.equal(f.pages[0].closed, true);
        await f.advance(10_000);
        assert.equal(button.closed, true);
    }
});

test("TypingTweaks refuses failed, stale, future, foreign and inconsistent events before reading the cache", t => {
    const f = fixture(t);
    f.emit("typing", typing(user), false);
    f.press(account);
    for (const fields of [
        { guild_id: otherGuild }, { channel_id: otherChannel }, { timestamp: seconds - 10 }, { timestamp: seconds + 3 },
        { timestamp: Number.NaN }, { member: { user: { id: second } } }, { member: { guild_id: otherGuild } }, { user_id: "bad" }
    ]) f.press(user, fields);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.timers, []);
    assert.equal(f.render(), null);
});

test("TypingTweaks checks native block, ignore, account and hidden-channel rows in memory before exposing an identity", async t => {
    const f = fixture(t);
    for (const fields of [{ id: user, type: 2 }, { id: user, type: 0, user_ignored: true }, { id: second, type: 1 }, "malformed"]) {
        f.relationship(pad(user), fields);
        f.press();
        await setImmediate();
        assert.equal(f.render(), null);
    }
    f.relationship(pad(user), { id: user, type: 1 });
    f.setOwner(otherAccount);
    f.press();
    await setImmediate();
    assert.equal(f.render(), null);
    f.setOwner(account);
    f.setChannel({ hidden: true });
    f.press();
    await setImmediate();
    assert.equal(f.render(), null);
    f.setChannel();
    f.press();
    await setImmediate();
    assert.equal(f.render().text, "Alice écrit");
    f.emit("ignore", { id: user, user_ignored: true });
    assert.equal(f.render(), null);
});

test("TypingTweaks expires each author after ten seconds and cancels that author's indicator on message creation", async t => {
    const f = fixture(t);
    f.press();
    f.press(second);
    await setImmediate();
    assert.equal(f.render().text, "Alice, Bob écrivent");
    f.emit("sent", { guild_id: guild, channel_id: otherChannel, author: { id: user } });
    assert.equal(f.render().text, "Alice, Bob écrivent");
    f.emit("sent", { guild_id: guild, channel_id: channel, author: { id: user } });
    assert.equal(f.render().text, "Bob écrit");
    await f.advance(8000);
    f.press(second, { timestamp: seconds + 8 });
    await setImmediate();
    await f.advance(2000);
    assert.equal(f.render().text, "Bob écrit");
    await f.advance(8000);
    assert.equal(f.render(), null);
    assert.deepEqual(f.timers, []);
});

test("TypingTweaks respects all display options, restricts avatar sources and caps group work", async t => {
    const f = fixture(t, { amITyping: true });
    f.press(account, { member: { user: { id: account, avatar: "https://example.test/other" }, nick: "Moi" } });
    await setImmediate();
    assert.equal(f.render().icons[0].uri, undefined);
    f.press(user, { member: { ...typing(user).member, avatar } });
    await setImmediate();
    assert.equal(f.render().icons[2].uri, "https://cdn.discordapp.com/guilds/" + guild + "/users/" + user + "/avatars/" + avatar + ".webp?size=32");
    f.set("typingTweaksShowAvatars", false);
    f.set("typingTweaksShowRoleColors", false);
    for (let i = 0; i < 30; i++) f.press(String(800000000000000000n + BigInt(i)));
    await setImmediate();
    assert.equal(f.reads.length, 18);
    assert.equal(f.render().text, "Bob, Bob et 14 autres écrivent");
    assert.equal(f.render().icons.length, 3);
    assert.ok(f.render().icons[2].svg.includes("<path"));
    assert.equal(f.render().icons[0].color, 0xffc4c9d0);
    f.set("typingTweaksAlternativeFormatting", false);
    for (let i = 0; i < 4; i++) f.press(String(800000000000000000n + BigInt(i)));
    await setImmediate();
    assert.equal(f.render().text, "Plusieurs personnes écrivent");
    assert.equal(f.render().icons.length, 1);
});

test("TypingTweaks discards pending lookups on send, block, navigation, disable, account switch or unload", async t => {
    for (const change of [
        f => f.emit("sent", { guild_id: guild, channel_id: channel, author: { id: user } }),
        f => f.emit("block", { id: user, type: 2 }),
        f => f.emit("ready", {}),
        f => f.emit("channel", { id: channel }),
        f => { f.place.channelId = otherChannel; },
        f => { f.switchTo(otherAccount); f.switchTo(account); },
        f => { f.set("typingTweaksEnabled", false); f.set("typingTweaksEnabled", true); },
        f => f.unload()
    ]) {
        let finish;
        const wait = new Promise(resolve => { finish = resolve; });
        const f = fixture(t, {}, () => wait);
        f.press();
        change(f);
        finish();
        await setImmediate();
        assert.ok(!f.render());
        await f.advance(1000);
        assert.equal(f.timers.length, 0);
    }
});
