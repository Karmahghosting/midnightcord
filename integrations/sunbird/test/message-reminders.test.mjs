/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerMessageReminders } from "../message-reminders.mts";

const accountA = "123456789012345678";
const accountB = "234567890123456789";
const guildId = "345678901234567890";
const channelId = "456789012345678901";
const messageId = "567890123456789012";
const otherMessageId = "678901234567890123";
const otherChannelId = "789012345678901234";
const start = Date.parse("2026-12-11T00:00:00Z");
const hour = 60 * 60_000;
const valid = {
    currentUserId: accountA,
    channelId,
    messageId,
    message: { id: messageId, channel_id: channelId, guild_id: guildId, content: "private-message-text", author: { username: "private-username" } }
};

function fixture({ enabled, persisted, initialStorage = new Map(), initialTime = start, withCommands = true, initialPlace, nativeInput = false, stores, fileDialogs } = {}) {
    let clock = initialTime;
    let place = initialPlace;
    let registered;
    let command;
    let schema;
    let settingsManager;
    let switchAccount;
    let unload;
    let ready;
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
        gateway: { ready: "ready" },
        on(_signal, listener) { ready = listener; },
        settings: {
            define(definition) {
                schema = definition.messageRemindersEnabled;
                settingsManager = definition.messageRemindersManage;
                assert.equal(schema.type, "switch");
                values.messageRemindersEnabled = persisted ?? schema.default;
                return values;
            }
        },
        stores,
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
        commands: withCommands ? { register(value) { command = value; } } : undefined,
        ui: {
            ...(initialPlace && { currentPlace() { return place; } }),
            ...fileDialogs,
            addMessageAction(action) {
                registered = action;
                return () => { actionRemovals++; };
            },
            openPage(content) {
                const state = { ...content, closed: false };
                pages.push(state);
                return { close() { state.closed = true; } };
            },
            ...(nativeInput && { supportsRevocablePageInput: true, supportsRevocablePageOnClose: true, openRevocablePage(content) {
                const state = { ...content, revoked: false };
                pages.push(state);
                return { revoke() { state.revoked = true; state.onClose?.(); } };
            } }),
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
        module, schema, action: registered, command, storage, reads, writes, pages, toasts, notices, links, sleeps, menu, button, press, manager, wake,
        async openSettingsManager() { settingsManager.onPress(); await setImmediate(); return pages.at(-1); },
        switchAccount, unload, ready, removals: () => actionRemovals,
        setPlace(value) { place = value; },
        async date(value, context = valid) {
            const replies = [];
            assert.equal(await command.execute("", {
                channelId: context.channelId, currentUserId: context.currentUserId, options: { date: value },
                reply(message) { replies.push(message); return "local-id"; }
            }), undefined, "a returned text would be posted to the channel");
            return replies;
        },
        toggle(value) {
            values.messageRemindersEnabled = value;
            schema.onChange(value);
        },
        advance(ms) { clock += ms; },
        state(userId = accountA) { return storage.get("MessageReminders:v1:" + userId)?.reminders ?? []; }
    };
}

const remindersAKey = "MessageReminders:v1:" + accountA;
const remindersBKey = "MessageReminders:v1:" + accountB;
const sourceRecord = {
    id: "original", channelId, guildId, messageId, createdAt: start - hour, dueAt: start + hour,
    notifiedAt: null, preview: "private-message-text", author: "private-username"
};
const backupBytes = (entries, props = {}) => new TextEncoder().encode(JSON.stringify({ dataStore: entries, ...props }));
const reminderEntry = (key, reminders) => [key, { version: 1, reminders }];

