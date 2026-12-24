/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerMentionAvatars } from "../mention-avatars.mts";

const actor = "10000000000000001", guild = "10000000000000002", channel = "10000000000000003";
const message = "10000000000000004", other = "10000000000000005", role = "10000000000000006";
const person = "10000000000000007", hash = "a".repeat(32);
const member = { id: person, avatar: hash, username: "test_user", global_name: "Alice" };
const team = { id: role, name: "Équipe", icon: "b".repeat(32) };
const literal = "<@" + person + ">", roleToken = "<@&" + role + ">";
const pad = id => id.padStart(20, "0");

// build_message_context in the desktop runtime omits guildId at the top level.
function context(content = literal, overrides = {}) {
    return {
        currentUserId: actor, channelId: channel, messageId: message,
        message: { id: message, guild_id: guild, channel_id: channel, type: 0, content,
            mentions: [member], mention_roles: [role], ...overrides }
    };
}

function fixture(t, { enabled = true, showAtSymbol, without, hold } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "guilds"]) db.exec("CREATE TABLE " + table + "(k TEXT PRIMARY KEY, v BLOB)");
    const put = (table, key, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key,
        Buffer.from(JSON.stringify(value)));
    const writeGuild = fields => put("guilds", pad(guild), { properties: { id: guild }, roles: [team], ...fields });
    const setOwner = id => put("meta", "me", { id });
    setOwner(actor);
    put("channels", pad(guild) + ":" + pad(channel), { id: channel, guild_id: guild, type: 0 });
    writeGuild();
    const place = { currentUserId: actor, channelId: channel, guildId: guild };
    const state = { account: actor, removed: false };
    const events = {}, pages = [], reads = [], notices = [];
    let schema, menu, switchAccount, unload;
    const host = {
        settings: { define(spec) {
            schema = spec;
            for (const [key, value] of Object.entries(spec)) state[key] = value.default;
            return state;
        } },
        discord: { foregroundUser: () => state.account },
        stores: { async sql(query, ...args) {
            reads.push(args);
            const bindings = Object.fromEntries(args.map((value, i) => ["?" + (i + 1), value]));
            const rows = db.prepare(query).all(bindings);
            await hold?.();
            return rows;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(spec) { menu = spec; return () => { state.removed = true; }; },
            supportsPageImages: true,
            supportsRevocablePageOnClose: true,
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { this.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            toast(text) { notices.push(text); }
        },
        gateway: { messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        on(name, fn) { events[name] = fn; },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    if (without) delete host.ui[without];
    const module = registerMentionAvatars(host, { enabled, showAtSymbol });
    return {
        module, state, place, reads, pages, menu, events, notices, writeGuild, setOwner,
        show(ctx = context()) { menu.visible(ctx); menu.onPress(ctx); },
        disable() { state.mentionAvatarsEnabled = false; schema.mentionAvatarsEnabled.onChange(); },
        switchTo(id) { place.currentUserId = state.account = id; switchAccount(id); },
        unload() { unload(); }
    };
}

test("gallery matches literal users and roles in order and resolves only requested icons after the click", async t => {
    const f = fixture(t);
    const ctx = context("Privé " + roleToken + " <@!" + person + "> " + literal);
    assert.equal(f.menu.visible(ctx), true);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.pages, []);
    f.menu.onPress(ctx);
    await setImmediate();
    assert.deepEqual(f.reads, [[actor, pad(guild) + ":" + pad(channel), channel, guild, JSON.stringify([role])]]);
    const { sections } = f.pages[0];
    assert.deepEqual(sections.map(item => item.title), ["Rôle · @Équipe", "@Alice"]);
    assert.deepEqual(sections.map(item => item.url), [
        "https://cdn.discordapp.com/role-icons/" + role + "/" + team.icon + ".webp?size=128",
        "https://cdn.discordapp.com/avatars/" + person + "/" + hash + ".webp?size=128"
    ]);
    assert.doesNotMatch(JSON.stringify(f.pages), /Privé|1000000000000000[1-4]/);
});

test("guild mentions prefer the member avatar and nickname only in their original server", t => {
    const f = fixture(t);
    const profile = { guild_id: guild, user: { id: person }, nick: "Alicia", avatar: "a_" + hash };
    const show = (fields, guild_id = guild) => {
        f.show(context(literal, { guild_id, mentions: [{ ...member, member: { ...profile, ...fields } }] }));
        return f.pages.at(-1).sections[0];
    };
    assert.equal(show({}).title, "@Alicia");
    assert.equal(show({}).url, `https://cdn.discordapp.com/guilds/${guild}/users/${person}/avatars/a_${hash}.webp?size=128`);
    for (const fields of [{ guild_id: other }, { user: { id: other } }, { avatar: hash + "/" }, { avatar: null }]) {
        assert.equal(show(fields).url, `https://cdn.discordapp.com/avatars/${person}/${hash}.webp?size=128`);
        assert.equal(show(fields).title, "@Alice");
    }
    f.place.guildId = null;
    assert.equal(show({ guild_id: undefined }, null).title, "@Alice");
});

test("code, spoiler, link and escaped references stay hidden while other mentions still work", t => {
    const f = fixture(t);
    f.show(context(`||${roleToken}|| \`${roleToken}\` \\${roleToken} https://example.test/${roleToken} ${literal}`));
    assert.deepEqual(f.pages[0].sections.map(item => item.title), ["@Alice"]);
    assert.deepEqual(f.reads, []);
});

test("personal mentions in DMs use verified default avatars and the classic @ preference", t => {
    const f = fixture(t, { showAtSymbol: false });
    f.place.guildId = null;
    f.show(context(literal + " <@" + other + "> " + roleToken, {
        guild_id: undefined, mentions: [
            { ...member, avatar: null, discriminator: "0" },
            { id: other, username: "Bob", avatar: null, discriminator: "1234" }
        ]
    }));
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.pages[0].sections.map(item => item.title), ["Alice", "Bob"]);
    assert.deepEqual(f.pages[0].sections.map(item => item.url), [
        "https://cdn.discordapp.com/embed/avatars/" + (BigInt(person) >> 22n) % 6n + ".png",
        "https://cdn.discordapp.com/embed/avatars/4.png"
    ]);
});

test("unsupported hosts and mismatched, hidden, spoofed or unconfirmed mentions fail closed", t => {
    for (const without of ["addMessageAction", "openRevocablePage", "supportsPageImages", "supportsRevocablePageOnClose", "currentPlace"])
        assert.equal(fixture(t, { without }).module, undefined);
    assert.equal(fixture(t, { enabled: false }).menu.visible(context()), false);
    const f = fixture(t);
    for (const content of ["", "||" + literal + "||", "`" + literal + "`", "\\" + literal, "<@" + other + ">", "x".repeat(4001)])
        assert.equal(f.menu.visible(context(content)), false);
    for (const overrides of [
        { deleted: true }, { hidden: true }, { flags: 64 }, { flags: 1 << 14 }, { flags: "0" }, { flags: -1 },
        { guild_id: other }, { channel_id: other }, { mentions: [] }, { mentions: [member, member] },
        { mentions: [{ ...member, avatar: "https://evil.test/image" }] }, { mentions: [{ ...member, avatar: hash + "\n" }] }
    ]) assert.equal(f.menu.visible(context(literal, overrides)), false);
    f.menu.visible(context());
    f.menu.onPress(context(literal, { mentions: [{ ...member, avatar: "f".repeat(32) }] }));
    f.state.account = other;
    f.show();
    assert.deepEqual(f.pages, []);
});

test("cache isolation, malformed hashes and duplicate or foreign role data prevent role images", async t => {
    const f = fixture(t);
    for (const fields of [
        { id: other }, { properties: { id: other } }, { unavailable: true }, { roles: [team, team] },
        { roles: [{ ...team, icon: "bad" }] }, { roles: [{ ...team, id: other }] }
    ]) {
        f.writeGuild(fields);
        f.show(context(roleToken));
        await setImmediate();
    }
    f.writeGuild();
    f.setOwner(other);
    f.show(context(roleToken));
    await setImmediate();
    assert.equal(f.notices.length, 7);
    assert.deepEqual(f.pages, []);
});

test("edits, deletions, account switches, disable and unload revoke open and pending galleries", async t => {
    for (const change of [
        f => f.events.update({ id: message, channel_id: channel }),
        f => f.events.delete({ id: message, channel_id: channel }),
        f => f.events.bulk({ ids: [message], channel_id: channel }),
        f => f.disable(), f => { f.switchTo(other); f.switchTo(actor); }, f => f.unload()
    ]) {
        const f = fixture(t);
        f.show();
        change(f);
        assert.equal(f.pages[0].closed, true);
        let release;
        const pending = fixture(t, { hold: () => new Promise(resolve => { release = resolve; }) });
        pending.show(context(roleToken));
        change(pending);
        release();
        await setImmediate();
        assert.deepEqual(pending.pages, []);
    }
});
