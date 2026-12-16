/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerJumpTo } from "../jump-to.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const guild = "323456789012345678";
const channel = "423456789012345678";
const selected = "523456789012345678";
const author = "623456789012345678";
const resultId = "723456789012345678";
const otherId = "823456789012345678";

const success = body => ({ status: 200, ok: true, text: () => JSON.stringify(body) });
const one = (options = {}) => ({ id: resultId, channel_id: channel, author: { id: author }, ...options });
const search = order =>
    `/guilds/${guild}/messages/search?channel_id=${channel}&author_id=${author}&sort_by=timestamp&sort_order=${order}&limit=1`;
const messagePath = `/channels/${channel}/messages/${resultId}`;

function messageContext() {
    return {
        channelId: channel, currentUserId: account, messageId: selected,
        message: { id: selected, channel_id: channel, guild_id: guild, author: { id: author } }
    };
}
const channelMenu = { target: "channel", id: channel, channelId: channel, currentUserId: account };

function fixture(enabled = true, capabilities = {}) {
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const requests = [];
    const pages = [];
    const clipboard = [];
    const opened = [];
    const toasts = [];
    const messageActions = [];
    const channelActions = [];
    let settings, toggle, switched, unload;
    let responder = async path => {
        if (path === messagePath) return success(one());
        return path.includes("/search") ? success({ messages: [[one()]] }) : success([one()]);
    };
    const host = {
        settings: { define(schema) {
            toggle = schema.jumpToEnabled.onChange;
            settings = { jumpToEnabled: schema.jumpToEnabled.default };
            return settings;
        } },
        discord: {
            async get(...args) {
                requests.push(args);
                return responder(args[0]);
            },
            ...(capabilities.scoped && { async getForForeground(...args) {
                requests.push(args);
                return responder(args[1]);
            } }),
            ...(capabilities.canRead && { canReadForForeground: capabilities.canRead })
        },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(action) {
                messageActions.push(action);
                return () => { messageActions.splice(messageActions.indexOf(action), 1); };
            },
            addMenuAction(action) {
                channelActions.push(action);
                return () => { channelActions.splice(channelActions.indexOf(action), 1); };
            },
            openRevocablePage(data) {
                const page = { ...data, revoked: false, revoke() { this.revoked = true; } };
                pages.push(page);
                return page;
            },
            ...(capabilities.close && { supportsRevocablePageOnClose: true }),
            openUrl: url => opened.push(url),
            copy: text => clipboard.push(text),
            toast: text => toasts.push(text)
        },
        onAccountSwitch(handler) { switched = handler; },
        onUnload(handler) { unload = handler; }
    };
    if (capabilities.omit) delete host.ui[capabilities.omit];
    return {
        host, place, requests, pages, clipboard, opened, toasts, messageActions, channelActions,
        module: registerJumpTo(host, { enabled }),
        get authorMenu() { return messageActions[0]; },
        get directMenu() { return messageActions[1]; },
        get channelMenu() { return channelActions[0]; },
        handleRequest(fn) { responder = fn; },
        enable(value) { settings.jumpToEnabled = value; toggle(); },
        switchAccount(id) { place.currentUserId = id; switched(id); },
        unload() { unload(); }
    };
}

function copyButton(page) {
    return page.sections.find(section => section.type === "buttons").buttons[0];
}

function openButton(page) {
    return page.sections.find(section => section.type === "buttons").buttons.find(button => button.label === "Ouvrir le message dans Discord");
}

