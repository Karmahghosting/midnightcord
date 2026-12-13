/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerRepeatAndReply } from "../repeat-and-reply.mts";

const accountId = "123456789012345678";
const otherAccount = "223456789012345678";
const channelId = "323456789012345678";
const otherChannel = "423456789012345678";
const guildId = "523456789012345678";
const otherGuild = "623456789012345678";
const messageId = "723456789012345678";
const otherMessage = "823456789012345678";
const text = " Merci, Élodie 👋\n\tJe confirme. ";
const openReply = { accountId, channelId, expectedMessageId: null, messageId, mention: false };
const clearReply = { accountId, channelId, expectedMessageId: messageId, messageId: null };

function fixture({ enabled, without, privateChat = false } = {}) {
    const place = { currentUserId: accountId, channelId, guildId: privateChat ? null : guildId };
    const operations = [], notices = [];
    let action, schema, settings, switchAccount, unload, removed = 0;
    let reply = null;
    const hooks = {};
    const host = {
        settings: { define(spec) {
            schema = spec;
            settings = { repeatAndReplyEnabled: spec.repeatAndReplyEnabled.default };
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(options) {
                action = options;
                return () => { removed++; };
            },
            async replyDraftForForeground(scope) {
                operations.push(["read", scope]);
                await hooks.beforeRead?.();
                return reply;
            },
            async setReplyDraftForForeground(change) {
                operations.push(["reply", change]);
                await hooks.beforeWrite?.(change);
                if (change.expectedMessageId !== reply || change.accountId !== place.currentUserId || change.channelId !== place.channelId) return false;
                reply = change.messageId;
                return true;
            },
            async insertComposerForForeground(draft) {
                operations.push(["insert", draft]);
                return hooks.insert ? hooks.insert(draft) : true;
            },
            toast: notice => notices.push(notice)
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    if (without) {
        if (without in host) delete host[without];
        else delete host.ui[without];
    }
    const module = registerRepeatAndReply(host, { enabled });
    const context = {
        currentUserId: accountId, channelId, messageId,
        message: { id: messageId, channel_id: channelId, guild_id: place.guildId, type: 0, content: text }
    };
    return {
        action, module, schema, place, context, hooks, operations, notices, unload,
        get removed() { return removed; },
        get reply() { return reply; },
        set reply(value) { reply = value; },
        enable(value) {
            settings.repeatAndReplyEnabled = value;
            schema.repeatAndReplyEnabled.onChange();
        },
        switchAccount(next) {
            place.currentUserId = next;
            switchAccount(next);
        },
        async press(selected = context) {
            action.onPress(selected);
            await setImmediate();
        }
    };
}

test("enables the native menu in settings and prepares an exact non-pinging reply without sending", async () => {
    const f = fixture();
    assert.equal(f.module.title, "RepeatMessages");
    assert.equal(f.schema.repeatAndReplyEnabled.type, "switch");
    assert.equal(f.schema.repeatAndReplyEnabled.default, false);
    assert.equal(f.action.visible(f.context), false);
    await f.press();
    assert.deepEqual(f.operations, []);
    f.enable(true);
    assert.equal(f.action.visible(f.context), true);
    await f.press();
    await f.press();
    assert.equal(f.reply, messageId);
    assert.deepEqual(f.operations, [
        ["read", { accountId, channelId }],
        ["reply", openReply],
        ["read", { accountId, channelId }],
        ["insert", { accountId, channelId, text }]
    ]);
    assert.deepEqual(f.notices, []);
});

test("uses the verified conversation for DMs and builds with no foreground guild ID", async () => {
    for (const privateChat of [true, false]) {
        const f = fixture({ enabled: true, privateChat });
        delete f.place.guildId;
        assert.equal(f.action.visible(f.context), true);
        await f.press();
        assert.deepEqual(f.operations.at(-1), ["insert", { accountId, channelId, text }]);
    }
});

test("fails closed without native verified draft and composer functions", () => {
    for (const without of ["currentPlace", "addMessageAction", "replyDraftForForeground", "setReplyDraftForForeground",
        "insertComposerForForeground", "onAccountSwitch", "onUnload"]) {
        const f = fixture({ enabled: true, without });
        assert.equal(f.module, undefined, without);
        assert.equal(f.schema, undefined, without);
    }
});

test("omits hidden content, signed attachments, unsafe text and text beyond the real native limit", () => {
    const f = fixture({ enabled: true });
    for (const content of [undefined, "\n\t", "||secret", "@HeRe", "<@&123>", "@eve\u200bryone", " \n /command",
        " \n ／command", "spoiler ｜｜hidden", "bad\0text", "bad\u202etext", "bad\ud800text",
        "https://cdn.discordapp.com/attachments/1/2/file.png?test=1", "https://media.discordapp.net/ephemeral-attachments/1/2/file.png",
        "api_key = \"synthetic-0123456789\"", "あ".repeat(1366), "a".repeat(2001)]) {
        assert.equal(f.action.visible({ ...f.context, message: { ...f.context.message, content } }), false, content?.slice(0, 40));
    }
    for (const message of [
        { deleted: true }, { redacted: true }, { deleted_at: "2026-01-01" }, { type: 23 }, { flags: NaN }, { flags: -1 }, { flags: 2 ** 32 },
        ...[3, 6, 7, 9, 13, 14, 15, 17].map(bit => ({ flags: 1 << bit }))
    ]) assert.equal(f.action.visible({ ...f.context, message: { ...f.context.message, ...message } }), false);
    for (const content of ["👩‍💻", "🦊".repeat(1000), "あ".repeat(1365), "Un lien https://example.invalid/a"]) {
        assert.equal(f.action.visible({ ...f.context, message: { ...f.context.message, flags: 1 << 2, content } }), true);
    }
});

test("requires a fresh menu on the exact message, account, channel and content", async t => {
    let now = 0;
    t.mock.method(Date, "now", () => now);
    const f = fixture({ enabled: true });
    for (const mismatch of [
        { messageId: otherMessage, message: { ...f.context.message, id: otherMessage } },
        { channelId: otherChannel }, { message: { ...f.context.message, channel_id: otherChannel } },
        { currentUserId: otherAccount }, { message: { ...f.context.message, guild_id: otherGuild } },
        { message: { ...f.context.message, content: "Texte modifié" } }
    ]) {
        assert.equal(f.action.visible(f.context), true);
        await f.press({ ...f.context, ...mismatch });
        await f.press();
    }
    assert.equal(f.action.visible(f.context), true);
    now += 60_001;
    await f.press();
    assert.equal(f.action.visible(f.context), true);
    f.switchAccount(otherAccount);
    f.switchAccount(accountId);
    await f.press();
    assert.equal(f.action.visible(f.context), true);
    f.enable(false);
    f.enable(true);
    await f.press();
    assert.equal(f.action.visible(f.context), true);
    f.unload();
    await f.press();
    assert.equal(f.removed, 1);
    assert.deepEqual(f.operations, []);
});

test("preserves existing replies and rechecks the local draft after opening the target", async () => {
    const occupied = fixture({ enabled: true });
    occupied.reply = otherMessage;
    assert.equal(occupied.action.visible(occupied.context), true);
    await occupied.press();
    assert.equal(occupied.reply, otherMessage);
    assert.deepEqual(occupied.operations, [["read", { accountId, channelId }]]);
    assert.match(occupied.notices[0], /Ferme la réponse/);

    const changed = fixture({ enabled: true });
    changed.hooks.beforeRead = () => {
        if (changed.reply === messageId) changed.reply = otherMessage;
    };
    assert.equal(changed.action.visible(changed.context), true);
    await changed.press();
    assert.equal(changed.reply, otherMessage);
    assert.deepEqual(changed.operations.map(([kind]) => kind), ["read", "reply", "read"]);
});

test("rolls back a declined insertion without touching a different reply", async () => {
    const f = fixture({ enabled: true });
    f.hooks.insert = () => false;
    assert.equal(f.action.visible(f.context), true);
    await f.press();
    assert.equal(f.reply, null);
    assert.deepEqual(f.operations.at(-1), ["reply", clearReply]);
    assert.match(f.notices[0], /champ du message/);

    f.hooks.insert = () => { f.reply = otherMessage; return false; };
    assert.equal(f.action.visible(f.context), true);
    await f.press();
    assert.equal(f.reply, otherMessage);
    assert.deepEqual(f.operations.at(-1), ["reply", clearReply]);
});

test("keeps the reply target if insertion outcome becomes unknown", async () => {
    const f = fixture({ enabled: true });
    f.hooks.insert = () => { throw new Error("fixture result lost"); };
    assert.equal(f.action.visible(f.context), true);
    await f.press();
    assert.equal(f.reply, messageId);
    assert.match(f.notices[0], /Vérifie le brouillon/);
    assert.equal(f.operations.at(-1)[0], "insert");
});

test("cleans up a pending local reply when disabled and rejects a second action while pending", async () => {
    const f = fixture({ enabled: true });
    const wait = Promise.withResolvers();
    f.hooks.beforeWrite = change => change.messageId !== null ? wait.promise : undefined;
    assert.equal(f.action.visible(f.context), true);
    await f.press();
    assert.deepEqual(f.operations.at(-1), ["reply", openReply]);
    assert.equal(f.action.visible(f.context), false);
    await f.press();
    f.enable(false);
    wait.resolve();
    await setImmediate();
    assert.equal(f.reply, null);
    assert.equal(f.operations.some(([kind]) => kind === "insert"), false);
    assert.deepEqual(f.operations.at(-1), ["reply", clearReply]);
});

test("never inserts or clears after switching account or channel during verification", async () => {
    for (const switchScope of [
        f => f.switchAccount(otherAccount),
        f => { f.switchAccount(otherAccount); f.switchAccount(accountId); },
        f => { f.place.channelId = otherChannel; },
        f => { f.place.guildId = otherGuild; }
    ]) {
        const f = fixture({ enabled: true });
        const wait = Promise.withResolvers();
        f.hooks.beforeRead = () => f.reply === messageId ? wait.promise : undefined;
        assert.equal(f.action.visible(f.context), true);
        await f.press();
        assert.equal(f.reply, messageId);
        switchScope(f);
        wait.resolve();
        await setImmediate();
        assert.deepEqual(f.operations.map(([kind]) => kind), ["read", "reply", "read"]);
        assert.deepEqual(f.notices, []);
    }
});
