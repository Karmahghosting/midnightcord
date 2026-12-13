/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerUserMessagesPronouns } from "../user-messages-pronouns.mts";

const account = "123456789012345678";
const channelId = "223456789012345678";
const guildId = "323456789012345678";
const author = "423456789012345678";
const other = "523456789012345678";
const messageId = "623456789012345678";
const nextMessage = "723456789012345678";
const success = (value, status = 200) => ({ status, ok: status === 200, text: () => JSON.stringify(value) });
const authorPath = `/users/${author}/profile?with_mutual_guilds=false&guild_id=${guildId}`;

function fixture({ enabled = true, nativeHeader = true, provider = true, defaults = {}, dm = false } = {}) {
    const calls = [], notices = [], sleepers = [];
    const deletions = new Set();
    const place = { currentUserId: account, channelId, guildId: dm ? null : guildId };
    const context = (id = messageId, user = author) => ({
        ...place, messageId: id,
        message: { id, channel_id: place.channelId, guild_id: place.guildId, author: { id: user, bot: false, system: false }, type: 0 }
    });
    const hooks = {};
    let updateCount = 0, removed = 0, time = 10_000;
    let accessory, action, schema, switchAccount, unload, values;
    const module = registerUserMessagesPronouns({
        settings: { define(spec) {
            schema = spec;
            return values = Object.fromEntries(Object.entries(spec).map(([key, setting]) => [key, setting.default]));
        } },
        discord: { getForForeground: provider ? async (accountId, path) => {
            calls.push([accountId, path]);
            const user = /^\/users\/(\d+)\/profile/.exec(path)?.[1];
            return hooks.get ? hooks.get(user) : success({
                user: { id: user }, user_profile: { pronouns: "Elle/La" },
                guild_member_profile: { guild_id: guildId, pronouns: "Iel/lui" }
            });
        } : undefined },
        ui: {
            supportsMessageAccessoryHeader: nativeHeader,
            currentPlace: () => ({ ...place }),
            addMessageAccessory(options) {
                accessory = options;
                return Object.assign(() => { removed++; }, { update() { updateCount++; } });
            },
            addMessageAction(options) { action = options; return () => { removed++; }; },
            wasNativeMessageDeleted: (accountId, message) => deletions.has(`${accountId}:${message}`),
            toast: value => notices.push(value)
        },
        sleep: () => new Promise(resolve => sleepers.push(resolve)),
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled, ...defaults }, () => time);
    return {
        module, schema, action, accessory, context, place, calls, hooks, notices, unload,
        get redraws() { return updateCount; },
        get removes() { return removed; },
        set(key, value) { values[key] = value; schema[key].onChange(); },
        switch(next) { place.currentUserId = next; switchAccount(next); },
        delete(id) { deletions.add(`${place.currentUserId}:${id}`); },
        async advance(ms) { time += ms; sleepers.shift()?.(); await setImmediate(); },
        async request(selected = context()) {
            assert.equal(action.visible(selected), true);
            action.onPress(selected);
            await setImmediate();
        }
    };
}

test("renders confirmed Discord pronouns in the native header without any default background profile requests", async () => {
    const f = fixture();
    assert.equal(f.module.title, "UserMessagesPronouns");
    assert.equal(f.accessory.placement, "header");
    assert.equal(f.schema.userMessagesPronounsAutoLookup.default, false);
    assert.equal(f.accessory.shouldHydrate(f.context()), false);
    assert.equal(f.accessory.render(f.context()), undefined);
    assert.deepEqual(f.calls, []);
    await f.request();
    assert.deepEqual(f.calls, [[account, authorPath]]);
    assert.equal(f.redraws, 1);
    assert.equal(f.accessory.shouldHydrate(f.context()), true);
    assert.deepEqual(f.accessory.render(f.context()), { text: "• iel/lui" });
    assert.deepEqual(f.accessory.render(f.context(nextMessage)), { text: "• iel/lui" });
    f.set("userMessagesPronounsFormat", "CAPITALIZED");
    assert.deepEqual(f.accessory.render(f.context()), { text: "• Iel/lui" });
    await f.request(f.context(nextMessage));
    assert.equal(f.calls.length, 1);
});

test("uses the verified guild override only for its server and respects private or malformed responses", async () => {
    for (const [factory, expected] of [
        [id => success({ user: { id }, user_profile: { pronouns: " Elle\n/La " }, guild_member_profile: { guild_id: other, pronouns: "wrong" } }), "• elle/la"],
        [id => success({ private: true, user: { id }, user_profile: { pronouns: "hidden" } }), undefined],
        [() => success({ user: { id: other }, user_profile: { pronouns: "wrong person" } }), undefined],
        [id => success({ user: { id, system: true }, user_profile: { pronouns: "system content" } }), undefined],
        [id => success({ user: { id }, user_profile: { pronouns: "invalid\u202e" } }), undefined],
        [id => success({ user: { id }, user_profile: { pronouns: "x".repeat(41) } }), undefined]
    ]) {
        const f = fixture();
        f.hooks.get = factory;
        await f.request();
        assert.deepEqual(f.accessory.render(f.context())?.text, expected);
        await f.request();
        assert.equal(f.calls.length, 1);
    }
    const dm = fixture({ dm: true });
    await dm.request();
    assert.deepEqual(dm.calls, [[account, `/users/${author}/profile?with_mutual_guilds=false`]]);
    assert.equal(dm.accessory.render(dm.context())?.text, "• elle/la");
});