test("the author menu opts in and uses only the exact first/last documented search after a click", async () => {
    const f = fixture(false);
    const context = messageContext();
    assert.equal(f.module.title, "JumpTo");
    assert.equal(f.authorMenu.visible(context), false);
    f.authorMenu.children[0].onPress(context);
    assert.deepEqual(f.requests, []);
    f.enable(true);
    assert.equal(f.authorMenu.visible(context), true);
    assert.equal(f.directMenu.visible(context), false);
    assert.deepEqual(f.requests, []);

    f.authorMenu.children[0].onPress(context);
    f.authorMenu.children[1].onPress(context);
    await setImmediate();
    assert.deepEqual(f.requests, [[search("asc")]]);
    assert.equal(f.pages[0].title, "Premier message de cet auteur");
    assert.deepEqual(f.clipboard, []);
    copyButton(f.pages[0]).onPress();
    const url = `https://discord.com/channels/${guild}/${channel}/${resultId}`;
    assert.deepEqual(f.clipboard, [url]);
    assert.deepEqual(f.pages[0].sections[0], { type: "text", text: url });

    f.authorMenu.children[1].onPress({ ...context, currentUserId: null });
    await setImmediate();
    assert.deepEqual(f.requests, [[search("asc")], [search("desc")]]);
    assert.equal(f.pages[0].revoked, true);
    assert.equal(f.pages[1].title, "Dernier message de cet auteur");
    copyButton(f.pages[0]).onPress();
    assert.deepEqual(f.clipboard, [url]);
});

test("the author search requires the active guild/channel and a valid non-hidden selected message", () => {
    const f = fixture();
    for (const context of [
        { ...messageContext(), currentUserId: otherAccount },
        { ...messageContext(), channelId: otherId },
        { ...messageContext(), messageId: otherId },
        { ...messageContext(), message: { ...messageContext().message, guild_id: otherId } },
        { ...messageContext(), message: { ...messageContext().message, channel_id: otherId } },
        { ...messageContext(), message: { ...messageContext().message, flags: 1 << 6 } },
        { ...messageContext(), message: { ...messageContext().message, author: { id: `${author}?limit=25` } } }
    ]) {
        assert.equal(f.authorMenu.visible(context), false);
        f.authorMenu.children[0].onPress(context);
    }
    f.place.guildId = null;
    f.authorMenu.children[0].onPress({ ...messageContext(), message: { ...messageContext().message, guild_id: null } });
    f.place.currentUserId = null;
    f.channelMenu.onPress(channelMenu);
    assert.deepEqual(f.requests, []);
});

test("mismatched and oversized results are rejected, and an indexing or permission response never triggers more requests", async () => {
    const f = fixture();
    for (const reply of [
        success({ messages: [[one({ channel_id: otherId })]] }),
        success({ messages: [[one({ guild_id: otherId })]] }),
        success({ messages: [[one({ author: { id: otherId } })]] }),
        success({ messages: [[one({ id: `${resultId}/extra` })]] }),
        success({ messages: [[one({ flags: 1 << 15 })]] }),
        success({ messages: [[one(), one()]] }),
        success({ messages: [[one()], [one()]] }),
        success({ messages: [one()] }),
        success({ messages: [] }),
        success({ messages: [[one()]], doing_deep_historical_index: true }),
        { status: 200, ok: true, text: () => "x".repeat(256 * 1024 + 1) },
        { status: 202, ok: true, text() { assert.fail("Indexing response must not be read"); } },
        { status: 403, ok: false, text() { assert.fail("Permission response must not be read"); } }
    ]) {
        f.handleRequest(async () => reply);
        const before = f.requests.length;
        f.authorMenu.children[1].onPress(messageContext());
        await setImmediate();
        assert.equal(f.requests.length, before + 1);
        assert.equal(f.pages.length, 0);
    }
    assert.ok(f.toasts.some(text => text.includes("indexe")));
    assert.ok(f.toasts.some(text => text.includes("Aucun message")));
    assert.deepEqual(f.clipboard, []);
});

test("the latest channel link uses the exact active guild channel", async () => {
    const f = fixture();
    const wrongMenus = [
        { ...channelMenu, id: otherId },
        { ...channelMenu, channelId: otherId },
        { ...channelMenu, currentUserId: otherAccount },
        { ...channelMenu, target: "guild" }
    ];
    for (const wrong of wrongMenus) {
        assert.equal(f.channelMenu.visible(wrong), false);
        f.channelMenu.onPress(wrong);
    }
    assert.deepEqual(f.requests, []);
    f.channelMenu.onPress(channelMenu);
    await setImmediate();
    assert.deepEqual(f.requests, [[`/channels/${channel}/messages?limit=1`]]);
    copyButton(f.pages[0]).onPress();
    assert.deepEqual(f.clipboard, [`https://discord.com/channels/${guild}/${channel}/${resultId}`]);
});

