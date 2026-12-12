/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerWhoReacted } from "../who-reacted.mts";

const account = "123456789012345671";
const otherAccount = "123456789012345672";
const channel = "123456789012345673";
const otherChannel = "123456789012345674";
const guild = "123456789012345675";
const messageId = "123456789012345676";
const custom = "123456789012345677";
const reactor = "123456789012345678";
const otherReactor = "123456789012345679";
const hash = "a_0123456789abcdef0123456789abcdef";
const normal = { emoji: { id: null, name: "👍" }, count: 7, count_details: { normal: 7, burst: 0 } };
const burst = { emoji: { id: custom, name: "wave" }, count: 1, count_details: { normal: 0, burst: 1 } };
const place = { currentUserId: account, channelId: channel, guildId: guild };
const source = { id: messageId, channel_id: channel, guild_id: guild, type: 0, reactions: [normal, burst] };
const context = { ...place, messageId, message: source };

function fixture({ enabled = true, avatarClick = false, images = true, onClose = true, scopedRead = true } = {}) {
    let activePlace = place;
    let action, schema, onAccount, onUnload;
    const pages = [], reads = [], opened = [], notices = [];
    const listeners = new Map();
    const settings = {};
    const host = {
        platform: "windows",
        discord: scopedRead ? { reactingUsers(query) {
            const { promise, resolve, reject } = Promise.withResolvers();
            reads.push({ query, resolve, reject });
            return promise;
        } } : { get() { assert.fail("generic Discord get must never be used"); } },
        ui: {
            ...(images && { supportsPageImages: true }),
            ...(onClose && { supportsRevocablePageOnClose: true }),
            currentPlace: () => activePlace,
            addMessageAction(spec) {
                action = spec;
                return () => { action.removed = true; };
            },
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; } };
            },
            openUrl(url) { opened.push(url); },
            toast(value) { notices.push(value); }
        },
        settings: { define(spec) {
            schema = spec;
            for (const [key, value] of Object.entries(spec)) settings[key] = value.default;
            return settings;
        } },
        gateway: { messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        on(event, handler) { listeners.set(event, handler); },
        onAccountSwitch(fn) { onAccount = fn; },
        onUnload(fn) { onUnload = fn; }
    };
    const module = registerWhoReacted(host, { enabled, avatarClick });
    const last = () => pages.at(-1);
    return {
        module, action, pages, reads, opened, notices, last,
        click(label, page = last()) {
            const button = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, "Unknown button: " + label);
            button.onPress();
        },
        images(page = last()) { return page.sections.filter(section => section.type === "image"); },
        event(event, details) { listeners.get(event)(details); },
        move(next, notify = false) {
            activePlace = next;
            if (notify) onAccount(next.currentUserId);
        },
        enable(value) { settings.whoReactedEnabled = value; schema.whoReactedEnabled.onChange(); },
        unload: onUnload
    };
}

test("requires a scoped reader and native image/dismissal support, and makes no read when enumerating the menu", () => {
    for (const options of [{ images: false }, { onClose: false }, { scopedRead: false }]) {
        const f = fixture(options);
        assert.equal(f.module, undefined);
        assert.equal(f.action, undefined);
    }
    const f = fixture({ enabled: false });
    assert.equal(f.action.visible(context), false);
    f.enable(true);
    for (let i = 0; i < 10; i++) assert.equal(f.action.visible(context), true);
    assert.deepEqual(f.reads, []);
    f.action.onPress(context);
    assert.deepEqual(f.reads, []);
    assert.equal(f.last().title, "Qui a réagi ?");
    f.click("👍 · Réaction");
    f.click(":wave: · Super-réaction");
    assert.equal(f.reads.length, 1);
    assert.deepEqual(f.reads[0].query, { accountId: account, channelId: channel, messageId, emoji: normal.emoji, type: 0 });
});

