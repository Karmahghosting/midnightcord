/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerBetterSessions } from "../better-sessions.mts";

const account = "123456789012345678";
const other = "223456789012345678";
const time = "2026-12-12T10:00:00.000Z";
const row = (id, os = "Windows") => ({
    id_hash: id, ignored_secret: "excluded-fixture-field",
    approx_last_used_time: time, client_info: { os, platform: "Discord", location: "Paris" }
});
const response = (...rows) => ({ status: 200, ok: true, text: () => JSON.stringify({ user_sessions: rows }) });
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(defaults = { enabled: true }, capabilities = {}, discordCapabilities = {}) {
    let owner = account;
    let clock = Date.parse(time);
    let accountSwitch;
    let unload;
    let schema;
    let send = async () => response(row("fixture-device-hash"));
    const values = {};
    const stored = new Map(), requests = [], writes = [], pages = [], notifications = [], notices = [], waits = [];
    const host = {
        settings: { define(spec) {
            schema = spec;
            for (const [key, field] of Object.entries(spec)) if ("default" in field) values[key] = field.default;
            return values;
        } },
        discord: {
            async getForForeground(...args) { requests.push(args); return send(...args); },
            ...discordCapabilities
        },
        storage: {
            get(key) { return stored.get(key); },
            set(key, data) { writes.push([key, data]); stored.set(key, data); }
        },
        ui: {
            supportsRevocablePageOnClose: true,
            supportsRevocablePageInput: true,
            currentPlace() { return { currentUserId: owner }; },
            toast(text) { notices.push(text); },
            openRevocablePage(options) {
                const page = { options, revoked: false };
                pages.push(page);
                return { revoke() { if (!page.revoked) { page.revoked = true; options.onClose(); } } };
            },
            notify(options) {
                const banner = { options, closed: false };
                notifications.push(banner);
                return () => { banner.closed = true; };
            },
            ...capabilities
        },
        sleep(duration) {
            const { promise, resolve } = Promise.withResolvers();
            waits.push({ duration, resolve });
            return promise;
        },
        onAccountSwitch(change) { accountSwitch = change; },
        onUnload(cleanup) { unload = cleanup; }
    };
    const module = registerBetterSessions(host, defaults, () => clock);
    function press(label, page = pages.at(-1)) {
        const button = page.options.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
        assert.ok(button, label);
        button.onPress();
    }
    return {
        module, values, stored, requests, writes, pages, notifications, notices, waits, press,
        contents() { return JSON.stringify(pages.at(-1)?.options.sections); },
        open() { schema.betterSessionsOpen.onPress(); },
        update(key, value) { values[key] = value; schema[key].onChange(); },
        respond(fn) { send = fn; },
        switchTo(value) { owner = value; accountSwitch(value); },
        unload() { unload(); },
        advance(duration) { clock += duration; waits.shift()?.resolve(); }
    };
}

test("a native settings action reads only the verified account's device list and stores only pseudonyms", async () => {
    const f = fixture({ enabled: true });
    f.module.refresh();
    assert.deepEqual(f.requests, []);
    f.open();
    await flush();
    assert.deepEqual(f.requests, [[account, "/auth/sessions"]]);
    assert.match(f.contents(), /Windows · Discord/);
    assert.match(f.contents(), /Paris/);
    assert.match(f.contents(), /Dernière utilisation estimée/);
    assert.doesNotMatch(f.contents(), /fixture-device-hash|excluded-fixture-field/);
    assert.doesNotMatch(JSON.stringify(f.writes), /fixture-device-hash|excluded-fixture-field|Paris|Windows/);
    assert.equal(f.notifications.length, 0);
});

test("registers BetterSessions only when an SDK route check supports the session list", async t => {
    for (const [label, check] of [
        ["denied", () => false],
        ["failed", () => { throw new Error("route probe failed"); }]
    ]) await t.test(label, () => {
        const checked = [];
        const f = fixture({ enabled: true, backgroundCheck: true }, {}, {
            canReadForForeground(path) { checked.push(path); return check(); }
        });
        assert.deepEqual(checked, ["/auth/sessions"]);
        assert.equal(f.module, undefined);
        assert.deepEqual(f.values, {});
        assert.deepEqual(f.requests, []);
        assert.deepEqual(f.waits, []);
    });

    await t.test("allowed", async () => {
        const f = fixture({ enabled: true }, {}, {
            canReadForForeground(path) { return path === "/auth/sessions"; }
        });
        assert.ok(f.module);
        assert.deepEqual(f.requests, []);
        f.open();
        await flush();
        assert.deepEqual(f.requests, [[account, "/auth/sessions"]]);
    });
});

