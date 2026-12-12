import assert from "node:assert/strict";
import test from "node:test";

import momentTimezone from "moment-timezone";

import { registerTimezones } from "../timezones.mts";

const home = "1020146016109650057";
const other = "1030146016109650057";
const channel = "1040146016109650057";
const user = "1050146016109650057";
const messageId = "1060146016109650057";
const context = { target: "user", id: user, currentUserId: home, userId: user };
const prefix = "midnightcord.timezones.local.v1:";

function fixture(options = {}) {
    const place = { currentUserId: home, channelId: channel };
    const settings = { };
    const lifecycle = { };
    const data = new Map(options.entries ?? []);
    const toasts = [];
    const saves = [];
    const pages = [];
    let updates = 0;
    let menu;
    let decorator;
    let schema;
    let unusable = false;
    const winterFrance = Date.parse("2026-03-29T01:00:00Z");
    const zoneRows = [
        { name: "Asia/Kathmandu", utcOffset: () => -345, abbr: () => "+0545" },
        { name: "America/Port-au-Prince", utcOffset: () => 240, abbr: () => "EDT" },
        { name: "Australia/Adelaide", utcOffset: () => -570, abbr: () => "ACST" },
        { name: "Europe/Paris", utcOffset: ms => ms < winterFrance ? -60 : -120, abbr: ms => ms < winterFrance ? "CET" : "CEST" },
        { name: "Etc/UTC", utcOffset: () => 0, abbr: () => "UTC" }
    ];
    const provider = {
        names() { return zoneRows.map(zone => zone.name); },
        zone(name) { return zoneRows.find(zone => zone.name.toLowerCase() === name.toLowerCase()) ?? null; }
    };
    const host = {
        ui: {
            supportsRevocablePageInput: true,
            ...(options.nativeHeader !== undefined && {
                isNativeDesktopMessageAccessory: true,
                supportsMessageAccessoryHeader: options.nativeHeader,
                supportsRevocablePageOnClose: true
            }),
            currentPlace() { return { ...place }; },
            addMenuAction(action) {
                menu = action;
                return () => { menu.removed = true; };
            },
            addMessageAccessory(options) {
                decorator = options;
                const remove = () => { decorator.removed = true; };
                remove.update = () => { updates++; };
                return remove;
            },
            openRevocablePage(pageOptions) {
                const state = { options: pageOptions, revoked: false };
                pages.push(state);
                return { revoke: () => { state.revoked = true; } };
            },
            toast(text) { toasts.push(text); }
        },
        settings: {
            define(options) {
                schema = options;
                for (const [key, spec] of Object.entries(options)) settings[key] = spec.default;
                return settings;
            }
        },
        storage: {
            get(key) { return data.get(key); },
            set(key, value) {
                if (unusable) throw new Error("local test device unavailable");
                saves.push([key, value]);
                data.set(key, value);
            }
        },
        onAccountSwitch(listener) { lifecycle.switchAccount = listener; },
        onUnload(listener) { lifecycle.unload = listener; }
    };
    const defaults = { enabled: true, twentyFourHourFormat: true, ...options.defaults };
    const plugin = registerTimezones(host, options.provider ?? provider, defaults, () => Date.parse("2026-04-04T10:00:00Z"));
    function message(timestamp, author = user, overrides = {}) {
        return decorator.render({
            currentUserId: null,
            channelId: channel,
            messageId,
            message: { id: messageId, channel_id: channel, timestamp, author: { id: author } },
            ...overrides
        });
    }
    function page() { return pages.at(-1); }
    function field() { return page().options.sections.find(section => section.type === "input"); }
    function actions() {
        return page().options.sections.filter(section => section.type === "buttons").flatMap(section => section.buttons);
    }
    return {
        settings, lifecycle, place, data, toasts, saves, pages, menu, decorator, plugin, actions, field, page, message,
        get updates() { return updates; },
        set(key, value) { settings[key] = value; schema[key].onChange(); },
        failWrites() { unusable = true; }
    };
}

