/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { globalBadgeProviders } from "../global-badges-settings.mjs";
import { registerGlobalBadges } from "../global-badges.mts";
import preferencesModule from "../preferences.ts";

const account = "123456789012345678";
const secondAccount = "223456789012345678";
const alice = "323456789012345678";
const bob = "423456789012345678";
const channel = "523456789012345678";
const secondChannel = "623456789012345678";
const directory = "https://badges.equicord.org/users";
const badge = (mod, tooltip, id = alice) => ({ mod, tooltip, badge: "https://badge-image.invalid/" + id });
const response = users => ({ status: 200, ok: true, text: () => JSON.stringify({ users }) });
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(defaults, overrides = {}) {
    let now = 1_000;
    let actor = account;
    let rawPlace = { currentUserId: account, channelId: channel, guildId: null };
    let menu;
    const profile = {}, redraws = [];
    let settings;
    let changeAccount;
    let dispose;
    let reply = () => response({ [alice]: [badge("nekocord", "Community member")] });
    const pages = [];
    const calls = [];
    const notices = [];
    const waits = [];
    const values = {};
    let removals = 0;
    const host = {
        discord: { foregroundUser() { return actor; } },
        settings: { define(schema) {
            settings = schema;
            for (const key of Object.keys(schema)) values[key] = schema[key].default;
            return values;
        } },
        async fetch(...args) { calls.push(args); return reply(); },
        sleep(duration) {
            const { promise, resolve } = Promise.withResolvers();
            waits.push({ duration, resolve });
            return promise;
        },
        ui: {
            currentPlace() { return rawPlace; },
            supportsRevocablePageOnClose: true,
            supportsRevocablePageInput: true,
            addMemberDecoration(spec) {
                profile.members = spec;
                return Object.assign(() => { delete profile.members; }, { update() { redraws.push(now); } });
            },
            addMenuAction(spec) { menu = spec; return () => { removals++; }; },
            addProfileSection(spec) { profile.section = spec; return () => { delete profile.section; }; },
            addProfileTab(spec) { profile.tab = spec; return () => { delete profile.tab; }; },
            openRevocablePage(options) {
                const view = { ...options, revoked: false };
                pages.push(view);
                return { revoke() {
                    if (view.revoked) return;
                    view.revoked = true;
                    options.onClose();
                } };
            },
            toast(message) { notices.push(message); }
        },
        onAccountSwitch(fn) { changeAccount = fn; },
        onUnload(fn) { dispose = fn; },
        ...overrides
    };
    const module = registerGlobalBadges(host, defaults, () => now);
    function context(user = alice, changes = {}) {
        return { target: "user", id: user, userId: user, currentUserId: actor, ...changes };
    }
    return {
        module, values, pages, calls, notices, waits, context,
        profile, settings, redraws,
        get removals() { return removals; },
        visible(...args) { return menu.visible(context(...args)); },
        async press(...args) { menu.onPress(context(...args)); await flush(); },
        set(key, value) { values[key] = value; settings[key].onChange(); },
        respond(fn) { reply = fn; },
        switchTo(id, signal = true) { actor = id; rawPlace.currentUserId = id; if (signal) changeAccount(id); },
        setPlace(place) { rawPlace = { ...rawPlace, ...place }; },
        advance(duration) { now += duration; },
        unload() { dispose(); }
    };
}