test("shows real avatar URLs and separates normal and super reactions, with optional profile actions", async () => {
    const f = fixture({ avatarClick: true });
    f.action.onPress(context);
    const picker = f.last();
    f.click(":wave: · Super-réaction");
    assert.deepEqual(f.reads[0].query, { accountId: account, channelId: channel, messageId, emoji: burst.emoji, type: 1 });
    f.reads[0].resolve([
        { id: reactor, username: "demo", global_name: "Démo", avatar: hash, discriminator: "0", email: "private@example.invalid" },
        { id: otherReactor, username: "private@example.invalid", avatar: null, discriminator: "0001" },
        { id: reactor, username: "Duplicate", avatar: hash },
        { id: otherAccount, username: "Bad avatar", avatar: "https://example.invalid/favicon.png", discriminator: "0" }
    ]);
    await setImmediate();
    assert.ok(picker.revoked);
    assert.deepEqual(f.images(), [
        { type: "image", title: "Démo", url: `https://cdn.discordapp.com/avatars/${reactor}/${hash}.webp?size=128`, width: 64, height: 64 },
        { type: "image", title: "Compte Discord", url: "https://cdn.discordapp.com/embed/avatars/1.png", width: 64, height: 64 }
    ]);
    assert.doesNotMatch(JSON.stringify(f.last()), /private@example|example.invalid\/favicon|Duplicate/);
    f.click("Ouvrir le profil de Démo");
    assert.deepEqual(f.opened, [`https://discord.com/users/${reactor}`]);
    f.click("Retour aux réactions");
    assert.equal(f.reads.length, 1);
    f.click("👍 · Réaction");
    f.reads[1].resolve([]);
    await setImmediate();
    assert.equal(f.images().length, 0);
    assert.match(f.last().sections[0].text, /Aucun compte/);
});

test("only actions for the current visible source are available", () => {
    const f = fixture();
    for (const forbidden of [
        { ...context, currentUserId: otherAccount },
        { ...context, channelId: otherChannel },
        { ...context, messageId: otherReactor },
        { ...context, message: { ...source, channel_id: otherChannel } },
        { ...context, message: { ...source, guild_id: otherReactor } },
        { ...context, message: { ...source, type: 8 } },
        { ...context, message: { ...source, flags: 1 << 6 } },
        { ...context, message: { ...source, flags: 1 << 19 } },
        { ...context, message: { ...source, deleted_at: "2026-12-12" } },
        { ...context, message: { ...source, redacted: true } },
        { ...context, message: { ...source, reactions: [], referenced_message: source } },
        { ...context, message: { ...source, reactions: [{ ...normal, emoji: { id: null, name: "👍/../users" } }] } }
    ]) {
        assert.equal(f.action.visible(forbidden), false);
        f.action.onPress(forbidden);
    }
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.pages, []);
});

test("dismissal, matching source changes, channel changes and account ABA discard pending results", async () => {
    for (const scenario of ["dismiss", "edit", "delete", "bulk", "channel", "account", "disable", "unload"]) {
        const f = fixture();
        f.action.onPress(context);
        const selected = f.last();
        f.click("👍 · Réaction");
        f.event("update", { channel_id: otherChannel, id: messageId });
        f.event("update", { channel_id: channel, id: otherReactor });
        assert.equal(selected.revoked, false);
        if (scenario === "dismiss") selected.onClose();
        if (scenario === "edit" || scenario === "delete") f.event(scenario === "edit" ? "update" : "delete", { channel_id: channel, id: messageId });
        if (scenario === "bulk") f.event("bulk", { channel_id: channel, ids: [otherReactor, messageId] });
        if (scenario === "channel") f.move({ ...place, channelId: otherChannel });
        if (scenario === "account") {
            f.move({ ...place, currentUserId: otherAccount }, true);
            f.move(place, true);
        }
        if (scenario === "disable") f.enable(false);
        if (scenario === "unload") f.unload();
        f.reads[0].resolve([{ id: reactor, username: "demo", avatar: hash }]);
        await setImmediate();
        assert.equal(f.pages.length, 1, scenario);
        assert.equal(selected.revoked, true, scenario);
        f.click("👍 · Réaction", selected);
        assert.equal(f.reads.length, 1, scenario);
    }
});

test("returns only after selecting a reaction on any page and rejects an over-limit reply", async () => {
    const f = fixture();
    const extras = ["👍", "👏", "🔥", "🩷", "🎉", "👩🏿‍💻"].map(name => ({ count: 1, emoji: { id: null, name } }));
    f.action.onPress({ ...context, message: { ...source, reactions: extras } });
    f.click("Page suivante");
    assert.equal(f.reads.length, 0);
    f.click("👩🏿‍💻 · Réaction");
    assert.equal(f.reads.length, 1);
    f.reads[0].resolve(Array.from({ length: 6 }, () => ({ id: reactor, username: "demo", avatar: hash })));
    await setImmediate();
    assert.deepEqual(f.images(), []);
    assert.match(f.notices.at(-1), /Impossible/);
});
