/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerBetterInvites } from "../better-invites.mts";

const userId = "123456789012345678";
const otherUser = "223456789012345678";
const channelId = "323456789012345678";
const guildId = "423456789012345678";
const messageId = "523456789012345678";
const inviteGuildId = "623456789012345678";
const code = "AcB123";
const url = `https://discord.gg/${code}`;

const success = body => ({ ok: true, status: 200, text: () => JSON.stringify(body) });

function invite(options) {
    return {
        type: 0, code, guild: { id: inviteGuildId, name: "Sciences", description: "Le serveur de la communauté" },
        channel: { id: channelId, name: "accueil" },
        inviter: { id: otherUser, global_name: "Alice", username: "alice" },
        approximate_member_count: 230, approximate_presence_count: 42, expires_at: "2027-01-03T02:05:23+02:00",
        ...options
    };
}

function fixture({ enabled = true, supported = true } = {}) {
    const calls = { pages: [], toasts: [], requests: [], choices: [] };
    const listeners = new Map();
    const gateway = {
        messageUpdate: Symbol("update"), messageDelete: Symbol("delete"), messageDeleteBulk: Symbol("bulk")
    };
    let activeUser = userId;
    let activeChannel = channelId;
    let schema, action, accountSwitch, unload;
    let fetchInvite = () => Promise.resolve(success(invite()));
    let pickInvite = () => Promise.resolve(0);
    const settings = {};
    const host = {
        settings: { define(spec) {
            schema = spec;
            settings.betterInvitesEnabled = spec.betterInvitesEnabled.default;
            return settings;
        } },
        gateway,
        on(event, handler) { listeners.set(event, handler); },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; },
        discord: { async getForForeground(actor, path) { assert.equal(actor, activeUser); calls.requests.push(path); return fetchInvite(); } },
        ui: {
            supportsRevocablePageOnClose: supported,
            currentPlace: () => ({ currentUserId: activeUser, channelId: activeChannel, guildId }),
            addMessageAction(menu) { action = menu; return () => { action = undefined; }; },
            choose(options) { calls.choices.push(options); return pickInvite(); },
            openRevocablePage(spec) {
                const panel = { spec, revoked: false, revoke() { this.revoked = true; spec.onClose(); } };
                calls.pages.push(panel);
                return panel;
            },
            toast(message) { calls.toasts.push(message); }
        }
    };
    const plugin = registerBetterInvites(host, { enabled });
    return {
        plugin, calls,
        get action() { return action; },
        get page() { return calls.pages.at(-1); },
        setEnabled(value) { settings.betterInvitesEnabled = value; schema.betterInvitesEnabled.onChange(); },
        emit(event, payload) { listeners.get(gateway[event])(payload); },
        accountSwitch(id) { accountSwitch(id); },
        account(id) { activeUser = id; },
        channel(id) { activeChannel = id; },
        fetchInvite(get) { fetchInvite = get; },
        pickInvite(pick) { pickInvite = pick; },
        unload() { unload(); }
    };
}

function context(content = url, updates, overrides) {
    return {
        messageId, channelId, currentUserId: userId,
        message: { id: messageId, channel_id: channelId, guild_id: guildId, type: 0, flags: 0, content, ...updates },
        ...overrides
    };
}

test("the native menu reads official invite metadata only after an enabled action is pressed", async () => {
    const f = fixture({ enabled: false });
    assert.equal(f.action.visible(context()), false);
    assert.equal(f.plugin.enabledSetting, "betterInvitesEnabled");
    f.setEnabled(true);
    assert.equal(f.action.visible(context(`Invitation : <${url}>`)), true);
    assert.equal(f.calls.requests.length, 0);
    f.action.onPress(context(`Invitation : <${url}>`));
    f.action.onPress(context(`Invitation : <${url}>`));
    await setImmediate();
    assert.deepEqual(f.calls.requests, [`/invites/${code}?with_counts=true`]);
    assert.deepEqual(f.page.spec.sections.map(({ title, text }) => [title, text]), [
        ["Serveur", "Sciences"],
        ["Description", "Le serveur de la communauté"],
        ["Salon", "accueil"],
        ["Invitation créée par", "Alice"],
        ["Expiration", "2027-01-03 à 00:05 UTC"],
        ["Membres (estimation)", "230 · 42 en ligne"]
    ]);
});