test("the native manager transfers Classic DataStore reminders, preserves local deadlines and cleans the bytes", async () => {
    const local = { ...sourceRecord, dueAt: start + 2 * hour };
    const future = { ...sourceRecord, id: "classic-future", messageId: otherMessageId };
    const historical = { ...sourceRecord, id: "original", messageId, channelId: otherChannelId, dueAt: start - hour / 2 };
    const incoming = backupBytes([
        reminderEntry(remindersAKey, [{ ...sourceRecord, id: "classic-local" }, future, historical]),
        reminderEntry(remindersBKey, [future]),
        ["other-plugin", { private: "unrelated-settings" }]
    ], { settings: { private: "unrelated-settings" }, quickCss: "ignore" });
    const initialStorage = new Map([reminderEntry(remindersAKey, [local])]);
    let download;
    let saved;
    const f = fixture({ enabled: true, initialPlace: valid, initialStorage, nativeInput: true, withCommands: false,
        fileDialogs: {
            async chooseLocalFile(options) {
                assert.equal(options.maxBytes, 8 * 1024 * 1024);
                return incoming;
            },
            async offerFileDownload(file) {
                download = file;
                saved = JSON.parse(new TextDecoder().decode(file.data));
                return "saved";
            }
        }
    });
    const manager = await f.openSettingsManager();
    await f.press(manager, "Importer des rappels");
    const preview = f.pages.at(-1);
    assert.match(preview.sections[0].text, /2 à ajouter · 1 déjà présents/);
    assert.equal(f.writes.length, 0);
    assert.ok(incoming.every(byte => byte === 0));
    await f.press(preview, "Confirmer l’import");

    assert.deepEqual(f.writes, [remindersAKey]);
    const [expired, added, preserved] = f.state();
    assert.equal(expired.channelId, otherChannelId);
    assert.notEqual(expired.id, local.id);
    assert.equal(expired.notifiedAt, start);
    assert.equal(added.id, future.id);
    assert.equal(added.preview, "");
    assert.equal(added.author, "");
    assert.deepEqual(preserved, local);
    assert.equal(f.notices.length, 0);
    assert.deepEqual(f.state(accountB), []);
    assert.ok(preview.revoked);

    await f.press(f.pages.at(-1), "Exporter les rappels");
    assert.equal(download.filename, "midnightcord-rappels.json");
    assert.ok(download.data.every(byte => byte === 0));
    const [exported] = saved.dataStore;
    assert.equal(saved.dataStore.length, 1);
    assert.equal(exported[0], remindersAKey);
    assert.ok(exported[1].reminders.every(reminder => !reminder.preview && !reminder.author));
    assert.deepEqual(Object.keys(saved), ["dataStore"]);

    const roundtrip = fixture({ enabled: true, initialPlace: valid, nativeInput: true, withCommands: false,
        fileDialogs: { async chooseLocalFile() { return backupBytes(saved.dataStore); } }
    });
    await roundtrip.press(await roundtrip.openSettingsManager(), "Importer des rappels");
    await roundtrip.press(roundtrip.pages.at(-1), "Confirmer l’import");
    assert.deepEqual(roundtrip.state(), exported[1].reminders);
});

test("reminder imports reject another account, duplicate DataStore keys and stale picker results", async () => {
    const foreign = reminderEntry(remindersBKey, [sourceRecord]);
    const own = reminderEntry(remindersAKey, [sourceRecord]);
    const alternatives = [[foreign], [own, own], [reminderEntry(remindersAKey, [sourceRecord, sourceRecord])],
        [reminderEntry(remindersAKey, [{ ...sourceRecord, channelId: "12345" }])]];
    for (const entries of alternatives) {
        const bytes = backupBytes(entries);
        const f = fixture({ enabled: true, initialPlace: valid, nativeInput: true,
            fileDialogs: { async chooseLocalFile() { return bytes; } }
        });
        await f.press(await f.openSettingsManager(), "Importer des rappels");
        assert.match(f.toasts.at(-1), /du compte actif/);
        assert.equal(f.pages.length, 1);
        assert.deepEqual(f.writes, []);
        assert.ok(bytes.every(byte => byte === 0));
    }

    let pick;
    const bytes = backupBytes([own]);
    const f = fixture({ enabled: true, initialPlace: valid, nativeInput: true,
        fileDialogs: { chooseLocalFile() { return new Promise(resolve => { pick = resolve; }); } }
    });
    await f.press(await f.openSettingsManager(), "Importer des rappels");
    f.setPlace({ ...valid, currentUserId: accountB });
    f.switchAccount(accountB);
    pick(bytes);
    await setImmediate();
    assert.ok(bytes.every(byte => byte === 0));
    assert.deepEqual(f.writes, []);
    assert.equal(f.pages.length, 1);
});

