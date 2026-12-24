/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerUniversalMention } from "../universal-mention.mts";

const account = "100000000000000001";
const other = "100000000000000002";
const guild = "200000000000000001";
const second = "200000000000000002";
const channel = "300000000000000001";
const dm = "300000000000000002";
const alice = "400000000000000001";
const bob = "400000000000000002";
const eve = "400000000000000003";
const pad = id => id.padStart(20, "0");
const key = (left, right) => pad(left) + ":" + pad(right);

function fixture(t, defaults = { enabled: true }, missing, anchored = false) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "users", "members", "guilds", "channels"])
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB)");
    const put = (table, k, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?,?)").run(k, Buffer.from(JSON.stringify(value)));
    const owner = id => put("meta", "me", { id });
    const server = (id, fields) => put("guilds", pad(id), { properties: { id }, ...fields });
    const member = (server, id, fields) => put("members", key(server, id), { guild_id: server, user_id: id, ...fields });
    const profile = (id, username, fields) => put("users", pad(id), { id, username, ...fields });
    const conversation = fields => put("channels", key("0", dm), { id: dm, type: 1, recipients: [{ id: eve, username: "test_eve" }], ...fields });
    const target = fields => put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0, ...fields });
    owner(account);
    for (const id of [guild, second]) {
        server(id);
        member(id, account);
    }
    target();
    conversation();
    profile(account, "test_me");
    profile(alice, "test_alice", { global_name: "Alice", email: "private@example.invalid" });
    profile(bob, "test_bob");
    profile(other, "test_stranger");
    member(guild, alice);
    member(second, bob);
    member(second, alice);

    const pages = [];
    const buttons = [];
    const reads = [];
    const drafts = [];
    const notices = [];
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const settings = {};
    const controls = {};
    let hooks, onSwitch, onUnload;
    const host = {
        async sleep(ms) { assert.equal(ms, 220); await controls.debounce?.(); },
        settings: { define(schema) {
            hooks = schema;
            for (const [k, descriptor] of Object.entries(schema)) settings[k] = descriptor.default;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            const bindings = Object.fromEntries(args.map((value, i) => ["?" + (i + 1), value]));
            const rows = db.prepare(query).all(bindings);
            reads.push({ rows, args });
            await controls.hold?.();
            return rows;
        } },
        ui: {
            supportsComposerPanelAnchor: anchored,
            showFloatingPanel(spec) {
                if (controls.noAnchor) throw new Error("not anchored");
                const panel = {
                    ...spec, revoked: false,
                    update(next) { this.sections = next.sections; return !this.revoked; },
                    close() { this.revoked = true; }
                };
                pages.push(panel);
                return panel;
            },
            supportsRevocablePageOnClose: true, supportsRevocablePageInput: true,
            currentPlace: () => ({ ...place }),
            addComposerButton(options) {
                const button = { ...options, removed: false };
                buttons.push(button);
                return () => { button.removed = true; };
            },
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false, revoke() { this.revoked = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            async insertComposerForForeground(draft) {
                assert.equal(pages.at(-1).revoked, true);
                drafts.push(draft);
                return controls.insert ? controls.insert() : true;
            },
            toast(text) { notices.push(text); }
        },
        onAccountSwitch(change) { onSwitch = change; },
        onUnload(unload) { onUnload = unload; }
    };
    if (missing) delete host.ui[missing];
    const module = registerUniversalMention(host, defaults);
    const launch = context => buttons.at(-1).onPress(context);
    const search = text => pages.at(-1).sections.find(section => section.type === "input").onSubmit(text);
    const results = () => pages.at(-1).sections.flatMap(section => section.buttons ?? []);
    const labels = () => results().map(button => button.label);
    return {
        module, place, pages, buttons, reads, drafts, notices, hooks, controls, launch, search, results, labels,
        type: value => pages.at(-1).sections[0].onInput(value),
        owner, server, member, profile, conversation, target,
        change(k, value) { settings[k] = value; hooks[k].onChange(); },
        switchTo(id) { onSwitch(id); },
        unload() { onUnload(); }
    };
}

