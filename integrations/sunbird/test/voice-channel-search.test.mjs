/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerVoiceChannelSearch } from "../voice-channel-search.mts";
import { cleanChannelName, registerCleanChannelName } from "../clean-channel-name.mts";

const account = "123456789012345679";
const foreignAccount = "223456789012345679";
const guildId = "323456789012345679";
const foreignGuild = "423456789012345679";
const current = "523456789012345679";
const voice = "623456789012345679";
const stage = "723456789012345679";
const hidden = "823456789012345679";
const unobserved = "923456789012345679";
const synthetic = "1234567890123456789";
const mislabeled = "2234567890123456789";
const freshKey = (guild, id) => guild.padStart(20, "0") + ":" + id.padStart(20, "0");

test("formats decorated names on demand and keeps a name composed only of emoji", () => {
    const settings = { cleanChannelNameEnabled: false };
    const module = registerCleanChannelName({ settings: { define: () => settings } });
    assert.equal(module.format("💬│ʟᴀʙᴏ", 0), "💬│ʟᴀʙᴏ");
    settings.cleanChannelNameEnabled = true;
    assert.equal(module.format("💬│ʟᴀʙᴏ", 0), "labo");
    assert.equal(module.format("Équipe👩🏿‍💻│études", 2), "Équipe études");
    assert.equal(module.format("会議│資料", 0), "会議-資料");
    assert.equal(module.format("🇫🇷", 0), "🇫🇷");
});

test("voice search accepts both forms of the name and disambiguates simplified labels", async t => {
    const f = fixture(t, { formatName: cleanChannelName });
    f.put(voice, "💬│ʟᴀʙᴏ");
    f.put(unobserved, "🎨│ʟᴀʙᴏ");
    f.header.onPress();
    f.draw(voice);
    f.draw(unobserved);
    await f.wake();
    f.input().onSubmit("labo");
    assert.deepEqual(f.labels().sort(), [voice, unobserved].map(id => "labo · Vocal · " + id).sort());
    f.input().onSubmit("🎨");
    assert.deepEqual(f.labels(), ["labo · Vocal"]);
});