test("Windows profile and list names show a local count from the explicitly loaded directory only", async () => {
    const f = fixture({ enabled: true });
    f.module.refresh();
    const render = f.profile.members.render;
    const ctx = { userId: alice };
    assert.equal(render(ctx), null);
    assert.deepEqual(f.calls, []);
    f.respond(() => response({ [alice]: [
        badge("nekocord", "Contributor"), badge("nekocord", "Contributor"), badge("badgevault", "Discord Staff"),
        badge("discord", "Official"), badge("unknown.example", "Untrusted")
    ] }));
    f.settings.globalBadgesReload.onPress();
    f.settings.globalBadgesReload.onPress();
    await flush();
    assert.deepEqual(f.calls, [[directory, { method: "GET" }]]);
    assert.match(f.notices.at(-1), /actualisé/u);
    assert.equal(render(ctx), "2 badges");
    assert.equal(render({ ...ctx, currentUserId: secondAccount }), null);
    assert.equal(render({ userId: bob }), null);
    f.set("globalBadgesShowNekocord", false);
    assert.equal(render(ctx), "1 badge");
    const before = f.redraws.length;
    f.advance(30 * 60_000);
    f.waits[0].resolve();
    await flush();
    assert.equal(f.redraws.length, before + 1);
    assert.equal(render(ctx), null);
    assert.equal(f.calls.length, 1);
    f.unload();
    assert.equal(f.profile.members, undefined);
});

test("settings and Backpack look up the user's own badges and another exact ID without forwarding IDs", async () => {
    const f = fixture({ enabled: true });
    f.respond(() => response({ [account]: [badge("aero", "Mine")], [alice]: [badge("aliucord", "Alice")] }));
    const [open, reload] = f.module.buttons;
    assert.equal(open.onPress, f.settings.globalBadgesOpen.onPress);
    assert.equal(reload.onPress, f.settings.globalBadgesReload.onPress);
    open.onPress();
    await flush();
    const own = f.pages[0];
    assert.equal(own.sections[0].text, "Mine");
    const input = own.sections.at(-1);
    assert.equal(input.type, "input");
    input.onSubmit("../bad");
    assert.equal(f.pages.length, 1);
    input.onSubmit(alice);
    await flush();
    assert.equal(own.revoked, true);
    assert.equal(f.pages.at(-1).sections[0].text, "Alice");
    input.onSubmit(bob);
    f.switchTo(secondAccount);
    f.switchTo(account);
    f.pages.at(-1).sections.at(-1).onSubmit(bob);
    await flush();
    assert.equal(f.pages.length, 2);
    assert.deepEqual(f.calls, [[directory, { method: "GET" }]]);
});

test("manual reload updates names without waiting for expiry and ignores a late refresh after account change", async () => {
    const f = fixture({ enabled: true });
    f.module.refresh();
    const ctx = { userId: alice };
    const button = f.settings.globalBadgesReload;
    await f.press();
    assert.equal(f.profile.members.render(ctx), "1 badge");
    f.respond(() => response({ [alice]: [badge("aero", "A"), badge("aero", "B")] }));
    button.onPress();
    await flush();
    assert.equal(f.calls.length, 2);
    assert.equal(f.profile.members.render(ctx), "2 badges");
    const waiting = Promise.withResolvers();
    f.respond(() => waiting.promise);
    button.onPress();
    f.switchTo(secondAccount);
    f.switchTo(account);
    waiting.resolve(response({ [alice]: [badge("aero", "Stale")] }));
    await flush();
    assert.equal(f.profile.members.render(ctx), "2 badges");
    assert.equal(f.notices.length, 1);
});

test("profile button snapshots are revoked across account round trips and disabled providers", async () => {
    const f = fixture({ enabled: true });
    f.module.refresh();
    const stale = f.profile.tab.render({ userId: alice })[0].buttons[0];
    f.switchTo(secondAccount);
    f.switchTo(account);
    stale.onPress();
    await flush();
    assert.deepEqual(f.calls, []);
    for (const { key } of globalBadgeProviders) f.set(key, false);
    f.settings.globalBadgesReload.onPress();
    await flush();
    assert.deepEqual(f.calls, []);
    assert.match(f.notices.at(-1), /fournisseur/u);
});

