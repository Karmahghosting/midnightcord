/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerMessageFetchTimer } from "../message-fetch-timer.mts";

const account = "123456789012345679";
const secondAccount = "223456789012345679";
const channel = "123456789012345682";
const secondChannel = "123456789012345683";
const path = `/channels/${channel}/messages?limit=50`;
const secondPath = `/channels/${secondChannel}/messages?limit=50`;
const unavailable = "Aucune mesure réseau disponible pour ce salon.";

function fixture(defaults, { nativeButton = true, failRegistration = false } = {}) {
    let value = 1000;
    let schema, previousAccount, unload, requestHook, responseHook;
    let place = { currentUserId: account, channelId: channel };
    const settings = {}, events = [], toasts = [], buttons = [];
    const host = {
        platform: "windows",
        discord: {
            onRequest(filter, observe) {
                if (failRegistration) throw new Error("no request hook");
                requestHook = { filter, observe, removed: false };
                const hook = requestHook;
                events.push("start request");
                return () => { hook.removed = true; events.push("stop request"); };
            },
            onResponse(filter, observe) {
                responseHook = { filter, observe, removed: false };
                const hook = responseHook;
                events.push("start response");
                return () => { hook.removed = true; events.push("stop response"); };
            }
        },
        settings: { define(spec) {
            schema = spec;
            for (const [key, setting] of Object.entries(spec)) settings[key] = setting.default;
            return settings;
        } },
        ui: {
            currentPlace: () => place,
            toast: value => toasts.push(value),
            ...(nativeButton && { addComposerButton(options) {
                const shown = { ...options, removed: false };
                buttons.push(shown);
                return Object.assign(() => { shown.removed = true; }, {
                    update(change) { Object.assign(shown, change); }
                });
            } })
        },
        onAccountSwitch(handler) { previousAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    const timer = registerMessageFetchTimer(host, defaults, () => value);
    timer.refresh();
    return {
        events, buttons, toasts, settings,
        requestHook: () => requestHook,
        responseHook: () => responseHook,
        request(url = path, method = "GET") {
            assert.equal(requestHook.observe({ method, path: url,
                get headers() { assert.fail("request headers were read"); },
                get body() { assert.fail("request body was read"); } }), undefined);
        },
        respond(url = path, status = 200, method = "GET", transport = {}) {
            assert.equal(responseHook.observe({ method, path: url, status, ...transport, json() { assert.fail("response JSON was read"); },
                get headers() { assert.fail("response headers were read"); },
                get body() { assert.fail("response body was read"); } }), undefined);
        },
        show() { schema.messageFetchTimerShow.onPress(); return toasts.at(-1); },
        change(key, value) { settings[key] = value; schema[key].onChange?.(); },
        advance(ms) { value += ms; },
        move(channelId) { place = { ...place, channelId }; },
        moveAccount(currentUserId, notify = true) {
            place = { ...place, currentUserId };
            if (notify) previousAccount(currentUserId);
        },
        leave: unload
    };
}

test("is off by default and observes only history GETs, never reading or rewriting request and response data", () => {
    const f = fixture();
    assert.deepEqual(f.events, []);
    assert.deepEqual(f.buttons, []);
    f.change("messageFetchTimerEnabled", true);
    const expected = { method: "GET", pathPrefix: "/channels/", pathSuffix: "/messages" };
    assert.deepEqual(f.requestHook().filter, expected);
    assert.deepEqual(f.responseHook().filter, expected);
    assert.equal(f.buttons[0].tint, 0xff00d166);

    f.request(path, "POST");
    f.respond(path, 200);
    assert.equal(f.show(), unavailable);
    for (const other of [secondPath, "/channels/123/messages", `/channels/${channel}/messages/search`, `/channels/${channel}/messages\n`]) {
        f.request(other);
        f.advance(100);
        f.respond(other);
    }
    assert.equal(f.show(), unavailable);

    f.request();
    f.respond(`/channels/${channel}/messages?before=123456789012345688&limit=50`);
    f.respond(`/channels/${channel}/messages?opaque=not-history-pagination`);
    assert.equal(f.show(), unavailable);
    f.advance(137);
    f.respond();
    assert.equal(f.show(), "Réponse réseau des messages · 137 ms");
    f.advance(200);
    f.respond();
    assert.equal(f.show(), "Réponse réseau des messages · 137 ms");
    f.request();
    f.advance(201);
    f.respond(path, 429);
    assert.equal(f.show(), "Réponse réseau des messages · 137 ms");
});

test("ignores overlapping history requests, unknown responses and a different foreground channel", () => {
    const f = fixture({ enabled: true });
    const page = `/channels/${channel}/messages?before=123456789012345688&limit=50`;
    f.request();
    f.request(page);
    f.advance(64);
    f.respond(page);
    f.advance(17);
    f.respond();
    assert.equal(f.show(), unavailable);

    f.request();
    f.advance(50);
    f.move(secondChannel);
    f.respond();
    f.move(channel);
    assert.equal(f.show(), unavailable);

    f.request(secondPath);
    f.advance(51);
    f.move(secondChannel);
    f.respond(secondPath);
    assert.equal(f.show(), unavailable);

    f.request(path);
    f.request(secondPath);
    f.advance(70);
    f.respond(path);
    f.advance(10);
    f.respond(secondPath);
    assert.equal(f.show(), "Réponse réseau des messages · 80 ms");
    f.move(channel);
    assert.equal(f.show(), unavailable);
});

test("never presents a different account's measurement or revives an in-flight sample after switching back", () => {
    const f = fixture({ enabled: true });
    f.request();
    f.advance(50);
    f.respond();
    assert.match(f.show(), /50 ms/);
    f.moveAccount(secondAccount, false);
    assert.equal(f.show(), unavailable);
    f.moveAccount(account, false);
    f.request();
    f.advance(40);
    f.moveAccount(secondAccount);
    f.moveAccount(account);
    f.respond();
    assert.equal(f.show(), unavailable);

    f.request();
    f.advance(96);
    f.respond();
    const count = f.toasts.length;
    f.buttons[0].onPress({ currentUserId: account, channelId: secondChannel });
    f.buttons[0].onPress({ currentUserId: secondAccount, channelId: channel });
    assert.equal(f.toasts.length, count);
    f.buttons[0].onPress({ currentUserId: account, channelId: channel });
    assert.equal(f.toasts.at(-1), "Réponse réseau des messages · 96 ms");
    f.toasts.length = 0;
    f.buttons[0].onPress({ currentUserId: null, channelId: null });
    assert.equal(f.toasts.at(-1), "Réponse réseau des messages · 96 ms");
});

test("preserves the icon, colour and time unit preferences and cleans up observer lifetimes", () => {
    const f = fixture({ enabled: true, showIcon: false, showMs: false, iconColor: "#aF3" });
    assert.deepEqual(f.buttons, []);
    f.request();
    f.advance(480);
    f.respond();
    assert.match(f.show(), /< 1 s/);
    f.change("messageFetchTimerShowIcon", true);
    assert.equal(f.buttons[0].tint, 0xffaaff33);
    f.change("messageFetchTimerIconColor", "#123456");
    assert.equal(f.buttons[0].tint, 0xff123456);
    assert.deepEqual(f.events, ["start response", "start request"], "changing the tint keeps the existing observers");
    f.change("messageFetchTimerIconColor", "url(https://example.invalid)");
    assert.equal(f.buttons[0].tint, 0xff00d166);
    const oldRequest = f.requestHook();
    const oldResponse = f.responseHook();
    f.request();
    f.change("messageFetchTimerEnabled", false);
    assert.deepEqual(f.events, ["start response", "start request", "stop request", "stop response"]);
    assert.equal(f.buttons[0].removed, true);

    f.change("messageFetchTimerEnabled", true);
    oldRequest.observe({ method: "GET", path });
    oldResponse.observe({ method: "GET", path, status: 200 });
    assert.equal(f.show(), unavailable);
    f.request();
    f.advance(1750);
    f.respond();
    assert.match(f.show(), /2 s/);
    const count = f.toasts.length;
    f.buttons[0].onPress({ currentUserId: account, channelId: channel });
    assert.equal(f.toasts.length, count);

    f.leave();
    assert.equal(f.requestHook().removed, true);
    assert.equal(f.responseHook().removed, true);
    assert.equal(f.buttons.at(-1).removed, true);
});

test("supports a settings-only host and rolls back an incomplete hook registration", () => {
    assert.equal(registerMessageFetchTimer({ ui: {} }), undefined);
    const f = fixture({ enabled: true }, { nativeButton: false });
    f.request();
    f.advance(12);
    f.respond();
    assert.match(f.show(), /12 ms/);
    assert.deepEqual(f.buttons, []);

    const unsupported = fixture({ enabled: true }, { failRegistration: true });
    assert.equal(unsupported.responseHook().removed, true);
    assert.deepEqual(unsupported.events, ["start response", "stop response"]);
    assert.deepEqual(unsupported.buttons, []);
});

test("uses the native transport time and original status independently of earlier response hooks", () => {
    const f = fixture({ enabled: true });
    f.request();
    f.advance(500);
    f.respond(path, 500, "GET", { transportStatus: 200, transportDurationMs: 25.125 });
    assert.match(f.show(), /25 ms/);

    f.request();
    f.advance(610);
    f.respond(path, 200, "GET", { transportStatus: 500, transportDurationMs: 600 });
    assert.match(f.show(), /25 ms/);

    f.request();
    f.advance(700);
    f.respond(path, 200, "GET", { transportStatus: 200, transportDurationMs: -1 });
    assert.match(f.show(), /25 ms/);
});