test("only a confirmed direct/group DM can use the latest private-message result", async () => {
    const context = { ...messageContext(), message: { ...messageContext().message, guild_id: null } };
    for (const type of [1, 3, 0]) {
        const f = fixture();
        f.place.guildId = null;
        f.handleRequest(async path => path.endsWith("limit=1") ? success([one()]) : success({ id: channel, type }));
        assert.equal(f.authorMenu.visible(context), false);
        assert.equal(f.directMenu.visible(context), true);
        f.directMenu.onPress(context);
        await setImmediate();
        const requests = [[`/channels/${channel}`]];
        if (type !== 0) requests.push([`/channels/${channel}/messages?limit=1`]);
        assert.deepEqual(f.requests, requests);
        if (type !== 0) {
            copyButton(f.pages[0]).onPress();
            assert.deepEqual(f.clipboard, [`https://discord.com/channels/@me/${channel}/${resultId}`]);
        } else {
            assert.deepEqual(f.pages, []);
        }
    }
});

test("in-flight or displayed results are revoked on account, place, message or module changes", async () => {
    for (const revoke of [
        f => f.switchAccount(otherAccount),
        f => { f.place.currentUserId = otherAccount; },
        f => { f.place.channelId = otherId; },
        f => { f.place.guildId = otherId; },
        f => { f.enable(false); f.enable(true); },
        f => f.unload(),
        (_f, context) => { context.message.author.id = otherId; }
    ]) {
        const f = fixture();
        const ctx = messageContext();
        let complete;
        f.handleRequest(() => new Promise(resolve => { complete = resolve; }));
        f.authorMenu.children[0].onPress(ctx);
        revoke(f, ctx);
        complete({ status: 200, ok: true, text() { assert.fail("Stale response was parsed"); } });
        await setImmediate();
        assert.deepEqual(f.pages, []);
        assert.deepEqual(f.clipboard, []);
        assert.deepEqual(f.toasts, []);
    }

    const f = fixture();
    f.authorMenu.children[0].onPress(messageContext());
    await setImmediate();
    f.place.channelId = otherId;
    copyButton(f.pages[0]).onPress();
    assert.equal(f.pages[0].revoked, true);
    assert.deepEqual(f.clipboard, []);
    f.unload();
    assert.deepEqual(f.messageActions, []);
    assert.deepEqual(f.channelActions, []);
});

test("the module requires foreground snapshots and revocable result pages", () => {
    for (const omit of ["currentPlace", "openRevocablePage", "copy"]) {
        const f = fixture(true, { omit });
        assert.equal(f.module, undefined);
        assert.deepEqual(f.messageActions, []);
        assert.deepEqual(f.channelActions, []);
    }
});