test("the profile uses cached badges and the author action needs explicit foreground consent", async () => {
    const f = fixture({ enabled: true });
    f.module.refresh();
    const ctx = { userId: alice };
    const load = f.profile.tab.render(ctx)[0].buttons[0];
    assert.equal(f.profile.section.render(ctx), null);
    assert.deepEqual(f.calls, []);
    f.switchTo(alice);
    load.onPress();
    await flush();
    assert.deepEqual(f.calls, []);
    f.switchTo(account);
    f.profile.tab.render(ctx)[0].buttons[0].onPress();
    await flush();
    assert.equal(f.calls.length, 1);
    assert.equal(f.profile.section.render(ctx), "Community member");
    assert.equal(f.profile.tab.render(ctx)[0].text, "Community member");
    f.set("globalBadgesShowNekocord", false);
    assert.equal(f.profile.section.render(ctx), null);
    f.set("globalBadgesEnabled", false);
    assert.deepEqual(f.profile, {});
});

test("opens only explicitly requested community badges without sending a selected user ID or fetching badge art", async () => {
    const f = fixture();
    assert.equal(f.module.enabledSetting, "globalBadgesEnabled");
    assert.equal(f.values.globalBadgesEnabled, false);
    assert.equal(f.values.globalBadgesShowCustom, true);
    assert.equal(f.values.globalBadgesModStyle, "none");
    assert.equal(f.visible(), false);
    await f.press();
    assert.deepEqual(f.calls, []);
    f.set("globalBadgesEnabled", true);
    assert.equal(f.visible(), true);
    assert.deepEqual(f.calls, []);

    f.respond(() => response({
        [alice]: [
            badge("nekocord", "Contributor"),
            badge("nekocord", "Contributor"),
            badge("badgevault", "Community event"),
            badge("discord", "Discord Staff"),
            badge("vencord", "Skipped Vencord"),
            badge("equicord", "Skipped Equicord"),
            badge("constructor", "Unknown inherited name"),
            badge("unknown.example", "Unknown provider")
        ],
        [bob]: [badge("aero", "Another person's badge", bob)]
    }));
    await f.press();
    assert.deepEqual(f.calls, [[directory, { method: "GET" }]]);
    assert.equal(f.pages.at(-1).title, "Badges communautaires");
    assert.deepEqual(f.pages.at(-1).sections, [
        { type: "text", text: "Contributor" },
        { type: "text", text: "Community event" }
    ]);

    f.set("globalBadgesShowCustom", false);
    assert.equal(f.pages[0].revoked, true);
    await f.press();
    assert.deepEqual(f.calls, [[directory, { method: "GET" }]]);
    assert.deepEqual(f.pages.at(-1).sections, [{ type: "text", text: "Contributor" }]);
    assert.deepEqual(f.notices, []);
});

test("applies the selected providers and Classic label styles to the same lazy catalogue", async () => {
    const f = fixture({ enabled: true, showNekocord: false, showModStyle: "suffix" });
    f.respond(() => response({ [alice]: [
        badge("nekocord", "Contributor"),
        badge("ReviewDB", "Reviewer"),
        badge("aero", "Supporter")
    ] }));
    await f.press();
    assert.deepEqual(f.pages[0].sections.map(section => section.text), ["Reviewer - ReviewDB", "Supporter - Aero"]);

    f.set("globalBadgesModStyle", "prefix");
    f.set("globalBadgesShowReviewDB", false);
    assert.equal(f.pages[0].revoked, true);
    await f.press();
    assert.deepEqual(f.pages[1].sections.map(section => section.text), ["Aero - Supporter"]);
    assert.deepEqual(f.calls, [[directory, { method: "GET" }]]);
});

test("offers no badge rows or catalogue fetch with all providers disabled", async () => {
    const f = fixture({ enabled: true, ...Object.fromEntries(globalBadgeProviders.map(({ option }) => [option, false])) });
    await f.press();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.pages[0].sections, [{ type: "text", text: "Aucun badge communautaire trouvé pour cet utilisateur." }]);
});