test("never resolves lookalike or nested URLs, hidden content, or a foreign selection", () => {
    const f = fixture();
    const bad = [
        "http://discord.gg/ABC", "https://discord.gg.evil.com/ABC", "https://discord.gg@evil.com/ABC",
        "https://discord.com.evil/invite/ABC", "https://discord.com/invite/ABC?event=2",
        "https://discord.gg/X%2fother", "https://discord.gg/XYZ/other", "https://dіscord.gg/123",
        `https://example.test/(${url})`, `[lien](${url})`, `||${url}||`, `\u0060${url}\u0060`,
        `\u202e${url}`, `${url}\u0000`, " ".repeat(4001) + url
    ];
    for (const text of bad) assert.equal(f.action.visible(context(text)), false, text.slice(0, 100));
    assert.equal(f.action.visible(context(url, { flags: 1 << 6 })), false);
    assert.equal(f.action.visible(context(url, { type: 1 })), false);
    assert.equal(f.action.visible(context(url, { channel_id: inviteGuildId })), false);
    assert.equal(f.action.visible(context(url, { guild_id: inviteGuildId })), false);
    assert.equal(f.action.visible(context(url, {}, { currentUserId: otherUser })), false);
    assert.equal(f.calls.requests.length, 0);
});

test("prompts before loading one deduplicated invite from a message with several links", async () => {
    const f = fixture();
    const second = "link-02";
    f.pickInvite(async () => 1);
    f.fetchInvite(async () => success(invite({ code: second, expires_at: null })));
    f.action.onPress(context(`${url} ${url} (https://discord.com/invite/${second})`));
    await setImmediate();
    assert.deepEqual(f.calls.choices[0].options, [`discord.gg/${code}`, `discord.gg/${second}`]);
    assert.deepEqual(f.calls.requests, [`/invites/${second}?with_counts=true`]);
    assert.ok(f.page.spec.sections.some(row => row.text === "Sans expiration"));
    f.page.spec.onClose();
    f.pickInvite(async () => -1);
    f.action.onPress(context(`${url} https://discord.gg/${second}`));
    await setImmediate();
    assert.equal(f.calls.requests.length, 1);
});

test("handles expired, rate-limited, malformed, mismatched and non-server invite replies", async () => {
    const f = fixture();
    const failures = [
        [{ ok: false, status: 404 }, /introuvable/],
        [{ ok: false, status: 429 }, /limite la consultation/],
        [{ ok: true, status: 200, text: () => "{" }, /Impossible/],
        [{ ok: true, status: 200, text: () => " ".repeat(65537) }, /n’est pas disponible/],
        [success(invite({ code: "mismatch" })), /n’est pas disponible/],
        [success(invite({ type: 1 })), /n’est pas disponible/],
        [success(invite({ guild: { id: inviteGuildId, name: "\u202eU" } })), /n’est pas disponible/]
    ];
    for (const [response, expected] of failures) {
        f.fetchInvite(async () => response);
        f.action.onPress(context());
        await setImmediate();
        assert.match(f.calls.toasts.at(-1), expected);
    }
    assert.equal(f.calls.pages.length, 0);
    assert.equal(f.calls.requests.length, failures.length);
});

test("drops in-flight previews on source edits, server navigation and foreground changes", async () => {
    const f = fixture();
    let release;
    f.fetchInvite(() => new Promise(resolve => { release = () => resolve(success(invite())); }));
    f.action.onPress(context());
    f.emit("messageUpdate", { id: messageId, channel_id: channelId });
    release();
    await setImmediate();
    f.action.onPress(context());
    f.channel(inviteGuildId);
    release();
    await setImmediate();
    f.channel(channelId);
    f.action.onPress(context());
    f.accountSwitch(otherUser);
    release();
    await setImmediate();
    assert.equal(f.calls.pages.length, 0);
    assert.equal(f.action.visible(context()), false);
    f.accountSwitch(userId);
    f.fetchInvite(async () => success(invite()));
    f.action.onPress(context());
    await setImmediate();
    assert.equal(f.calls.pages.length, 1);
});

test("account switches before the chooser resolves prevent any request", async () => {
    const f = fixture();
    let choose;
    f.pickInvite(() => new Promise(resolve => { choose = resolve; }));
    f.action.onPress(context(`${url} https://discord.gg/example`));
    f.account(otherUser);
    f.accountSwitch(otherUser);
    choose(0);
    await setImmediate();
    assert.equal(f.calls.requests.length, 0);
});

test("native dismissal, deletion, module switch and unload reset a scoped preview", async () => {
    const f = fixture();
    f.action.onPress(context());
    await setImmediate();
    f.emit("messageDeleteBulk", { ids: ["999456789012345678"], channel_id: channelId });
    assert.equal(f.page.revoked, false);
    f.emit("messageDeleteBulk", { ids: [messageId], channel_id: channelId });
    assert.equal(f.page.revoked, true);
    f.action.onPress(context());
    await setImmediate();
    f.page.spec.onClose();
    f.action.onPress(context());
    await setImmediate();
    f.setEnabled(false);
    assert.equal(f.page.revoked, true);
    assert.equal(f.action.visible(context()), false);
    f.unload();
    assert.equal(f.action, undefined);
    assert.equal(f.calls.pages.length, 3);
    assert.equal(fixture({ supported: false }).plugin, undefined);
});