test("searches IANA city names in the user menu, saves only after selection and shows the offset at each message date", () => {
    const f = fixture();
    assert.equal(f.plugin.title, "Timezones");
    assert.equal(f.menu.target, "user");
    assert.equal(f.menu.visible(context), true);
    assert.equal(f.menu.visible({ ...context, target: "guild" }), false);
    assert.equal(f.menu.visible({ ...context, userId: other }), false);
    assert.equal(f.menu.visible({ ...context, currentUserId: other }), false);
    assert.equal(f.decorator.placement, "header");
    assert.equal(f.message("2026-03-29T00:59:00Z"), null);

    f.menu.onPress(context);
    const original = f.page();
    f.field().onSubmit("paris");
    assert.equal(original.revoked, true);
    const chosen = f.actions().find(action => action.label.includes("Europe/Paris"));
    assert.match(chosen.label, /12:00 CEST/);
    assert.equal(f.saves.length, 0);
    chosen.onPress();
    assert.deepEqual(f.saves, [[prefix + home, [[user, "Europe/Paris"]]]]);
    assert.ok(f.updates > 0);
    assert.equal(f.page().revoked, true);
    assert.deepEqual(f.message("2026-03-29T00:59:00.000000+00:00"), { text: "(01:59 CET)" });
    assert.deepEqual(f.message("2026-03-29T01:00:00Z"), { text: "(03:00 CEST)" });
});

test("supports fractional offsets, settings refresh, authors' own preferences and local removal", () => {
    const f = fixture({ entries: [[prefix + home, [[home, "Asia/Kathmandu"], [user, "Etc/UTC"]]]] });
    const date = "2026-04-04T00:30:00Z";
    assert.deepEqual(f.message(date, home), { text: "(06:15 +0545)" });
    f.set("timezonesTwentyFourHourFormat", false);
    f.set("timezonesShowTimezoneInfo", false);
    assert.deepEqual(f.message(date, home), { text: "(6:15 AM)" });
    f.set("timezonesShowOwnTimezone", false);
    assert.equal(f.message(date, home), null);
    assert.deepEqual(f.message(date), { text: "(12:30 AM)" });
    f.set("timezonesShowMessageHeaderTime", false);
    assert.equal(f.message(date), null);
    f.menu.onPress(context);
    f.actions().find(action => action.label.startsWith("Retirer")).onPress();
    assert.deepEqual(f.data.get(prefix + home), [[home, "Asia/Kathmandu"]]);
    assert.equal(f.toasts.at(-1), "Fuseau local supprimé.");
});

test("refuses stale pages and message context after switching accounts, disabling or unloading", () => {
    const f = fixture({ entries: [[prefix + home, [[user, "Europe/Paris"]]], [prefix + other, [[user, "Etc/UTC"]]]] });
    const date = "2026-04-04T10:00:00+00:00";
    assert.deepEqual(f.message(date), { text: "(12:00 CEST)" });
    f.menu.onPress(context);
    f.field().onSubmit("adelaide");
    const stale = f.actions()[0];
    const page = f.page();
    assert.equal(f.message(date, user, { currentUserId: other }), null);
    assert.equal(f.message(date, user, { channelId: other }), null);
    assert.equal(f.message(date, user, { messageId: other }), null);
    f.place.currentUserId = other;
    f.lifecycle.switchAccount(other);
    assert.equal(page.revoked, true);
    assert.equal(f.menu.visible(context), false);
    assert.deepEqual(f.message(date), { text: "(10:00 UTC)" });
    stale.onPress();
    assert.equal(f.saves.length, 0);

    f.menu.onPress({ ...context, currentUserId: other });
    f.field().onSubmit("Paris");
    const afterDisable = f.actions()[0];
    f.set("timezonesEnabled", false);
    afterDisable.onPress();
    assert.equal(f.page().revoked, true);
    assert.equal(f.message(date), null);
    assert.equal(f.saves.length, 0);
    f.lifecycle.unload();
    assert.equal(f.menu.removed, true);
    assert.equal(f.decorator.removed, true);
});