test("round-trips Classic provider and label settings without the remote API configuration", () => {
    const { readSunbirdPreferencesFromObject, mergeSunbirdPreferences } = preferencesModule;
    const accepted = {
        enabled: true, showCustom: false, showNekocord: false, showReviewDB: true, showAero: true, showAliucord: false,
        showRaincord: true, showVelocity: true, showEnmity: true, showPaicord: true, showBunny: true, showGooseMod: true,
        showReplugged: true, showBetterDiscord: false, showVendroidEnhanced: true, showRevenge: false, showReCord: true,
        showModStyle: "prefix"
    };
    const rejected = { apiUrl: "https://example.invalid/", showUnknown: true };
    const parsed = readSunbirdPreferencesFromObject({ plugins: { GlobalBadges: { ...accepted, ...rejected } } });
    assert.deepEqual(parsed, { GlobalBadges: accepted });
    const restored = {};
    assert.equal(mergeSunbirdPreferences(restored, parsed), Object.keys(accepted).length);
    assert.deepEqual(restored, { GlobalBadges: accepted });
    const malformed = readSunbirdPreferencesFromObject({ plugins: { GlobalBadges: { showAero: "true", showModStyle: "unknown", ...rejected } } });
    assert.deepEqual(malformed, {});
});

test("deduplicates an in-flight static directory request and caches it only for the configured interval", async () => {
    const f = fixture({ enabled: true });
    const first = Promise.withResolvers();
    f.respond(() => first.promise);
    await f.press(alice);
    await f.press(bob);
    assert.deepEqual(f.calls, [[directory, { method: "GET" }]]);
    assert.deepEqual(f.pages, []);
    first.resolve(response({
        [alice]: [badge("nekocord", "First")],
        [bob]: [badge("aliucord", "Latest selection", bob)]
    }));
    await flush();
    assert.deepEqual(f.pages[0].sections, [{ type: "text", text: "Latest selection" }]);

    await f.press(alice);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.pages.at(-1).sections, [{ type: "text", text: "First" }]);
    assert.equal(f.waits[0].duration, 30 * 60_000);
    f.advance(f.waits[0].duration);
    f.waits[0].resolve();
    f.respond(() => response({ [bob]: [badge("aero", "Refreshed", bob)] }));
    await f.press(bob);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.pages.at(-1).sections, [{ type: "text", text: "Refreshed" }]);
});

test("withholds the menu and request for malformed or unverified native context", async () => {
    const f = fixture({ enabled: true });
    for (const changes of [
        { target: "guild" }, { id: "broken" }, { userId: undefined }, { userId: bob },
        { currentUserId: null }, { currentUserId: secondAccount }
    ]) {
        assert.equal(f.visible(alice, changes), false);
        await f.press(alice, changes);
    }
    f.setPlace({ currentUserId: secondAccount });
    assert.equal(f.visible(), false);
    await f.press();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.pages, []);
});

test("discards late results after navigation, an account switch, a settings change or unload", async t => {
    for (const change of ["navigate", "account", "account returned", "disable", "provider", "style", "unload"]) await t.test(change, async () => {
        const f = fixture({ enabled: true });
        const pending = Promise.withResolvers();
        f.respond(() => pending.promise);
        await f.press();
        if (change === "navigate") f.setPlace({ channelId: secondChannel });
        if (change === "account") f.switchTo(secondAccount, false);
        if (change === "account returned") {
            f.switchTo(secondAccount);
            f.switchTo(account);
        }
        if (change === "disable") f.set("globalBadgesEnabled", false);
        if (change === "provider") f.set("globalBadgesShowNekocord", false);
        if (change === "style") f.set("globalBadgesModStyle", "prefix");
        if (change === "unload") f.unload();
        pending.resolve(response({ [alice]: [badge("nekocord", "Late result")] }));
        await flush();
        assert.deepEqual(f.pages, []);
        assert.deepEqual(f.notices, []);
        assert.equal(f.removals, change === "unload" ? 1 : 0);
    });
});

test("revokes the native page on account switch and unload", async () => {
    const f = fixture({ enabled: true });
    await f.press();
    f.switchTo(secondAccount);
    assert.equal(f.pages[0].revoked, true);
    await f.press();
    assert.equal(f.calls.length, 1);
    f.unload();
    assert.equal(f.pages.at(-1).revoked, true);
    assert.equal(f.removals, 1);
    assert.equal(f.visible(), false);
});

