/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerMessageReminders } from "../message-reminders.mts";

const accountA = "123456789012345678";
const accountB = "234567890123456789";
const guildId = "345678901234567890";
const channelId = "456789012345678901";
const messageId = "567890123456789012";
const otherMessageId = "678901234567890123";
const start = Date.parse("2026-12-11T00:00:00Z");
const hour = 60 * 60_000;
const valid = {
    currentUserId: accountA,
    channelId: "789012345678901234",
    messageId,
    message: { id: messageId, channel_id: channelId, guild_id: guildId, content: "private-message-text", author: { username: "private-username" } }
};

function fixture({ enabled, persisted, initialStorage = new Map(), initialTime = start } = {}) {
    let clock = initialTime;
    let registered;
    let schema;
    let switchAccount;
    let unload;
    let actionRemovals = 0;
    const values = { messageRemindersEnabled: undefined };
    const storage = initialStorage;
    const reads = [];
    const writes = [];
    const pages = [];
    const toasts = [];
    const notices = [];
    const links = [];
    const sleeps = [];
    const module = registerMessageReminders({
        settings: {
            define(definition) {
                schema = definition.messageRemindersEnabled;
                assert.equal(schema.type, "switch");
                values.messageRemindersEnabled = persisted ?? schema.default;
                return values;
            }
        },
        storage: {
            get(key) {
                reads.push(key);
                return storage.get(key);
            },
            set(key, value) {
                writes.push(key);
                storage.set(key, structuredClone(value));
            }
        },
        ui: {
            addMessageAction(action) {
                registered = action;
                return () => { actionRemovals++; };
            },
            openPage(content) {
                const state = { ...content, closed: false };
                pages.push(state);
                return { close() { state.closed = true; } };
            },
            notify(options) {
                const notification = { ...options, dismissed: false };
                notices.push(notification);
                return () => { notification.dismissed = true; };
            },
            openUrl(url) { links.push(url); },
            toast(text) { toasts.push(text); }
        },
        sleep(delay) { return new Promise(resolve => sleeps.push({ delay, resolve })); },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled }, () => clock);

    async function menu(context = valid) {
        registered.onPress(context);
        await setImmediate();
        return pages.at(-1);
    }
    function button(page, label) {
        const match = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
        assert.ok(match, label);
        return match;
    }
    async function press(page, label) {
        button(page, label).onPress();
        await setImmediate();
    }
    async function manager() {
        module.buttons[0].onPress();
        await setImmediate();
        return pages.at(-1);
    }
    async function wake() {
        assert.ok(sleeps.length, "A timer must be pending");
        sleeps.shift().resolve();
        await setImmediate();
    }
    return {
        module, schema, action: registered, storage, reads, writes, pages, toasts, notices, links, sleeps, menu, button, press, manager, wake,
        switchAccount, unload, removals: () => actionRemovals,
        toggle(value) {
            values.messageRemindersEnabled = value;
            schema.onChange(value);
        },
        advance(ms) { clock += ms; },
        state(userId = accountA) { return storage.get("MessageReminders:v1:" + userId)?.reminders ?? []; }
    };
}

test("reminders are opt-in, respect stored preferences and keep an unconfirmed account isolated", async () => {
    const off = fixture();
    assert.equal(off.schema.default, false);
    assert.equal(off.action.visible(valid), false);
    off.switchAccount(accountA);
    await off.menu();
    assert.deepEqual(off.reads, []);
    assert.deepEqual(off.pages, []);
    assert.deepEqual(off.writes, []);

    const optedIn = fixture({ enabled: true });
    assert.equal(optedIn.schema.default, true);
    assert.equal(optedIn.action.visible(valid), true);
    await optedIn.manager();
    assert.deepEqual(optedIn.reads, []);
    assert.deepEqual(optedIn.pages, []);
    optedIn.module.observeAccount({ currentUserId: accountA });
    await optedIn.manager();
    assert.deepEqual(optedIn.reads, ["MessageReminders:v1:" + accountA]);
    assert.match(optedIn.pages.at(-1).sections[0].text, /Aucun rappel/);

    const persistedOff = fixture({ enabled: true, persisted: false });
    assert.equal(persistedOff.action.visible(valid), false);
    persistedOff.toggle(true);
    assert.equal(persistedOff.action.visible(valid), true);
});