test("ignores malformed message times and search input, and keeps previous values after a storage failure", () => {
    const f = fixture({ entries: [[prefix + home, [[user, "Europe/Paris"]]]] });
    for (const invalid of [
        "2026-04-01", "2026-04-01T10:00:00", "yesterday", "2026-99-99T10:00:00Z",
        "2026-02-29T10:00:00Z", "2026-04-01T24:00:00Z", "2026-04-01T10:00:00Z\n"
    ]) {
        assert.equal(f.message(invalid), null);
    }
    f.menu.onPress(context);
    f.field().onSubmit("a".repeat(73));
    f.field().onSubmit("x\u202e");
    assert.equal(f.pages.length, 1);
    f.field().onSubmit("not a time zone");
    assert.ok(f.page().options.sections.some(section => section.text?.startsWith("Aucun fuseau")));
    f.field().onSubmit("Asia/Kathmandu");
    f.failWrites();
    f.actions().find(action => action.label.includes("Asia/Kathmandu")).onPress();
    assert.match(f.toasts.at(-1), /Impossible/);
    assert.deepEqual(f.data.get(prefix + home), [[user, "Europe/Paris"]]);
    assert.deepEqual(f.message("2026-04-04T10:00:00Z"), { text: "(12:00 CEST)" });
});

test("native editor is independent from header placement and ignores actions on a dismissed page", () => {
    const f = fixture({ nativeHeader: false });
    assert.equal(f.plugin.title, "Timezones");
    assert.equal(f.decorator, undefined);
    f.menu.onPress(context);
    f.field().onSubmit("paris");
    const dismissed = f.page();
    const stale = f.actions()[0];
    dismissed.options.onClose();
    stale.onPress();
    assert.equal(f.saves.length, 0);
    f.menu.onPress(context);
    f.field().onSubmit("paris");
    dismissed.options.onClose();
    f.actions()[0].onPress();
    assert.deepEqual(f.saves, [[prefix + home, [[user, "Europe/Paris"]]]]);
    assert.equal(f.updates, 0);

    const native = fixture({ nativeHeader: true, entries: [[prefix + home, [[user, "Europe/Paris"]]]] });
    assert.deepEqual(native.message("2026-04-04T10:00:00Z"), { text: "(12:00 CEST)" });
});

test("protects bounded and invalid stored maps without replacing them", () => {
    const bad = [[user, "Europe/Unknown"]];
    const full = Array.from({ length: 128 }, (_, index) => [String(1923456712300450000n + BigInt(index)), "Etc/UTC"]);
    for (const [record, notification] of [[bad, /Impossible de lire/], [full, /limite de 128/]]) {
        const f = fixture({ entries: [[prefix + home, record]] });
        f.menu.onPress(context);
        if (record === full) {
            f.field().onSubmit("Europe/Paris");
            f.actions()[0].onPress();
        }
        assert.match(f.toasts.at(-1), notification);
        assert.equal(f.saves.length, 0);
        assert.deepEqual(f.data.get(prefix + home), record);
    }
});

test("uses the full installed IANA catalog for old timestamps, future DST and registered aliases", () => {
    const provider = momentTimezone.tz;
    assert.ok(provider.names().length > 500);
    const f = fixture({ provider, entries: [[prefix + home, [[home, "US/Eastern"]]]] });
    f.menu.onPress(context);
    f.field().onSubmit("chatham");
    f.actions().find(action => action.label.startsWith("Pacific/Chatham")).onPress();
    assert.deepEqual(f.data.get(prefix + home), [[home, "US/Eastern"], [user, "Pacific/Chatham"]]);
    assert.deepEqual(f.message("2050-01-15T00:00:00Z"), { text: "(13:45 +1345)" });
    assert.deepEqual(f.message("2050-07-15T00:00:00Z"), { text: "(12:45 +1245)" });
    assert.deepEqual(f.message("2050-01-15T00:00:00Z", home), { text: "(19:00 EST)" });
    assert.deepEqual(f.message("2050-07-15T00:00:00Z", home), { text: "(20:00 EDT)" });

    f.menu.onPress(context);
    f.field().onSubmit("europe/paris");
    f.actions().find(action => action.label.startsWith("Europe/Paris")).onPress();
    assert.deepEqual(f.message("2015-03-29T00:59:00Z"), { text: "(01:59 CET)" });
    assert.deepEqual(f.message("2015-03-29T01:00:00Z"), { text: "(03:00 CEST)" });
});