function fixture(t, { enabled = true, nativeProof = true, hasHeader = true, formatName, withRoster = false } = {}) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB);"
        + "CREATE TABLE guilds(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE members(k TEXT PRIMARY KEY, v BLOB)");
    function add(table, key, value) {
        database.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, Buffer.from(JSON.stringify(value)));
    }
    const owner = id => add("meta", "me", { id });
    const put = (id, name, extra = {}, guild = guildId) => add("channels", freshKey(guild, id), { name, id, type: 2, ...extra });
    owner(account);
    put(current, "Texte", { type: 0 });
    put(voice, "Café du labo");
    put(stage, "Conférence", { type: 13, guild_id: guildId });
    put(hidden, "Masqué", { flags: 1 << 17 });
    put(unobserved, "Autre vocal");
    put(synthetic, "Rafraîchi sans avoir été rendu");
    put(mislabeled, "Mauvais serveur déclaré", { guild_id: foreignGuild });

    const reads = [];
    const opened = [];
    const notices = [];
    const pages = [];
    const observations = [];
    const timers = [];
    const on = new Map();
    const settings = {};
    let place = { currentUserId: account, channelId: current, guildId };
    const hooks = new Map(), unloads = [], switches = [];
    let time = 0;
    let schema, header, headerRemovals = 0;
    const plugin = registerVoiceChannelSearch({
        platform: "windows",
        settings: { define(spec) {
            schema = spec;
            for (const [key, entry] of Object.entries(spec)) settings[key] = entry.default;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            const bindings = Object.fromEntries(args.map((value, i) => [`?${i + 1}`, value]));
            const candidates = JSON.parse(args[1]).map(([id]) => id);
            reads.push({ candidates, plan: database.prepare("EXPLAIN QUERY PLAN " + query).all(bindings).map(row => row.detail) });
            return database.prepare(query).all(bindings);
        } },
        ui: {
            supportsVisibleChannelDecorationContext: nativeProof,
            supportsRevocablePageInput: true,
            supportsRevocablePageOnClose: true,
            currentPlace: () => ({ ...place }),
            addHeaderButton: hasHeader ? entry => { header = entry; return () => { headerRemovals++; }; } : undefined,
            addChannelDecoration(options) {
                const subscription = { ...options, removed: false };
                observations.push(subscription);
                return Object.assign(() => { subscription.removed = true; }, { update() {} });
            },
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { page.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            openUrl(url) { opened.push(url); },
            toast(value) { notices.push(value); }
        },
        gateway: { channelDelete: "channel-delete", guildRoleUpdate: "role-update", guildCreate: "guild", voiceStateUpdate: "voice" },
        hook: withRoster ? (name, handler) => hooks.set(name, handler.after) : undefined,
        on(name, callback) { on.set(name, callback); },
        sleep(ms) { return new Promise(resolve => timers.push({ ms, resolve })); },
        onUnload(fn) { unloads.push(fn); },
        onAccountSwitch(fn) { switches.push(fn); }
    }, { enabled }, formatName, () => time);
    plugin?.refresh();

    function draw(id, actor = account) {
        return observations.at(-1)?.render({ channelId: id, currentUserId: actor, visible: true });
    }
    async function wake(delay = 250) {
        const index = timers.findIndex(timer => timer.ms === delay);
        assert.ok(index >= 0, "native delay requested");
        timers.splice(index, 1)[0].resolve();
        await setImmediate();
    }
    function buttons() { return pages.at(-1)?.sections.flatMap(section => section.buttons ?? []) ?? []; }
    function button(pattern) {
        const found = buttons().find(({ label }) => pattern.test(label));
        assert.ok(found, String(pattern));
        return found;
    }
    return {
        plugin, schema, header, opened, pages, reads, notices, observations, draw, wake, button, put, owner,
        add,
        advance(ms) { time += ms; },
        recent(value) { settings.voiceChannelSearchRecent = value; schema.voiceChannelSearchRecent.onChange(); },
        labels: () => buttons().map(entry => entry.label),
        removeChannel(id) { database.prepare("DELETE FROM channels WHERE k = ?").run(freshKey(guildId, id)); },
        headerRemovals: () => headerRemovals,
        input() { return pages.at(-1).sections.find(section => section.type === "input"); },
        setPlace(next) { place = next; },
        disable() { settings.voiceChannelSearchEnabled = false; schema.voiceChannelSearchEnabled.onChange(); },
        emit(name, event) { on.get(name)?.(event); },
        activity(enabled) { settings.voiceChannelSearchActivity = enabled; schema.voiceChannelSearchActivity.onChange(); },
        observe(name, payload) { hooks.get(name)?.(payload, true); },
        unload() { for (const fn of unloads) fn(); },
        switchAccount(id) { for (const fn of switches) fn(id); }
    };
}

test("activity ranks the visible rooms by verified counts, with live updates when filtering", async t => {
    const f = fixture(t, { withRoster: true });
    f.draw(voice);
    f.draw(stage);
    await setImmediate();
    const state = (user_id, channel_id) => ({ guild_id: guildId, user_id, channel_id });
    f.observe("guild", { id: guildId, voice_states: [state(account, stage), state(foreignAccount, stage)] });
    f.header.onPress();
    f.draw(voice);
    f.draw(stage);
    f.draw(unobserved);
    await f.wake();
    assert.deepEqual(f.labels(), ["Conférence · Conférence · 2 participants · En cours", "Autre vocal · Vocal", "Café du labo · Vocal · 0 participant"]);
    f.observe("voice", state(foreignAccount, voice));
    f.input().onSubmit("cafe");
    assert.deepEqual(f.labels(), ["Café du labo · Vocal · 1 participant"]);
    f.observe("guild", { id: guildId, voice_states: [state(account, voice), state(account, stage)] });
    f.input().onSubmit("cafe");
    assert.deepEqual(f.labels(), ["Café du labo · Vocal"]);
    f.activity(false);
    assert.equal(f.observations[0].removed, true);
    assert.equal(f.pages.at(-1).closed, true);
});

test("a redacted room can never be opened, even if its row is still visible", async t => {
    const f = fixture(t);
    f.header.onPress();
    f.draw(voice);
    await f.wake();
    f.button(/Café/).onPress();
    f.put(voice, "Café du labo", { redacted: true });
    f.draw(voice);
    await f.wake();
    assert.deepEqual(f.opened, []);
});