test("native JumpTo uses the scoped account and accepts an omitted guild field on a proven DM", async () => {
    const f = fixture(true, { scoped: true });
    delete f.place.guildId;
    f.handleRequest(async path => path === "/channels/" + channel
        ? success({ id: channel, type: 1 }) : success([one()]));
    assert.equal(f.channelMenu.visible(channelMenu), true);
    f.channelMenu.onPress(channelMenu);
    await setImmediate();
    assert.deepEqual(f.requests, [[account, "/channels/" + channel], [account, "/channels/" + channel + "/messages?limit=1"]]);
    assert.match(f.pages[0].sections[0].text, /\/channels\/@me\//u);
});

test("opens only the exact verified result on explicit action for a guild message or a proven DM", async t => {
    for (const direct of [false, true]) await t.test(direct ? "DM" : "auteur du serveur", async () => {
        const f = fixture(true, { scoped: true, close: true, canRead: path => path === messagePath });
        if (direct) {
            f.place.guildId = null;
            f.handleRequest(async path => {
                if (path === "/channels/" + channel) return success({ id: channel, type: 1 });
                return path === messagePath ? success(one()) : success([one()]);
            });
            f.channelMenu.onPress(channelMenu);
        } else {
            f.authorMenu.children[0].onPress(messageContext());
        }
        await setImmediate();
        const page = f.pages[0];
        const destination = `/channels/${direct ? "@me" : guild}/${channel}/${resultId}`;
        assert.deepEqual(f.opened, []);
        copyButton(page).onPress();
        assert.deepEqual(f.clipboard, ["https://discord.com" + destination]);
        assert.deepEqual(f.opened, []);
        assert.ok(f.requests.every(args => args[1] !== messagePath));
        openButton(page).onPress();
        openButton(page).onPress();
        assert.deepEqual(f.opened, []);
        await setImmediate();
        assert.deepEqual(f.requests.filter(args => args[1] === messagePath), [[account, messagePath]]);
        assert.deepEqual(f.opened, ["discord://-" + destination]);
        assert.equal(page.revoked, true);
    });
});

test("preserves copy without opening when a verified native read or page action is unavailable", async () => {
    for (const capabilities of [
        { scoped: false, close: true },
        { scoped: true, close: false },
        { scoped: true, close: true, omit: "openUrl" },
        { scoped: true, close: true, canRead: () => false }
    ]) {
        const f = fixture(true, capabilities);
        f.authorMenu.children[0].onPress(messageContext());
        await setImmediate();
        assert.equal(openButton(f.pages[0]), undefined);
        copyButton(f.pages[0]).onPress();
        assert.deepEqual(f.clipboard, [`https://discord.com/channels/${guild}/${channel}/${resultId}`]);
        assert.deepEqual(f.opened, []);
        assert.equal(f.requests.length, 1);
    }
});

test("rechecks the exact result author, identity, and visibility before opening", async () => {
    for (const response of [
        success(one({ id: otherId })),
        success(one({ channel_id: otherId })),
        success(one({ guild_id: otherId })),
        success(one({ author: { id: otherId } })),
        success(one({ flags: 1 << 6 })),
        success(one({ deleted_at: "2026-12-16T12:00:00Z" })),
        { ok: false, status: 404, text() { assert.fail("Do not read a missing message"); } }
    ]) {
        const f = fixture(true, { scoped: true, close: true });
        f.handleRequest(async path => path === messagePath ? response : success({ messages: [[one()]] }));
        f.authorMenu.children[0].onPress(messageContext());
        await setImmediate();
        openButton(f.pages[0]).onPress();
        await setImmediate();
        assert.deepEqual(f.requests, [[account, search("asc")], [account, messagePath]]);
        assert.deepEqual(f.opened, []);
        assert.equal(f.pages[0].revoked, false);
        assert.equal(f.toasts.length, 1);
    }
});

test("discards a delayed exact result after dismissal, a scope change, or a replacement page", async t => {
    for (const [label, revoke] of [
        ["fermeture", f => f.pages[0].onClose()],
        ["compte", f => f.switchAccount(otherAccount)],
        ["salon", f => { f.place.channelId = otherId; }],
        ["serveur", f => { f.place.guildId = otherId; }],
        ["module", f => { f.enable(false); }],
        ["nouvelle fiche", f => f.authorMenu.children[1].onPress(messageContext())]
    ]) await t.test(label, async () => {
        const f = fixture(true, { scoped: true, close: true });
        let complete;
        f.handleRequest(path => path === messagePath
            ? new Promise(resolve => { complete = resolve; })
            : Promise.resolve(success({ messages: [[one()]] })));
        f.authorMenu.children[0].onPress(messageContext());
        await setImmediate();
        const oldAction = openButton(f.pages[0]);
        oldAction.onPress();
        revoke(f);
        complete(success(one()));
        await setImmediate();
        oldAction.onPress();
        assert.deepEqual(f.requests.filter(args => args[1] === messagePath), [[account, messagePath]]);
        assert.deepEqual(f.opened, []);
        assert.deepEqual(f.toasts, []);
    });
});