test("stores the selected message's verified coordinates and keeps message content out of storage", async () => {
    const f = fixture({ enabled: true });
    for (const context of [
        { ...valid, currentUserId: null },
        { ...valid, message: undefined },
        { ...valid, messageId: otherMessageId },
        { ...valid, message: { ...valid.message, guild_id: "@me", channel_type: 1 } },
        { ...valid, message: { ...valid.message, guild_id: undefined, channel_type: 0 } }
    ]) {
        assert.equal(f.action.visible(context), false);
        await f.menu(context);
    }
    assert.equal(f.pages.length, 0);
    const page = await f.menu();
    await f.press(page, "Dans une heure");
    const [reminder] = f.state();
    assert.equal(reminder.messageId, messageId);
    assert.equal(reminder.channelId, channelId);
    assert.equal(reminder.guildId, guildId);
    assert.equal(reminder.dueAt, start + hour);
    assert.equal(reminder.preview, "");
    assert.equal(reminder.author, "");
    assert.ok(!JSON.stringify(reminder).includes("private-"));
    await f.press(await f.menu(), "Dans une heure");
    assert.equal(f.state().length, 1, "rescheduling the same message must replace its existing reminder");

    const direct = { ...valid, messageId: otherMessageId, message: { id: otherMessageId, channel_id: channelId, channel_type: 3 } };
    assert.equal(f.action.visible(direct), true);
    await f.press(await f.menu(direct), "Demain à 9 h");
    const dm = f.state().find(record => record.messageId === otherMessageId);
    const expected = new Date(start);
    expected.setDate(expected.getDate() + 1);
    expected.setHours(9, 0, 0, 0);
    assert.equal(dm.guildId, null);
    assert.equal(dm.dueAt, expected.getTime());
});

test("checks within the host timer limit, notifies once and lets users reschedule or dismiss", async () => {
    const f = fixture({ enabled: true });
    await f.press(await f.menu(), "Dans une heure");
    assert.equal(f.sleeps.length, 1);
    assert.ok(f.sleeps[0].delay <= hour);
    f.advance(hour);
    await f.wake();
    assert.equal(f.notices.length, 1);
    assert.equal(f.sleeps.length, 0);
    assert.equal(f.state()[0].notifiedAt, start + hour);
    f.notices[0].onPress();
    assert.deepEqual(f.links, ["https://discord.com/channels/" + guildId + "/" + channelId + "/" + messageId]);

    const page = await f.manager();
    await f.press(page, "Reporter d’une heure");
    assert.ok(page.closed);
    assert.equal(f.state()[0].dueAt, start + 2 * hour);
    assert.equal(f.state()[0].notifiedAt, null);
    await f.press(f.pages.at(-1), "Terminer le rappel");
    assert.deepEqual(f.state(), []);
});

test("snoozes an existing reminder to 9 a.m. on the next local calendar day", async () => {
    const f = fixture({ enabled: true, initialTime: new Date(2026, 11, 31, 13, 15).getTime() });
    await f.press(await f.menu(), "Dans une heure");
    f.advance(hour);
    await f.wake();
    assert.equal(f.notices.length, 1);
    const previous = f.state()[0];

    const stale = await f.manager();
    const active = await f.manager();
    assert.equal(stale.closed, true);
    await f.press(stale, "Demain à 9 h");
    assert.deepEqual(f.state(), [previous]);

    await f.press(active, "Demain à 9 h");
    assert.equal(active.closed, true);
    assert.deepEqual(f.state(), [{
        ...previous,
        dueAt: new Date(2027, 0, 1, 9).getTime(),
        notifiedAt: null
    }]);
    assert.match(f.pages.at(-1).sections[0].title, /2027-01-01 à 09:00/);
});

test("switching accounts, disabling and unloading invalidate pages, actions and notifications", async () => {
    const f = fixture({ enabled: true });
    await f.press(await f.menu(), "Dans une heure");
    f.advance(hour);
    await f.wake();
    const notice = f.notices[0];
    const stale = await f.manager();
    f.switchAccount(accountB);
    await setImmediate();
    assert.equal(notice.dismissed, true);
    assert.equal(stale.closed, true);
    notice.onPress();
    const writeCount = f.writes.length;
    await f.press(stale, "Demain à 9 h");
    await f.press(stale, "Terminer le rappel");
    assert.equal(f.writes.length, writeCount);
    assert.deepEqual(f.links, []);
    assert.equal(f.state(accountA).length, 1);
    assert.deepEqual(f.state(accountB), []);
    assert.equal(f.action.visible(valid), false, "an older message context cannot reselect another account");

    const activeMessage = { ...valid, currentUserId: accountB };
    await f.press(await f.menu(activeMessage), "Dans une heure");
    const active = await f.manager();
    f.toggle(false);
    assert.equal(active.closed, true);
    await f.press(active, "Terminer le rappel");
    assert.equal(f.state(accountB).length, 1);

    f.toggle(true);
    await setImmediate();
    const pending = await f.manager();
    f.unload();
    f.advance(hour);
    await f.wake();
    assert.equal(f.notices.length, 1);
    assert.equal(pending.closed, true);
    assert.equal(f.removals(), 1);
    assert.equal(f.state(accountB)[0].notifiedAt, null);
    assert.equal(f.action.visible(activeMessage), false);
});