test("native header searches only freshly rendered, verified voice and Stage rows", async t => {
    const f = fixture(t);
    assert.equal(f.header.label, "Rechercher un salon vocal");
    assert.equal(f.header.icon, "res://ic_mana_search");
    assert.equal(f.reads.length, 0);
    f.header.onPress();
    assert.equal(f.observations[0].observeVisible, true);
    assert.equal(f.draw(voice), null);
    for (const id of [voice, stage, hidden, mislabeled, current]) f.draw(id);
    f.draw(unobserved, foreignAccount);
    f.observations[0].render({ channelId: synthetic });
    f.observations[0].render({ channelId: unobserved, visible: true });
    assert.equal(f.reads.length, 0);
    await f.wake();
    assert.equal(f.observations[0].removed, true);
    assert.deepEqual(f.reads[0].candidates, [voice, stage, hidden, mislabeled, current]);
    assert.ok(f.reads[0].plan.some(node => /SEARCH channels USING INDEX/.test(node)));
    assert.deepEqual(f.labels(), ["Café du labo · Vocal", "Conférence · Conférence"]);

    const stale = f.button(/Conférence/);
    f.input().onSubmit("CAFE LABO");
    assert.deepEqual(f.labels(), ["Café du labo · Vocal"]);
    assert.equal(f.pages[0].closed, true);
    stale.onPress();
    assert.equal(f.observations.length, 1);
    f.button(/Café/).onPress();
    assert.equal(f.pages.at(-1).closed, true);
    f.draw(unobserved);
    f.draw(voice);
    await f.wake();
    assert.deepEqual(f.reads[1].candidates, [voice]);
    assert.deepEqual(f.opened, [`discord://-/channels/${guildId}/${voice}`]);
});

test("settings and Backpack work without a native header on the host build", async t => {
    const f = fixture(t, { hasHeader: false });
    assert.ok(f.plugin);
    assert.equal(f.header, undefined);
    f.schema.voiceChannelSearchOpen.onPress();
    f.draw(stage);
    await f.wake();
    assert.deepEqual(f.labels(), ["Conférence · Conférence"]);
    f.pages.at(-1).revoke();
    f.plugin.buttons[0].onPress();
    f.draw(voice);
    await f.wake();
    assert.deepEqual(f.labels(), ["Café du labo · Vocal"]);
});

test("feature stays off when disabled or native visibility proof is unavailable", t => {
    const old = fixture(t, { nativeProof: false });
    assert.equal(old.plugin, undefined);
    assert.equal(old.schema, undefined);
    const disabled = fixture(t, { enabled: false });
    assert.equal(disabled.header, undefined);
    disabled.schema.voiceChannelSearchOpen.onPress();
    disabled.plugin.buttons[0].onPress();
    assert.equal(disabled.observations.length, 0);
    assert.equal(disabled.reads.length, 0);
});

test("unobserved, deleted, permission-changed or foreign-account channels cannot open", async t => {
    const f = fixture(t);
    f.header.onPress();
    f.draw(voice);
    f.draw(stage);
    await f.wake();
    f.button(/Café/).onPress();
    f.draw(voice, foreignAccount);
    await f.wake();
    assert.equal(f.reads.length, 1);
    assert.deepEqual(f.opened, []);

    f.header.onPress();
    f.draw(voice);
    await f.wake();
    f.button(/Café/).onPress();
    f.draw(voice);
    f.removeChannel(voice);
    await f.wake();
    assert.deepEqual(f.opened, []);

    f.header.onPress();
    f.draw(stage);
    await f.wake();
    const stageAction = f.button(/Conférence/);
    f.emit("role-update", { guild_id: foreignGuild });
    assert.equal(f.pages.at(-1).closed, false);
    f.emit("role-update", { guild_id: guildId });
    assert.equal(f.pages.at(-1).closed, true);
    stageAction.onPress();
    assert.deepEqual(f.opened, []);
});

test("account, selected channel, settings and unload revoke stale work", async t => {
    const f = fixture(t);
    f.header.onPress();
    f.draw(voice);
    f.switchAccount(foreignAccount);
    assert.equal(f.observations[0].removed, true);
    await f.wake();
    assert.equal(f.reads.length, 0);

    f.switchAccount(account);
    f.header.onPress();
    f.draw(stage);
    await f.wake();
    f.setPlace({ currentUserId: account, channelId: stage, guildId });
    const pending = f.button(/Conférence/);
    pending.onPress();
    assert.equal(f.observations.length, 2);
    while (!f.pages.at(-1).closed) await f.wake(500);
    assert.deepEqual(f.opened, []);

    f.header.onPress();
    f.draw(stage);
    f.disable();
    assert.equal(f.observations.at(-1).removed, true);
    assert.equal(f.headerRemovals(), 1);
    await f.wake();
    f.unload();
    f.header.onPress();
    assert.equal(f.observations.length, 3);
});