test("requires an exact visible message proof and skips hidden, synthetic, bot, system and excluded self rows", async () => {
    const f = fixture({ defaults: { showSelf: false } });
    f.set("userMessagesPronounsAutoLookup", true);
    const context = f.context();
    for (const invalid of [
        { currentUserId: other }, { currentUserId: null }, { channelId: null }, { channelId: other }, { guildId: other }, { message: undefined },
        ...[
            { id: other }, { channel_id: other }, { guild_id: other }, { type: 24 }, { webhook_id: other }, { flags: 1 << 6 },
            { deleted: true }, { redacted: true }, { deleted_at: "2026-01-01" }, { author: { id: account } },
            { author: { id: author, bot: true } }, { author: { id: author, system: true } }
        ].map(fields => ({ message: { ...context.message, ...fields } }))
    ]) {
        const wrong = { ...context, ...invalid };
        assert.equal(f.action.visible(wrong), false);
        assert.equal(f.accessory.render(wrong), undefined);
    }
    f.delete(context.messageId);
    assert.equal(f.action.visible(context), false);
    assert.equal(f.accessory.render(context), undefined);
    assert.deepEqual(f.calls, []);
});

test("deduplicates visible lookups and bounds the automatic request rate", async () => {
    const f = fixture();
    f.set("userMessagesPronounsAutoLookup", true);
    const wait = Promise.withResolvers();
    f.hooks.get = () => wait.promise;
    assert.equal(f.accessory.render(f.context()), undefined);
    assert.equal(f.accessory.render(f.context(nextMessage)), undefined);
    assert.equal(f.accessory.render(f.context(nextMessage, other)), undefined);
    assert.deepEqual(f.calls, [[account, authorPath]]);
    wait.resolve(success({ user: { id: author }, user_profile: { pronouns: "Il/lui" } }));
    await setImmediate();
    assert.equal(f.accessory.render(f.context(nextMessage))?.text, "• il/lui");

    f.hooks.get = id => success({ user: { id }, user_profile: { pronouns: "Il/lui" } });
    for (let index = 0; index < 14; index++) {
        f.accessory.render(f.context(nextMessage, `8234567890123456${String(index).padStart(2, "0")}`));
        await setImmediate();
    }
    assert.equal(f.calls.length, 8);
    await f.advance(60_001);
    f.accessory.render(f.context(nextMessage, other));
    await setImmediate();
    assert.equal(f.calls.length, 9);
});

test("expires cached headers and suppresses stale account, message and settings results", async () => {
    const expires = fixture();
    await expires.request();
    const redraws = expires.redraws;
    await expires.advance(5 * 60_000 + 1);
    assert.equal(expires.accessory.render(expires.context()), undefined);
    assert.equal(expires.redraws, redraws + 1);

    for (const cancel of [
        f => { f.switch(other); f.switch(account); }, f => { f.place.channelId = other; },
        f => { f.delete(messageId); }, f => { f.set("userMessagesPronounsEnabled", false); }, f => f.unload()
    ]) {
        const f = fixture();
        const wait = Promise.withResolvers();
        f.hooks.get = () => wait.promise;
        const source = f.context();
        await f.request(source);
        cancel(f);
        wait.resolve(success({ user: { id: author }, user_profile: { pronouns: "À masquer" } }));
        await setImmediate();
        assert.equal(f.accessory.render(source), undefined);
        assert.deepEqual(f.notices, []);
        assert.equal(f.calls.length, 1);
    }
});

test("pauses after a Discord rate limit and retains neither retries nor duplicate stale menu clicks", async () => {
    const f = fixture();
    f.hooks.get = () => success({}, 429);
    await f.request();
    assert.match(f.notices.at(-1), /en pause/u);
    await f.request(f.context(nextMessage, other));
    assert.equal(f.calls.length, 1);
    await f.advance(60_001);
    const first = f.context();
    assert.equal(f.action.visible(first), true);
    f.action.onPress(f.context(nextMessage, other));
    f.action.onPress(first);
    assert.equal(f.calls.length, 1);
    f.unload();
    assert.equal(f.removes, 2);
    for (const options of [{ nativeHeader: false }, { provider: false }]) assert.equal(fixture(options).module, undefined);
});
