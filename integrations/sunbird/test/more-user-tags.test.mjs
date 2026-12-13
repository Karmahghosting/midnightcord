/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerMoreUserTags } from "../more-user-tags.mts";

const messageId = "123456789012345678";
const webhookId = "234567890123456789";
const otherId = "345678901234567890";

function context(fields = {}) {
    return { messageId, message: { id: messageId, type: 0, author: { id: webhookId }, webhook_id: webhookId, ...fields } };
}

function fixture(preferences, nativeHeader, capabilities = {}) {
    let schema, accessory, unload, accountChanged;
    let removed = 0;
    let updated = 0;
    const settings = {};
    const module = registerMoreUserTags({
        stores: capabilities.stores,
        settings: {
            define(definitions) {
                schema = definitions;
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        },
        ui: {
            currentPlace: capabilities.currentPlace,
            ...(nativeHeader !== undefined && { isNativeDesktopMessageAccessory: true, supportsMessageAccessoryHeader: nativeHeader }),
            addMessageAccessory(options) {
                accessory = options;
                const remove = () => { removed++; };
                remove.update = () => { updated++; };
                return remove;
            }
        },
        onAccountSwitch(handler) { accountChanged = handler; },
        onUnload(handler) { unload = handler; }
    }, preferences);
    return {
        module, schema, accessory, unload, accountChanged, counts: () => ({ removed, updated }),
        set(key, value) { settings[key] = value; schema[key].onChange(); }
    };
}

test("adds only the public header accessory and is disabled by default", () => {
    assert.equal(registerMoreUserTags({ ui: {}, settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture();
    assert.equal(view.module.title, "Libellé Webhook");
    assert.equal(view.accessory.placement, "header");
    assert.equal(view.schema.moreUserTagsEnabled.default, false);
    assert.equal(view.accessory.render(context()), null);
    view.set("moreUserTagsEnabled", true);
    assert.deepEqual(view.accessory.render(context()), { text: "Webhook" });
    assert.deepEqual(view.counts(), { removed: 0, updated: 1 });
});

test("preserves the original chat visibility, custom label and followed-announcement options", () => {
    const view = fixture({ enabled: true, tagSettings: { WEBHOOK: { text: " Livraison ", showInChat: false } } });
    assert.equal(view.accessory.render(context()), null);
    view.set("moreUserTagsWebhookShowInChat", true);
    assert.deepEqual(view.accessory.render(context()), { text: "Livraison" });
    const followed = context({ message_reference: { channel_id: otherId } });
    const flagged = context({ flags: 2 });
    assert.equal(view.accessory.render(followed), null);
    assert.equal(view.accessory.render(flagged), null);
    view.set("moreUserTagsShowWebhookTagFully", true);
    assert.deepEqual(view.accessory.render(followed), { text: "Livraison" });
    assert.deepEqual(view.accessory.render(flagged), { text: "Livraison" });
    view.set("moreUserTagsWebhookText", "Publication");
    assert.deepEqual(view.accessory.render(context()), { text: "Publication" });
    view.set("moreUserTagsWebhookText", "invalid\nlabel");
    assert.deepEqual(view.accessory.render(context()), { text: "Webhook" });
});

test("labels only the matching documented webhook author and ignores other users and applications", () => {
    const view = fixture({ enabled: true });
    assert.deepEqual(view.accessory.render(context({ application_id: null, interaction_metadata: null })), { text: "Webhook" });
    for (const row of [
        context({ author: { id: otherId }, webhook_id: undefined }),
        context({ author: { id: otherId } }),
        context({ author: { id: webhookId, bot: true, discriminator: "0000" }, webhook_id: undefined }),
        context({ author: { id: webhookId, username: "Webhook" }, webhook_id: "bad" }),
        context({ application_id: otherId }),
        context({ interaction_metadata: { id: otherId } }),
        { messageId },
        { ...context(), messageId: otherId }
    ]) assert.equal(view.accessory.render(row), null);
});

test("respects the native header capability while retaining the rich accessory path", () => {
    const unavailable = fixture({ enabled: true }, false);
    assert.equal(unavailable.module, undefined);
    assert.equal(unavailable.accessory, undefined);
    const native = fixture({ enabled: true }, true);
    assert.equal(native.accessory.placement, "header");
    assert.deepEqual(native.accessory.render(context()), { text: "Webhook" });
});

test("removes its own accessory exactly once and ignores stale rendering or updates", () => {
    const view = fixture({ enabled: true });
    assert.ok(view.accessory.render(context()));
    view.unload();
    view.unload();
    view.set("moreUserTagsWebhookText", "Livraison");
    assert.equal(view.accessory.render(context()), null);
    assert.deepEqual(view.counts(), { removed: 1, updated: 0 });
});

const accountId = "456789012345678901";
const channelId = "567890123456789012";
const guildId = "678901234567890123";
const roleId = "789012345678901234";
const ownerId = "890123456789012345";
const pad = id => id.padStart(20, "0");
const key = (left, right) => pad(left) + ":" + pad(right);
const viewChannel = 1n << 10n;

function rolesFixture(t, preferences = {}, gate) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const put = {};
    for (const table of ["meta", "channels", "guilds", "members", "messages"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB)");
        const insert = db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)");
        put[table] = (id, fields) => insert.run(id, Buffer.from(JSON.stringify(fields)));
    }

    put.meta("me", { id: accountId });
    const setChannel = (fields = {}) => put.channels(key(guildId, channelId),
        { id: channelId, guild_id: guildId, type: 0, permission_overwrites: [], ...fields });
    const setGuild = (fields = {}, permissions = "8192") => put.guilds(pad(guildId), {
        properties: { id: guildId, owner_id: ownerId },
        roles: [{ id: guildId, permissions: String(viewChannel) }, { id: roleId, permissions }], ...fields
    });
    const setMember = (fields = {}) => put.members(key(guildId, otherId), { user_id: otherId, roles: [roleId], ...fields });
    const setMessage = (fields = {}) => put.messages(key(channelId, messageId), {
        id: messageId, channel_id: channelId, guild_id: guildId, type: 0, author: { id: otherId }, ...fields
    });
    setChannel();
    setGuild();
    setMember();
    setMessage();
    let place = { currentUserId: accountId, channelId, guildId };
    const reads = [];
    const f = fixture({ enabled: true, ...preferences }, true, {
        currentPlace: () => place,
        stores: { async sql(query, ...args) {
            reads.push(args);
            const bindings = Object.fromEntries(args.map((value, index) => ["?" + (index + 1), value]));
            const rows = db.prepare(query).all(bindings);
            await gate?.();
            return rows;
        } }
    });
    return { ...f, reads, setChannel, setGuild, setMember, setMessage,
        setPlace(fields) { place = { ...place, ...fields }; },
        render(fields = {}, context = {}) {
            return f.accessory.render({ ...place, ...context, messageId,
                message: { id: messageId, channel_id: channelId, guild_id: guildId, type: 0, author: { id: otherId }, ...fields } });
        }
    };
}

test("labels a verified message with the highest enabled moderation tag after channel overwrites", async t => {
    const f = rolesFixture(t);
    assert.equal(f.module.title, "MoreUserTags");
    assert.deepEqual(await f.render(), { text: "Modo" });
    f.setGuild({ }, String((1n << 28n) | (1n << 13n)));
    assert.deepEqual(await f.render(), { text: "Staff" });
    f.set("moreUserTagsTextModerator", "Modération");
    f.setChannel({ permission_overwrites: [{ id: roleId, type: 0, allow: "0", deny: String(1n << 28n) }] });
    assert.deepEqual(await f.render(), { text: "Modération" });
    f.setChannel({ permission_overwrites: [{ id: otherId, type: 1, allow: String(1n << 40n), deny: String((1n << 28n) | (1n << 13n)) }] });
    assert.deepEqual(await f.render(), { text: "Modo chat" });
    f.setGuild({}, String(1n << 3n));
    assert.deepEqual(await f.render(), { text: "Admin" });
    f.setGuild({ properties: { id: guildId, owner_id: otherId } });
    assert.deepEqual(await f.render(), { text: "Propriétaire" });
    f.set("moreUserTagsShowOwner", false);
    assert.equal(await f.render(), null);
    assert.equal(f.reads.every(args => args[0] === accountId && args[6] === otherId && args[8] === messageId), true);
});

test("ignores deleted, hidden, mismatched and unavailable sources and timed-out moderators", async t => {
    const f = rolesFixture(t, { dontShowForBots: true });
    assert.equal(await f.render({ author: { id: otherId, bot: true } }), null);
    assert.equal(await f.render({}, { currentUserId: ownerId }), null);
    assert.equal(await f.render({ guild_id: roleId }), null);
    assert.equal(f.reads.length, 0);
    for (const flag of [{ deleted: true }, { flags: 64 }, { webhook_id: webhookId }, { author: { id: ownerId } }]) {
        f.setMessage(flag);
        assert.equal(await f.render(), null);
    }
    f.setMessage();
    f.setMember({ communication_disabled_until: "2099-01-01T00:00:00Z" });
    assert.equal(await f.render(), null);
    f.setMember({ roles: [ownerId] });
    assert.equal(await f.render(), null);
    f.setMember();
    f.setChannel({ permission_overwrites: [{ id: guildId, type: 0, allow: "0", deny: String(viewChannel) }] });
    assert.equal(await f.render(), null);
    f.setChannel({ hidden: true });
    assert.equal(await f.render(), null);
    f.setChannel();
    assert.deepEqual(await f.render(), { text: "Modo" });
});

test("coalesces repeated renders and discards role labels on account switch or leaving the channel", async t => {
    const gate = Promise.withResolvers();
    const f = rolesFixture(t, {}, () => gate.promise);
    const first = f.render();
    assert.equal(f.render(), first);
    assert.equal(f.reads.length, 1);
    f.setPlace({ channelId: webhookId });
    gate.resolve();
    assert.equal(await first, null);

    f.setPlace({ channelId });
    const second = f.render();
    f.accountChanged(ownerId);
    assert.equal(await second, null);
    assert.equal(await f.render(), null);
});