test("declines rows when the cache owner differs from the foreground account", async t => {
    const f = fixture(t);
    f.owner(foreignAccount);
    f.header.onPress();
    f.draw(voice);
    await f.wake();
    assert.equal(f.pages.length, 0);
    assert.deepEqual(f.notices, ["Impossible de vérifier les salons vocaux du serveur actif."]);
});

function visitOtherServer(f) {
    f.add("guilds", foreignGuild.padStart(20, "0"), {
        properties: { id: foreignGuild, name: "Les étoiles", owner_id: foreignAccount },
        roles: [{ id: foreignGuild, permissions: String((1n << 20n) | (1n << 10n)) }]
    });
    f.add("members", freshKey(foreignGuild, account), { user_id: account, guild_id: foreignGuild, roles: [] });
    f.setPlace({ currentUserId: account, channelId: current, guildId: foreignGuild });
    for (const id of [unobserved, hidden, synthetic, stage, mislabeled]) {
        f.put(id, id === stage ? "Nébuleuse" : "Inaccessible", {
            type: id === stage ? 13 : 2, guild_id: foreignGuild, hidden: id === hidden,
            permission_overwrites: id === mislabeled ? [{ id: account, type: 1, allow: "0", deny: "1048576" }] : []
        }, foreignGuild);
    }
    f.draw(stage);
    f.draw(hidden);
    f.draw(mislabeled);
    f.draw(unobserved, foreignAccount);
    f.observations.at(-1).render({ channelId: synthetic, currentUserId: account });
    f.setPlace({ currentUserId: account, channelId: current, guildId });
}

test("recent search combines a server and room name only for verified, joinable rooms", async t => {
    const f = fixture(t);
    assert.equal(f.schema.voiceChannelSearchRecent.default, false);
    f.recent(true);
    visitOtherServer(f);
    assert.deepEqual(f.reads, []);
    f.header.onPress();
    f.draw(voice);
    await f.wake();
    assert.deepEqual(f.labels(), ["Café du labo · Vocal", "Nébuleuse · Conférence · Les étoiles"]);
    assert.deepEqual(f.reads[1].candidates.sort(), [stage, hidden, mislabeled].sort());
    f.input().onSubmit("ETOILES neb");
    assert.deepEqual(f.labels(), ["Nébuleuse · Conférence · Les étoiles"]);
    const click = f.button(/Nébuleuse/).onPress;
    click();
    click();
    await setImmediate();
    assert.deepEqual(f.opened, [`discord://-/channels/${foreignGuild}/${stage}`]);
    assert.deepEqual(f.reads[2].candidates, [stage]);
});

test("recent rooms expire and never open after permission, account or setting changes", async t => {
    for (const reason of ["expired", "revoke", "role", "switch", "setting", "owner", "rename", "unload"]) {
        const f = fixture(t);
        f.recent(true);
        visitOtherServer(f);
        f.header.onPress();
        await f.wake();
        const click = f.button(/Nébuleuse/).onPress;
        if (reason === "expired") f.advance(600_000);
        if (reason === "revoke") f.add("members", freshKey(foreignGuild, account), { user_id: account, roles: [], pending: true });
        if (reason === "role") f.emit("role-update", { guild_id: foreignGuild });
        if (reason === "switch") { f.switchAccount(foreignAccount); f.switchAccount(account); }
        if (reason === "setting") { f.recent(false); f.recent(true); }
        if (reason === "owner") f.owner(foreignAccount);
        if (reason === "rename") f.put(stage, "New", { type: 13, permission_overwrites: [] }, foreignGuild);
        if (reason === "unload") f.unload();
        click();
        await setImmediate();
        assert.deepEqual(f.opened, [], reason);
        if (["expired", "switch", "role", "setting"].includes(reason)) {
            f.header.onPress();
            await f.wake();
            assert.deepEqual(f.labels(), [], reason);
        }
    }
});