test("the native composer search is opt-in and does not read the cache until a search is submitted", t => {
    for (const missing of ["addComposerButton", "currentPlace", "openRevocablePage", "supportsRevocablePageInput",
        "supportsRevocablePageOnClose", "insertComposerForForeground"]) assert.equal(fixture(t, {}, missing).module, undefined);
    const f = fixture(t, {});
    assert.equal(f.hooks.universalMentionEnabled.default, false);
    assert.equal(f.buttons.length, 0);
    f.change("universalMentionEnabled", true);
    f.module.refresh();
    assert.equal(f.buttons.length, 1);
    assert.equal(f.buttons[0].backpackId, "UniversalMention");
    f.launch({ channelId: dm });
    assert.equal(f.pages.length, 0);
    f.launch();
    for (const value of ["", " ", "@", "a".repeat(65), "\u202eabc", 100]) f.search(value);
    assert.deepEqual(f.reads, []);
    f.change("universalMentionEnabled", false);
    assert.ok(f.pages.at(-1).revoked && f.buttons[0].removed);
    f.change("universalMentionEnabled", true);
    f.buttons[0].onPress();
    assert.equal(f.pages.length, 1);
    f.unload();
    assert.ok(f.buttons[1].removed);
});

test("the composer panel debounces live suggestions, revokes old actions and inserts the chosen result once", async t => {
    const f = fixture(t, { enabled: true, globalMention: true }, undefined, true);
    f.launch();
    assert.equal(f.pages[0].anchor, "composer");
    const waiting = Promise.withResolvers();
    f.controls.debounce = () => waiting.promise;
    const typing = [f.type("a"), f.type("al"), f.type("@alice")];
    assert.equal(f.reads.length, 0);
    waiting.resolve();
    await Promise.all(typing);
    assert.equal(f.reads.length, 1);
    assert.deepEqual(f.labels(), ["Alice · @test_alice · " + alice]);
    const stale = f.results()[0];
    await f.type("bob");
    await stale.onPress();
    assert.equal(f.drafts.length, 0);
    assert.deepEqual(f.labels(), ["@test_bob · " + bob]);
    const action = f.results()[0];
    await Promise.all([action.onPress(), action.onPress()]);
    assert.deepEqual(f.drafts, [{ accountId: account, channelId: channel, text: "<@" + bob + "> " }]);
    assert.equal(f.pages.length, 1);
});

test("new input, closing the panel or switching accounts cancels pending autocomplete", async t => {
    for (const reason of ["invalid", "empty", "account", "close", "disable", "unload", "channel"]) {
        const f = fixture(t, { enabled: true }, undefined, true);
        f.launch();
        const waiting = Promise.withResolvers();
        const started = Promise.withResolvers();
        f.controls.hold = () => { started.resolve(); return waiting.promise; };
        const pending = f.type("alice");
        await started.promise;
        if (reason === "invalid") await f.type("x".repeat(65));
        if (reason === "empty") await f.type("@");
        if (reason === "close") f.pages[0].onClose();
        if (reason === "account") f.switchTo(other);
        if (reason === "channel") f.place.channelId = dm;
        if (reason === "disable") f.change("universalMentionEnabled", false);
        if (reason === "unload") f.unload();
        waiting.resolve();
        await pending;
        assert.deepEqual(f.labels(), [], reason);
        assert.equal(f.reads.length, 1);
        assert.equal(f.drafts.length, 0);
    }
});

test("a missing live anchor falls back to the existing native page", async t => {
    const f = fixture(t, { enabled: true }, undefined, true);
    f.controls.noAnchor = true;
    f.launch();
    await f.search("alice");
    assert.deepEqual(f.labels(), ["Alice · @test_alice · " + alice]);
});

test("only verified members of the selected guild are listed by default, then the chosen ID is inserted once", async t => {
    const f = fixture(t);
    f.launch(f.place);
    await f.search(" @TEST_ ");
    assert.deepEqual(f.labels(), ["Alice · @test_alice · " + alice]);
    assert.equal(f.pages[0].revoked, true);
    assert.equal(f.reads.length, 1);
    assert.doesNotMatch(JSON.stringify(f.reads[0].rows), /private@example|test_me|test_stranger/);
    const action = f.results()[0];
    await Promise.all([action.onPress(), action.onPress()]);
    await action.onPress();
    assert.equal(f.reads.length, 2);
    assert.equal(f.reads[1].args[5], alice);
    assert.deepEqual(f.drafts, [{ accountId: account, channelId: channel, text: "<@" + alice + "> " }]);
    assert.deepEqual(f.notices, []);
});

test("global search deduplicates memberships and includes direct contacts, while DM-only takes precedence", async t => {
    const f = fixture(t, { enabled: true, globalMention: true });
    f.launch();
    await f.search("test");
    assert.deepEqual(f.labels(), ["Alice · @test_alice · " + alice, "@test_bob · " + bob, "@test_eve · " + eve]);
    await f.search(bob);
    assert.deepEqual(f.labels(), ["@test_bob · " + bob]);
    const old = f.results()[0];
    f.change("universalMentionOnlyDMUsers", true);
    await old.onPress();
    assert.equal(f.drafts.length, 0);
    f.launch();
    await f.search("test");
    assert.deepEqual(f.labels(), ["@test_eve · " + eve]);
    await f.results()[0].onPress();
    assert.deepEqual(f.drafts, [{ accountId: account, channelId: channel, text: "<@" + eve + "> " }]);
});

