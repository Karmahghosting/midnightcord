/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerCustomUserColors } from "../custom-user-colors.mts";
import { logCacheKey } from "../message-log-cache-scope.mts";
import { createNativeMessageAccessoryCache, withNativeMessageAccessory } from "../native-message-accessory-cache.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const author = "323456789012345678";
const otherAuthor = "423456789012345678";
const channel = "523456789012345678";
const guild = "623456789012345678";
const otherChannel = "723456789012345678";
const messageId = "823456789012345678";
const storageKey = owner => "midnightcord.custom-user-colors.v1:" + owner;

function fixture(options = {}) {
    const place = { currentUserId: account, channelId: channel, guildId: options.guild ?? null };
    const storage = options.storage ?? new Map();
    const settings = {}, pages = [], notices = [], queries = [];
    const accountChanges = [], unloads = [];
    let schema, menu, accessory, redraws = 0;
    const host = {
        storage,
        settings: { define(spec) {
            schema = spec;
            for (const [key, field] of Object.entries(spec)) settings[key] = field.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMenuAction(spec) { menu = spec; return () => { menu = undefined; }; },
            addMessageAccessory(spec) {
                accessory = spec;
                return Object.assign(() => { accessory = undefined; }, { update() { redraws++; } });
            },
            supportsRevocablePageInput: true,
            ...(options.nativeClose === false ? {} : { supportsRevocablePageOnClose: true }),
            openRevocablePage(spec) {
                const page = { spec, revoked: false, revoke() { this.revoked = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            toast: value => notices.push(value)
        },
        ...(options.db && { stores: {
            async sql(query, ...values) {
                queries.push(values);
                const parameters = Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value]));
                return options.db.prepare(query).all(parameters);
            }
        } }),
        onAccountSwitch(change) { accountChanges.push(change); },
        onUnload(unload) { unloads.push(unload); }
    };
    const target = () => ({ ...place, target: "user", id: author });
    const direct = (fields = {}, context = {}) => ({
        ...place, messageId, message: { id: messageId, channel_id: place.channelId, type: 0, author: { id: author }, ...fields }, ...context
    });
    const wrapped = options.db
        ? withNativeMessageAccessory(host, createNativeMessageAccessoryCache(host), () => settings.customUserColorsEnabled, "header")
        : host;
    const descriptor = registerCustomUserColors(wrapped, options.defaults);
    descriptor?.refresh();
    return {
        settings, schema, descriptor, place, storage, pages, notices, target, direct, queries,
        get menu() { return menu; },
        get accessory() { return accessory; },
        get redraws() { return redraws; },
        open(context = target()) {
            assert.equal(menu.visible(context), true);
            menu.onPress(context);
            return pages.at(-1);
        },
        change(key, value) { settings[key] = value; schema[key].onChange(); },
        switchTo(owner) { place.currentUserId = owner; for (const change of accountChanges) change(owner); },
        unload() { for (const close of unloads) close(); }
    };
}

test("CustomUserColors registers an off-by-default native switch and verifies the target before opening the editor", () => {
    assert.equal(fixture({ nativeClose: false }).descriptor, undefined);
    const f = fixture();
    assert.equal(f.schema.customUserColorsEnabled.type, "switch");
    assert.equal(f.settings.customUserColorsEnabled, false);
    assert.equal(f.menu.visible(f.target()), false);
    assert.equal(f.accessory, undefined);
    f.change("customUserColorsEnabled", true);
    assert.equal(f.menu.visible({ ...f.target(), currentUserId: otherAccount }), false);
    assert.equal(f.menu.visible({ ...f.target(), userId: otherAuthor }), false);
    assert.equal(f.menu.visible({ ...f.target(), channelId: otherChannel }), false);
    assert.equal(f.menu.visible(f.target()), true);
    f.menu.onPress({ ...f.target(), id: otherAuthor });
    assert.equal(f.pages.length, 0);
    f.change("customUserColorsEnabled", false);
    assert.equal(f.accessory, undefined);
    f.unload();
    assert.equal(f.menu, undefined);
});

test("validates, saves, redraws and removes a six-digit color for exactly one author", () => {
    const f = fixture({ defaults: { enabled: true } });
    assert.equal(f.accessory.placement, "content");
    assert.equal(f.accessory.shouldHydrate(f.direct()), false);
    const page = f.open();
    const input = page.spec.sections.find(section => section.type === "input");
    input.onSubmit("#aabb");
    assert.equal(f.storage.size, 0);
    assert.match(f.notices.at(-1), /six chiffres/);
    input.onSubmit("#aabbcc");
    assert.equal(page.revoked, true);
    assert.deepEqual(f.storage.get(storageKey(account)), [[author, "AABBCC"]]);
    assert.equal(f.redraws, 1);
    assert.equal(f.accessory.shouldHydrate(f.direct()), true);
    assert.deepEqual(f.accessory.render(f.direct()), { tint: 0xffaabbcc });
    assert.equal(f.accessory.render(f.direct({ author: { id: otherAuthor } })), undefined);
    assert.equal(f.accessory.render(f.direct({ channel_id: otherChannel })), undefined);
    assert.equal(f.accessory.render(f.direct({ type: 19, flags: 64 })), undefined);
    assert.equal(f.accessory.render(f.direct({ ephemeral: true })), undefined);
    assert.equal(f.accessory.render(f.direct({ deleted: true })), undefined);
    assert.deepEqual(f.accessory.render(f.direct({ type: 19 })), { tint: 0xffaabbcc });

    const reopened = f.open();
    assert.equal(reopened.spec.sections.find(section => section.type === "input").initial, "#AABBCC");
    reopened.spec.sections.find(section => section.type === "buttons").buttons[0].onPress();
    assert.deepEqual(f.storage.get(storageKey(account)), []);
    assert.equal(f.accessory.render(f.direct()), undefined);
});

test("foreground and account changes revoke stale writes and keep local palettes isolated", () => {
    const storage = new Map([
        [storageKey(account), [[author, "FF4400"]]],
        [storageKey(otherAccount), [[author, "0066FF"]]]
    ]);
    const f = fixture({ storage, defaults: { enabled: true } });
    assert.deepEqual(f.accessory.render(f.direct()), { tint: 0xffff4400 });
    const first = f.open();
    const input = first.spec.sections.find(section => section.type === "input");
    f.switchTo(otherAccount);
    input.onSubmit("#040506");
    assert.equal(first.revoked, true);
    assert.deepEqual(storage.get(storageKey(account)), [[author, "FF4400"]]);
    assert.deepEqual(storage.get(storageKey(otherAccount)), [[author, "0066FF"]]);
    assert.equal(f.accessory.render(f.direct({}, { currentUserId: account })), undefined);
    assert.deepEqual(f.accessory.render(f.direct()), { tint: 0xff0066ff });
    const second = f.open();
    f.place.channelId = otherChannel;
    second.spec.sections.find(section => section.type === "input").onSubmit("#00FF00");
    assert.deepEqual(storage.get(storageKey(otherAccount)), [[author, "0066FF"]]);
});

test("applies the Classic server switch while preserving direct-message colors", () => {
    const storage = new Map([[storageKey(account), [[author, "000000"]]]]);
    const f = fixture({ storage, guild, defaults: { enabled: true, colorInServers: false } });
    assert.equal(f.settings.customUserColorsInServers, false);
    assert.equal(f.accessory.shouldHydrate(f.direct()), false);
    assert.equal(f.accessory.render(f.direct()), undefined);
    f.place.guildId = null;
    assert.deepEqual(f.accessory.render(f.direct()), { tint: 0xff000000 });
    f.place.guildId = guild;
    f.change("customUserColorsInServers", true);
    assert.deepEqual(f.accessory.render(f.direct({ guild_id: guild })), { tint: 0xff000000 });
    assert.equal(f.accessory.render(f.direct({ guild_id: otherChannel })), undefined);
});

test("refuses to overwrite a color changed while the editor was open", () => {
    const storage = new Map([[storageKey(account), [[author, "11CCEE"]]]]);
    const f = fixture({ storage, defaults: { enabled: true } });
    const page = f.open();
    storage.set(storageKey(account), [[author, "00AABB"]]);
    page.spec.sections.find(section => section.type === "input").onSubmit("#EEFFEE");
    assert.deepEqual(storage.get(storageKey(account)), [[author, "00AABB"]]);
    assert.equal(page.revoked, true);
    assert.match(f.notices.at(-1), /La couleur a changé/);
});

test("only tints a minimal desktop callback when shared cache hydration verifies the account's exact message", async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages"]) db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v TEXT)");
    function put(table, key, value) {
        db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, JSON.stringify(value));
    }
    put("meta", "me", { id: account });
    put("channels", logCacheKey(guild, channel), { id: channel, guild_id: guild, type: 0 });
    put("messages", logCacheKey(channel, messageId), { id: messageId, channel_id: channel, guild_id: guild, author: { id: author }, type: 0 });
    const storage = new Map([[storageKey(account), [[author, "3269AD"]]]]);
    const f = fixture({ db, storage, guild, defaults: { enabled: true } });
    assert.equal(await f.accessory.render({ messageId, currentUserId: otherAccount }), undefined);
    assert.deepEqual(f.queries, []);
    assert.deepEqual(await f.accessory.render({ messageId, currentUserId: null, channelId: null }), { tint: 0xff3269ad });
    f.switchTo(otherAccount);
    assert.equal(await f.accessory.render({ messageId, currentUserId: null, channelId: null }), undefined);
    assert.equal(f.queries.length, 1);
});