test("names devices locally, rejects a closed editor callback and restores the name when returning", async () => {
    const f = fixture();
    f.open();
    await flush();
    f.press("Renommer");
    const editor = f.pages.at(-1);
    const input = editor.options.sections.find(section => section.type === "input");
    input.onSubmit("PC portable");
    await flush();
    assert.match(f.contents(), /PC portable/);
    assert.equal(editor.revoked, true);
    input.onSubmit("Écriture hors contexte");
    await flush();
    assert.doesNotMatch(JSON.stringify(f.writes), /Écriture hors contexte/);
    assert.match(JSON.stringify(f.writes), /PC portable/);

    const list = f.pages.at(-1);
    list.options.onClose();
    f.press("Actualiser", list);
    assert.equal(f.requests.length, 1);
    f.open();
    await flush();
    assert.match(f.contents(), /PC portable/);
    assert.deepEqual(f.requests, [[account, "/auth/sessions"], [account, "/auth/sessions"]]);
});

test("never presents or stores a delayed device response after an account switch, even when the account returns", async () => {
    const f = fixture();
    const first = Promise.withResolvers();
    let calls = 0;
    f.respond(async () => ++calls === 1 ? first.promise : response(row("ready-device", "Linux")));
    f.open();
    await flush();
    const waiting = f.pages.at(-1);
    f.switchTo(other);
    assert.equal(waiting.revoked, true);
    f.switchTo(account);
    f.open();
    await flush();
    first.resolve(response(row("outdated-device", "Appareil hors contexte")));
    await flush();
    assert.match(f.contents(), /Linux/);
    assert.doesNotMatch(f.contents(), /Appareil hors contexte/);
    assert.equal(f.writes.length, 1);
});

test("the optional monitor records a baseline, detects a new device and stops after disabling", async () => {
    const f = fixture({ enabled: true, backgroundCheck: true, checkInterval: 5 });
    let calls = 0;
    f.respond(async () => ++calls === 1
        ? response(row("first-device"))
        : response(row("first-device"), row("second-device", "Linux")));
    f.module.refresh();
    await flush();
    assert.equal(f.requests.length, 1);
    assert.equal(f.notifications.length, 0);
    f.advance(5 * 60_000);
    await flush();
    assert.equal(f.requests.length, 2);
    assert.equal(f.notifications.length, 1);
    assert.doesNotMatch(JSON.stringify(f.notifications[0].options), /Linux|second-device|Paris/);
    f.notifications[0].options.onPress();
    await flush();
    assert.match(f.contents(), /Nouvelle session/);
    f.press("Marquer comme vues");
    await flush();
    assert.doesNotMatch(f.contents(), /Nouvelle session/);

    f.update("betterSessionsEnabled", false);
    assert.equal(f.notifications[0].closed, true);
    assert.equal(f.pages.at(-1).revoked, true);
    const before = f.requests.length;
    f.advance(60 * 60_000);
    await flush();
    assert.equal(f.requests.length, before);
});

test("a rate limit suppresses retries until Discord's cooldown expires", async () => {
    const f = fixture();
    let calls = 0;
    f.respond(async () => ++calls === 1
        ? { status: 429, ok: false, text: () => "{\"retry_after\":120}" }
        : response(row("retry-device")));
    f.open();
    await flush();
    assert.match(f.contents(), /limite temporairement/);
    f.press("Actualiser");
    await flush();
    assert.equal(f.requests.length, 1);
    f.advance(120 * 1000);
    f.press("Actualiser");
    await flush();
    assert.equal(f.requests.length, 2);
    assert.match(f.contents(), /Windows/);
});

test("keeps the account and page checks when opening settings without native rename input", async () => {
    const f = fixture({ enabled: false }, { supportsRevocablePageInput: undefined });
    f.open();
    assert.equal(f.requests.length, 0);
    assert.match(f.notices.at(-1), /Active BetterSessions/);
    f.update("betterSessionsEnabled", true);
    f.open();
    await flush();
    assert.equal(f.requests.length, 1);
    assert.doesNotMatch(f.contents(), /Renommer/);
    f.unload();
    assert.equal(f.pages.at(-1).revoked, true);
});