test("the native manager discards file selections and queued confirmations after its page closes", async () => {
    let pick;
    const entries = [reminderEntry(remindersAKey, [sourceRecord])];
    const f = fixture({ enabled: true, initialPlace: valid, nativeInput: true,
        fileDialogs: { chooseLocalFile() { return new Promise(resolve => { pick = resolve; }); } }
    });
    const manager = await f.openSettingsManager();
    await f.press(manager, "Importer des rappels");
    const bytes = backupBytes(entries);
    manager.onClose();
    pick(bytes);
    await setImmediate();
    assert.ok(bytes.every(byte => byte === 0));
    assert.equal(f.pages.length, 1);

    await f.press(await f.openSettingsManager(), "Importer des rappels");
    pick(backupBytes(entries));
    await setImmediate();
    const preview = f.pages.at(-1);
    f.button(preview, "Confirmer l’import").onPress();
    preview.onClose();
    await setImmediate();
    assert.deepEqual(f.writes, []);
});

test("local reminder transfers work without browser codecs in Sunbird", async t => {
    const utf8Check = { ...sourceRecord, preview: "Bonjour 🌘" };
    const bytes = backupBytes([reminderEntry(remindersAKey, [utf8Check])]);
    const Decoder = TextDecoder;
    for (const key of ["TextDecoder", "TextEncoder"]) {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value: undefined });
        t.after(() => Object.defineProperty(globalThis, key, descriptor));
    }
    let output;
    const f = fixture({ enabled: true, initialPlace: valid, nativeInput: true,
        fileDialogs: {
            async chooseLocalFile() { return bytes; },
            async offerFileDownload(file) { output = new Decoder().decode(file.data); return "saved"; }
        }
    });
    await f.press(await f.openSettingsManager(), "Importer des rappels");
    await f.press(f.pages.at(-1), "Confirmer l’import");
    await f.press(f.pages.at(-1), "Exporter les rappels");
    assert.equal(JSON.parse(output).dataStore[0][1].reminders[0].preview, "");
});

test("reminder imports recheck the active account and reject a changed list before saving", async () => {
    const future = { ...sourceRecord, id: "other", dueAt: start + 2 * hour, messageId: otherMessageId };
    for (const action of ["timer", "switch"]) {
        const f = fixture({ enabled: true, initialPlace: valid, nativeInput: true,
            initialStorage: new Map([reminderEntry(remindersAKey, [sourceRecord])]),
            fileDialogs: { async chooseLocalFile() { return backupBytes([reminderEntry(remindersAKey, [future])]); } }
        });
        await f.press(await f.openSettingsManager(), "Importer des rappels");
        const preview = f.pages.at(-1);
        if (action === "timer") {
            f.advance(hour);
            await f.wake();
        } else {
            f.setPlace({ ...valid, currentUserId: accountB });
            f.switchAccount(accountB);
        }
        await f.press(preview, "Confirmer l’import");
        assert.deepEqual(f.state().map(record => record.id), [sourceRecord.id]);
        assert.deepEqual(f.state(accountB), []);
        if (action === "timer") {
            assert.deepEqual(f.writes, [remindersAKey]);
            assert.match(f.toasts.at(-1), /La liste des rappels a changé/);
        } else assert.deepEqual(f.writes, []);
    }
});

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

function overdueStorage() {
    const stored = account => ({
        version: 1,
        reminders: [{
            id: "saved-" + account, channelId, guildId, messageId, preview: "", author: "",
            createdAt: start - hour * 2, dueAt: start - hour, notifiedAt: null
        }]
    });
    return new Map([[ "MessageReminders:v1:" + accountA, stored(accountA)], ["MessageReminders:v1:" + accountB, stored(accountB)]]);
}