test("a private foreground draft accepts verified DM identities, never group-only or hidden recipients", async t => {
    const f = fixture(t);
    Object.assign(f.place, { channelId: dm, guildId: null });
    f.launch();
    await f.search("test");
    assert.deepEqual(f.labels(), ["@test_eve · " + eve]);
    await f.results()[0].onPress();
    assert.deepEqual(f.drafts, [{ accountId: account, channelId: dm, text: "<@" + eve + "> " }]);

    Object.assign(f.place, { channelId: channel, guildId: guild });
    f.change("universalMentionOnlyDMUsers", true);
    f.launch();
    for (const fields of [{ type: 3 }, { guild_id: guild }, { flags: 1 << 17 }, { deleted: true }, { id: channel },
        { recipients: [{ id: eve }, { id: alice }] }, { recipients: [{ id: "invalid", username: "test_bad" }] }]) {
        f.conversation(fields);
        await f.search("test");
        assert.deepEqual(f.labels(), []);
    }
    assert.equal(f.notices.length, 0);
});

test("missing membership, stale guilds, mismatched identities and standalone profiles do not establish a contact", async t => {
    const f = fixture(t, { enabled: true, globalMention: true });
    f.launch();
    f.member(second, account, { pending: true });
    await f.search(bob);
    assert.deepEqual(f.labels(), []);
    f.member(second, account);
    f.server(second, { unavailable: true });
    await f.search(bob);
    assert.deepEqual(f.labels(), []);
    f.server(second);
    for (const fields of [{ guild_id: guild }, { user: { id: eve } }, { user_id: alice }, { deleted: true }]) {
        f.member(second, bob, fields);
        await f.search(bob);
        assert.deepEqual(f.labels(), []);
    }
    f.member(second, bob);
    f.profile(bob, "test_bob", { id: eve });
    await f.search(bob);
    assert.deepEqual(f.labels(), []);
    await f.search(other);
    assert.deepEqual(f.labels(), []);
    await f.search("%' OR 1 = 1 --");
    assert.deepEqual(f.labels(), []);
    assert.deepEqual(f.notices, []);
});

test("a selected identity and the foreground cache are rechecked before insertion", async t => {
    for (const invalidate of [
        f => f.member(guild, alice, { deleted: true }), f => f.profile(alice, "renamed"), f => f.target({ flags: 1 << 17 }),
        f => f.owner(other), f => f.server(guild, { deleted_at: "2026-10-10" }), f => f.member(guild, account, { pending: true })
    ]) {
        const f = fixture(t);
        f.launch();
        await f.search("alice");
        invalidate(f);
        await f.results()[0].onPress();
        assert.equal(f.drafts.length, 0);
        assert.equal(f.notices.length, 1);
    }
});

test("late search and selection callbacks are ignored after dismissal, navigation, account switch or unloading", async t => {
    for (const selecting of [false, true]) {
        for (const invalidate of [
            f => f.pages.at(-1).onClose(), f => { f.place.channelId = dm; }, f => { f.place.currentUserId = other; },
            f => f.switchTo(other), f => f.change("universalMentionEnabled", false), f => f.unload(), f => f.launch()
        ]) {
            const f = fixture(t);
            f.launch();
            if (selecting) await f.search("test");
            let resume;
            f.controls.hold = () => new Promise(resolve => { resume = resolve; });
            const pending = selecting ? f.results()[0].onPress() : f.search("test");
            invalidate(f);
            const count = f.pages.length;
            resume();
            await pending;
            assert.equal(f.pages.length, count);
            assert.deepEqual(f.drafts, []);
            assert.deepEqual(f.notices, []);
        }
    }
});

test("the result list is bounded and a failed native insertion is never retried", async t => {
    const f = fixture(t);
    for (let index = 0; index < 12; index++) {
        const id = "5000000000000000" + String(index).padStart(2, "0");
        f.member(guild, id);
        f.profile(id, "person" + index);
    }
    f.launch();
    await f.search("person");
    assert.equal(f.results().length, 8);
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Précise ta recherche/);
    f.controls.insert = async () => { throw new Error("disabled"); };
    await f.results()[0].onPress();
    assert.equal(f.drafts.length, 1);
    assert.deepEqual(f.notices, ["Le champ du message n’est pas disponible."]);
});