test("closes a displayed page when its foreground channel, guild or account changes", async t => {
    for (const change of ["channel", "guild", "account"]) await t.test(change, async () => {
        const f = fixture({ enabled: true });
        await f.press();
        const page = f.pages[0];
        const ticks = () => f.waits.filter(wait => wait.duration === 1_000);
        assert.equal(page.revoked, false);
        assert.equal(ticks().length, 1);
        ticks()[0].resolve();
        await flush();
        assert.equal(page.revoked, false);
        assert.equal(ticks().length, 2);

        if (change === "channel") f.setPlace({ channelId: secondChannel });
        if (change === "guild") f.setPlace({ guildId: "723456789012345678" });
        if (change === "account") f.switchTo(secondAccount, false);
        ticks()[1].resolve();
        await flush();

        assert.equal(page.revoked, true);
        assert.equal(ticks().length, 2);
        assert.equal(f.calls.length, 1);
    });
});

test("ends the page watch on dismissal, replacement and unload", async () => {
    const f = fixture({ enabled: true });
    const ticks = () => f.waits.filter(wait => wait.duration === 1_000);
    await f.press(alice);
    await f.press(bob);
    assert.equal(f.pages[0].revoked, true);
    assert.equal(ticks().length, 2);
    ticks()[0].resolve();
    await flush();
    assert.equal(f.pages[1].revoked, false);
    assert.equal(ticks().length, 2);

    f.pages[1].onClose();
    ticks()[1].resolve();
    await flush();
    assert.equal(f.pages[1].revoked, true);
    assert.equal(ticks().length, 2);

    await f.press(alice);
    assert.equal(ticks().length, 3);
    f.unload();
    ticks()[2].resolve();
    await flush();
    assert.equal(f.pages[2].revoked, true);
    assert.equal(ticks().length, 3);
});

test("shows an empty result for a missing user and reports malformed or oversized data as unavailable", async t => {
    const absent = fixture({ enabled: true });
    absent.respond(() => response({ [bob]: [badge("aliucord", "Someone else", bob)] }));
    await absent.press();
    assert.deepEqual(absent.pages[0].sections, [
        { type: "text", text: "Aucun badge communautaire trouvé pour cet utilisateur." }
    ]);

    for (const [label, invalid] of [
        ["oversized directory", () => ({ status: 200, ok: true, text: () => " ".repeat(8 * 1024 * 1024 + 1) })],
        ["wrong directory format", () => response([])],
        ["malformed JSON", () => ({ status: 200, ok: true, text: () => "{broken" })],
        ["malformed user list", () => response({ [alice]: {} })],
        ["oversized user list", () => response({ [alice]: Array(129).fill(badge("nekocord", "Fixture")) })],
        ["unsafe badge label", () => response({ [alice]: [badge("nekocord", "Staff\u202e role")] })],
        ["directory refused", () => ({ status: 503, ok: false, text: () => assert.fail("HTTP error body must be ignored") })]
    ]) await t.test(label, async () => {
        const f = fixture({ enabled: true });
        f.respond(invalid);
        await f.press();
        assert.deepEqual(f.pages, []);
        assert.match(f.notices.at(-1), /Impossible de charger l’annuaire/u);
    });
});

test("limits the rendered page to 24 community badges", async () => {
    const f = fixture({ enabled: true });
    const badges = Array.from({ length: 128 }, (_, i) => badge("nekocord", "Badge " + (i + 1)));
    f.respond(() => response({ [alice]: badges }));
    await f.press();
    assert.equal(f.pages[0].sections.length, 24);
    assert.equal(f.pages[0].sections.at(-1).text, "Badge 24");
});

test("retries after an invalid directory instead of caching an error", async () => {
    const f = fixture({ enabled: true });
    f.respond(() => response({ [alice]: {} }));
    await f.press();
    assert.equal(f.pages.length, 0);
    f.respond(() => response({ [alice]: [badge("nekocord", "Community member")] }));
    await f.press();
    assert.equal(f.calls.length, 2);
    assert.equal(f.pages[0].sections[0].text, "Community member");
});