test("resumes stored reminders when a native account comes to the foreground after startup", async () => {
    const f = fixture({ persisted: true, initialPlace: { currentUserId: null }, initialStorage: overdueStorage() });
    f.module.refresh();
    assert.deepEqual(f.reads, []);
    f.setPlace({ currentUserId: accountA });
    await f.wake();
    assert.deepEqual(f.reads, ["MessageReminders:v1:" + accountA]);
    assert.equal(f.notices.length, 1);
    assert.equal(f.state()[0].notifiedAt, start);
    assert.equal(f.state(accountB)[0].notifiedAt, null);
    f.ready();
    await setImmediate();
    assert.equal(f.notices.length, 1);
});

test("resumes on a late native ready event after the bounded startup wait expires", async () => {
    const f = fixture({ enabled: true, initialPlace: { currentUserId: null }, initialStorage: overdueStorage() });
    f.module.refresh();
    for (let attempt = 0; attempt < 5; attempt++) await f.wake();
    assert.equal(f.sleeps.length, 0);
    assert.deepEqual(f.reads, []);
    f.setPlace({ currentUserId: accountA });
    f.ready();
    await setImmediate();
    assert.equal(f.notices.length, 1);
});

test("a native account switch waits for agreement and disabling cancels all startup probes", async () => {
    const f = fixture({ enabled: true, initialPlace: { currentUserId: null }, initialStorage: overdueStorage() });
    f.module.refresh();
    f.switchAccount(accountB);
    f.setPlace({ currentUserId: accountA });
    f.ready();
    await f.wake();
    await f.wake();
    assert.deepEqual(f.reads, []);
    f.setPlace({ currentUserId: accountB });
    f.toggle(false);
    f.ready();
    await f.wake();
    assert.deepEqual(f.reads, []);
    f.toggle(true);
    await setImmediate();
    assert.deepEqual(f.reads, ["MessageReminders:v1:" + accountB]);
    assert.equal(f.notices.length, 1);
    assert.equal(f.state()[0].notifiedAt, null);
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

test("schedules the selected message at the submitted local date without sending to Discord", async () => {
    const f = fixture({ enabled: true, initialTime: new Date(2026, 11, 11, 14).getTime() });
    const page = await f.menu();
    assert.equal(f.command.name, "midnightcord-rappel-date");
    assert.equal(f.command.options[0].type, "text");
    await f.press(page, "Choisir une date…");
    const guidance = f.pages.at(-1);
    assert.match(guidance.sections[0].text, /\/midnightcord-rappel-date/);
    assert.equal(page.closed, true);
    assert.deepEqual(f.writes, []);
    await f.press(guidance, "Retour au composeur");
    assert.equal(guidance.closed, true);

    for (const invalid of ["2026-02-29 12:00", "2026-12-11 13:59", "2026-12-13 25:00", "2028-01-03 12:00"]) {
        assert.match((await f.date(invalid))[0], /date et une heure locales valides/);
    }
    assert.match((await f.date("2026-12-12 08:15", { ...valid, channelId: otherChannelId }))[0], /dans le salon où tu as choisi le rappel/);
    assert.deepEqual(await f.date("2026-12-12 08:15", { ...valid, currentUserId: accountB }), []);
    assert.deepEqual(f.writes, []);

    assert.deepEqual(await f.date("2026-12-12 08:15"), ["Rappel programmé."]);
    assert.equal(f.state()[0].dueAt, new Date(2026, 11, 12, 8, 15).getTime());
    assert.equal(f.state()[0].messageId, messageId);
    assert.equal(f.state()[0].channelId, channelId);
    assert.match((await f.date("2026-12-12 08:16"))[0], /Choisis une date depuis le menu/);
    assert.equal(f.writes.length, 1);
});

test("native custom dates with no context account require the same live account and channel", async () => {
    const place = { currentUserId: accountA, channelId: valid.channelId };
    const f = fixture({ enabled: true, initialPlace: place, initialTime: new Date(2026, 11, 11, 14).getTime() });
    await f.press(await f.menu(), "Choisir une date…");
    const context = { currentUserId: null, channelId: place.channelId };
    const date = "2026-12-12 08:15";

    f.setPlace({ ...place, channelId: otherChannelId });
    assert.deepEqual(await f.date(date, context), []);
    f.setPlace({ ...place, currentUserId: null });
    assert.deepEqual(await f.date(date, context), []);

    f.setPlace(place);
    const pending = f.date(date, context);
    f.setPlace({ ...place, currentUserId: accountB });
    assert.deepEqual(await pending, []);
    assert.deepEqual(f.writes, [], "a pending command cannot save after an unannounced account switch");

    f.setPlace(place);
    assert.deepEqual(await f.date(date, { ...context, currentUserId: accountB }), []);
    assert.deepEqual(await f.date(date, context), ["Rappel programmé."]);
    assert.equal(f.state()[0].dueAt, new Date(2026, 11, 12, 8, 15).getTime());
    assert.deepEqual(f.state(accountB), []);
});

test("the native settings manager and date input work without a command or previously observed account", async () => {
    const place = { currentUserId: accountA, channelId };
    const f = fixture({ enabled: true, withCommands: false, initialPlace: place,
        initialTime: new Date(2026, 11, 11, 14).getTime(), nativeInput: true });
    const date = "2026-12-12 08:15";
    const context = { ...valid, channelId };
    const manager = await f.openSettingsManager();
    assert.equal(manager.sections[0].text, "Aucun rappel programmé.");
    const menu = await f.menu(context);
    await f.press(menu, "Choisir une date…");
    const picker = f.pages.at(-1);
    const input = picker.sections.find(section => section.type === "input");
    assert.equal(input.initial, "2026-12-11 15:00");
    input.onSubmit("2026-12-11 13:59");
    assert.match(f.toasts.at(-1), /date et une heure locales valides/);
    f.setPlace({ ...place, channelId: otherChannelId });
    input.onSubmit(date);
    await setImmediate();
    assert.equal(f.writes.length, 0);
    f.setPlace(place);
    input.onSubmit(date);
    input.onSubmit(date);
    await setImmediate();
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.state().map(record => [record.channelId, record.messageId, record.dueAt]),
        [[channelId, messageId, new Date(2026, 11, 12, 8, 15).getTime()]]);
    assert.ok(picker.revoked);
    assert.equal(f.toasts.at(-1), "Rappel programmé.");

    await f.press(await f.menu(context), "Choisir une date…");
    const stale = f.pages.at(-1);
    f.switchAccount(accountB);
    await setImmediate();
    assert.equal(stale.revoked, true);
    stale.sections.find(section => section.type === "input").onSubmit(date);
    assert.equal(f.writes.length, 1);
});

test("expires custom date selections and invalidates them on account switch or disabled commands", async () => {
    const f = fixture({ enabled: true });
    await f.press(await f.menu(), "Choisir une date…");
    f.advance(5 * 60_000);
    assert.match((await f.date("2026-12-12 08:15"))[0], /Choisis une date depuis le menu/);
    await f.press(await f.menu(), "Choisir une date…");
    f.switchAccount(accountB);
    await setImmediate();
    assert.deepEqual(await f.date("2026-12-12 08:15"), []);
    assert.match((await f.date("2026-12-12 08:15", { ...valid, currentUserId: accountB }))[0], /Choisis une date depuis le menu/);
    assert.deepEqual(f.writes, []);

    const withoutCommands = fixture({ enabled: true, withCommands: false });
    const schedule = await withoutCommands.menu();
    assert.deepEqual(schedule.sections[1].buttons.map(({ label }) => label), ["Dans une heure", "Demain à 9 h"]);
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

function messageCache(t, { owner = accountA, kind = 1, cached = {} } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB NOT NULL)");
    }
    function write(table, key, value) {
        db.prepare("INSERT INTO " + table + " VALUES (?, ?)").run(key, Buffer.from(JSON.stringify(value)));
    }
    write("meta", "me", { id: owner });
    write("channels", "0".repeat(20) + ":" + channelId.padStart(20, "0"), { id: channelId, type: kind });
    write("messages", channelId.padStart(20, "0") + ":" + messageId.padStart(20, "0"),
        { id: messageId, channel_id: channelId, ...cached });
    let requests = 0;
    return {
        requests: () => requests,
        async sql(query, ...args) {
            requests++;
            return db.prepare(query).all(Object.fromEntries(args.map((value, index) => [index + 1, value])));
        }
    };
}

const nativeDm = {
    channelId, messageId, currentUserId: null,
    message: { id: messageId, channel_id: channelId, content: "private-message-text" }
};

test("uses the actual native DM row without channel_type to program and open a private reminder", async t => {
    for (const kind of [1, 3]) {
        const cache = messageCache(t, { kind });
        const f = fixture({
            enabled: true, withCommands: false, initialPlace: { currentUserId: accountA, channelId }, stores: cache
        });
        assert.equal(f.action.visible(nativeDm), true);
        assert.equal(cache.requests(), 0, "opening a context menu must not read the cache");
        await f.press(await f.menu(nativeDm), "Dans une heure");
        assert.equal(cache.requests(), 1);
        assert.deepEqual(f.state().map(record => [record.channelId, record.guildId, record.messageId, record.preview]),
            [[channelId, null, messageId, ""]]);
        const page = await f.manager();
        await f.press(page, "Ouvrir le message");
        assert.deepEqual(f.links, ["https://discord.com/channels/@me/" + channelId + "/" + messageId]);
    }
});

test("rejects cross-account, public, deleted, hidden and mismatched native cache records", async t => {
    for (const scenario of [
        { owner: accountB },
        { kind: 0 },
        { cached: { deleted: true } },
        { cached: { flags: 1 << 6 } },
        { cached: { id: otherMessageId } },
        { cached: { channel_id: otherChannelId } },
        { cached: { guild_id: guildId } }
    ]) {
        const cache = messageCache(t, scenario);
        const f = fixture({ enabled: true, initialPlace: { currentUserId: accountA, channelId }, stores: cache });
        await f.menu(nativeDm);
        assert.deepEqual(f.pages, []);
        assert.deepEqual(f.writes, []);
        assert.match(f.toasts.at(-1), /Impossible de confirmer/);
        assert.equal(cache.requests(), 1);
    }
    const legacy = fixture({ enabled: true, initialPlace: { currentUserId: accountA, channelId } });
    assert.equal(legacy.action.visible(nativeDm), false);
    await legacy.press(await legacy.menu({ ...nativeDm, currentUserId: accountA,
        message: { ...nativeDm.message, channel_type: 1 } }), "Dans une heure");
    assert.equal(legacy.state().length, 1);
});

test("drops stale private schedules during verification and after leaving the conversation", async t => {
    let finish;
    const cache = messageCache(t);
    const place = { currentUserId: accountA, channelId };
    const f = fixture({
        enabled: true, initialPlace: place,
        stores: { async sql(...args) {
            await new Promise(resolve => { finish = resolve; });
            return cache.sql(...args);
        } }
    });
    const first = f.menu(nativeDm);
    await setImmediate();
    assert.equal(typeof finish, "function");
    f.setPlace({ ...place, currentUserId: accountB });
    finish();
    await first;
    assert.deepEqual(f.pages, []);

    f.setPlace(place);
    const delayed = f.menu(nativeDm);
    await setImmediate();
    const manager = await f.manager();
    finish();
    await delayed;
    assert.deepEqual(f.pages, [manager], "a pending reminder cannot displace a newer manager page");

    const ready = fixture({ enabled: true, initialPlace: place, stores: cache });
    const page = await ready.menu(nativeDm);
    ready.setPlace({ ...place, channelId: otherChannelId });
    await ready.press(page, "Dans une heure");
    assert.deepEqual(ready.writes, []);
});
