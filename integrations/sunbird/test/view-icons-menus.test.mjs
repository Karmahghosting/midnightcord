/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerViewIconsMenus } from "../view-icons-menus.mts";

const cdn = "https://cdn.discordapp.com";
const account = "123456789012345679";
const user = "223456789012345679";
const guild = "323456789012345679";
const channel = "423456789012345679";
const other = "523456789012345679";
const avatar = "0".repeat(32);
const userBanner = "a_" + "1".repeat(32);
const memberAvatar = "b".repeat(32);
const guildIcon = "d".repeat(32);
const guildBanner = "a_" + "e".repeat(32);
const groupIcon = "c".repeat(32);

const pad = id => id.padStart(20, "0");

function fixture(t, { enable = true, canOpen = true, canCopy = true, failingMembers = false, missingStore = false } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const tables = ["meta", "users", "members", "guilds", "channels"];
    for (const table of tables) db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID");
    const prepare = Object.fromEntries(tables.map(table => [table, db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)")]));
    function put(table, key, value) { prepare[table].run(key, Buffer.from(JSON.stringify(value))); }
    const queries = [], toasts = [], sheets = [], choices = [], opened = [], copied = [], detached = [];
    const actions = new Map();
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    let iconOptions = enable ? { format: "png", imgSize: "512" } : undefined;
    let selectedImage = 0;
    let selectedAction = 0;
    let afterReview;
    let afterQuery;
    let accountSwitch, unload;
    const available = registerViewIconsMenus({
        ...(missingStore ? {} : { stores: { async sql(query, ...args) {
            assert.doesNotMatch(query, /recipients|content|email|token|phone/);
            const table = /FROM (users|members|guilds|channels) WHERE/.exec(query)?.[1];
            assert.ok(table);
            queries.push({ table, args });
            if (failingMembers && table === "members") throw new Error("Member data unavailable");
            await afterQuery?.();
            return db.prepare(query).all(Object.fromEntries(args.map((param, index) => ["?" + (index + 1), param])));
        } } }),
        ui: {
            currentPlace: () => ({ ...place }),
            addMenuAction(action) {
                actions.set(action.target, action);
                return () => { detached.push(action.target); };
            },
            async choose(prompt) { choices.push(prompt); return selectedImage; },
            async showSheet(sheet) { sheets.push(sheet); await afterReview?.(); return selectedAction; },
            ...(canOpen && { openUrl(url) { opened.push(url); } }),
            ...(canCopy && { copy(url) { copied.push(url); } }),
            toast(text) { toasts.push(text); }
        },
        onAccountSwitch(listener) { accountSwitch = listener; },
        onUnload(listener) { unload = listener; }
    }, () => iconOptions);

    put("meta", "me", { id: account, email: "private-fixture" });
    put("users", pad(user), { id: user, avatar, banner: userBanner, discriminator: "0", email: "private-fixture" });
    put("members", pad(guild) + ":" + pad(user), { user_id: user, nick: "private fixture", avatar: memberAvatar });
    put("guilds", pad(guild), { properties: { id: guild, icon: guildIcon, banner: guildBanner }, member_count: 21 });
    put("channels", pad("0") + ":" + pad(channel), { id: channel, type: 3, guild_id: null, icon: groupIcon, recipients: ["private-fixture"] });
    const selections = { user: { id: user, userId: user }, guild: { id: guild, guildId: guild }, channel: { id: channel, channelId: channel } };
    const context = (type, extra = {}) => ({ target: type, currentUserId: account, ...selections[type], ...extra });
    return {
        available, actions, place, context, queries, toasts, sheets, choices, opened, copied, put, detached, unload, accountSwitch,
        setImage(index) { selectedImage = index; },
        setAction(index) { selectedAction = index; },
        setPreferences(value) { iconOptions = value; },
        review(callback) { afterReview = callback; },
        onQuery(callback) { afterQuery = callback; },
        async run(type, options = {}) {
            actions.get(type).onPress(context(type, options));
            await setImmediate();
        }
    };
}

test("shares the live ViewIcons format and size for selected global, server-specific and animated profile assets", async t => {
    const f = fixture(t);
    assert.equal(f.available, true);
    assert.equal(f.actions.get("user").visible(f.context("user")), true);
    assert.deepEqual(f.queries, []);
    assert.deepEqual(f.opened, []);
    await f.run("user");
    assert.deepEqual(f.choices[0].options, ["Avatar global", "Bannière du profil", "Avatar dans ce serveur"]);
    assert.deepEqual(f.copied, [cdn + "/avatars/" + user + "/" + avatar + ".png?size=512"]);
    assert.doesNotMatch(JSON.stringify(f.sheets), /private-fixture|https:/u);

    f.setPreferences({ format: "jpg", imgSize: "256" });
    f.setImage(2);
    f.setAction(1);
    await f.run("user");
    assert.deepEqual(f.opened, [cdn + "/guilds/" + guild + "/users/" + user + "/avatars/" + memberAvatar + ".jpg?size=256"]);
    f.setImage(1);
    f.setAction(0);
    await f.run("user");
    assert.deepEqual(f.copied.slice(1), [cdn + "/banners/" + user + "/" + userBanner + ".webp?size=256&animated=true"]);
});

test("supports both default avatar calculations and still offers global assets if the optional member cache is unavailable", async t => {
    const f = fixture(t, { failingMembers: true });
    f.put("users", pad(user), { id: user, avatar: null, discriminator: "0" });
    await f.run("user");
    f.put("users", pad(user), { id: user, avatar: null, discriminator: "1234" });
    await f.run("user");
    assert.deepEqual(f.copied, [
        cdn + "/embed/avatars/" + String((BigInt(user) >> 22n) % 6n) + ".png",
        cdn + "/embed/avatars/4.png"
    ]);
    assert.deepEqual(f.choices, []);
});

test("uses the current guild and group DM only, with bounded hashes and approved URL formats", async t => {
    const f = fixture(t, { canOpen: false });
    f.setPreferences({ format: "webp?redirect=example.invalid", imgSize: "9999999" });
    f.setImage(1);
    await f.run("guild");
    assert.deepEqual(f.copied, [cdn + "/banners/" + guild + "/" + guildBanner + ".webp?size=1024&animated=true"]);
    f.setImage(0);
    await f.run("guild");
    assert.ok(f.copied[1].endsWith(guildIcon + ".webp?size=1024"));
    assert.deepEqual(f.sheets[0].options, ["Copier le lien", "Annuler"]);
    const queriesBefore = f.queries.length;
    await f.run("guild", { id: other, guildId: other });
    await f.run("channel");
    assert.equal(f.queries.length, queriesBefore);

    f.place.guildId = null;
    await f.run("channel");
    assert.equal(f.copied.at(-1), cdn + "/channel-icons/" + channel + "/" + groupIcon + ".webp?size=1024");
    const counts = { copied: f.copied.length, sheets: f.sheets.length };
    for (const document of [
        { id: channel, type: 1, icon: groupIcon },
        { id: channel, type: 3, flags: 1 << 17, icon: groupIcon },
        { id: channel, type: 3, guild_id: guild, icon: groupIcon },
        { id: channel, type: 3, icon: "https://example.invalid/path" },
        { id: other, type: 3, icon: groupIcon }
    ]) {
        f.put("channels", pad("0") + ":" + pad(channel), document);
        await f.run("channel");
    }
    assert.equal(f.copied.length, counts.copied);
    assert.equal(f.sheets.length, counts.sheets);
});

test("rejects stale paths when the selected asset, live settings, local owner, account or channel changes", async t => {
    for (const change of ["asset", "settings", "owner", "account", "channel", "cancel"]) {
        const f = fixture(t);
        f.setAction(change === "cancel" ? 2 : 1);
        f.review(() => {
            if (change === "asset") f.put("users", pad(user), { id: user, avatar: memberAvatar });
            if (change === "settings") f.setPreferences(undefined);
            if (change === "owner") f.put("meta", "me", { id: other });
            if (change === "account") { f.place.currentUserId = other; f.accountSwitch(other); }
            if (change === "channel") f.place.channelId = other;
        });
        await f.run("user");
        assert.deepEqual(f.opened, [], change);
        assert.deepEqual(f.copied, [], change);
        assert.equal(f.queries.filter(({ table }) => table === "users").length, change === "asset" || change === "owner" ? 2 : 1);
    }
});

test("requires native cache capability, stops the pending action on unload and does no background lookup", async t => {
    const absent = fixture(t, { missingStore: true });
    assert.equal(absent.available, undefined);
    assert.equal(absent.actions.size, 0);
    const disabled = fixture(t, { enable: false });
    assert.equal(disabled.actions.get("user").visible(disabled.context("user")), false);
    await disabled.run("user");
    assert.deepEqual(disabled.queries, []);

    const f = fixture(t);
    f.onQuery(() => { f.unload(); });
    await f.run("user");
    assert.deepEqual(f.detached, ["user", "guild", "channel"]);
    assert.equal(f.queries.length, 1);
    assert.equal(f.actions.get("user").visible(f.context("user")), false);
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.opened, []);
    assert.deepEqual(f.sheets, []);
});
