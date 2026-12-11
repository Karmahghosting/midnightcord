/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerDearrow } from "../dearrow.mts";

const userId = "111222333444555666";
const secondUser = "666555444333222111";
const messageId = "333444555666777888";
const firstVideo = "ExampleA_01";
const secondVideo = "ExampleB-02";

function embed(id, title = "Titre YouTube") {
    return {
        title, provider: { name: "YouTube" },
        video: { url: `https://www.youtube.com/embed/${id}?origin=omitted&autoplay=0` }
    };
}

function context(embeds, flags = 0) {
    return { currentUserId: userId, messageId, message: { id: messageId, flags, content: "Contenu privé", embeds } };
}

function fixture(defaults, configure = () => {}) {
    let action;
    let definition;
    let accountSwitch;
    let unload;
    let wasRemoved = false;
    const values = {};
    const calls = [];
    const pages = [];
    const host = {
        settings: {
            define(schema) {
                definition = schema;
                values.dearrowEnabled = schema.dearrowEnabled.default;
                return values;
            }
        },
        ui: {
            addMessageAction(options) {
                action = options;
                return () => { wasRemoved = true; };
            },
            openPage(options) {
                const page = { ...options, closed: false };
                pages.push(page);
                return { close() { page.closed = true; } };
            }
        },
        fetch(url) {
            return new Promise((resolve, reject) => {
                calls.push({
                    url, reject,
                    respond(status, text = "") { resolve({ ok: status >= 200 && status < 300, status, text: () => text }); }
                });
            });
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; }
    };
    configure(host);
    const module = registerDearrow(host, defaults);
    return {
        action, module, pages, calls,
        setEnabled(value) { values.dearrowEnabled = value; definition.dearrowEnabled.onChange(); },
        accountSwitch(id) { accountSwitch(id); },
        unload() { unload(); },
        get removed() { return wasRemoved; }
    };
}

test("sends only an explicitly selected YouTube ID and compares validated titles", async () => {
    const f = fixture();
    const message = context([embed(firstVideo, "Un titre original")]);
    assert.equal(f.action.visible(message), false);
    await f.action.onPress(message);
    assert.deepEqual(f.calls, []);

    f.setEnabled(true);
    assert.equal(f.action.visible(message), true);
    assert.deepEqual(f.calls, []);
    const result = f.action.onPress(message);
    assert.equal(f.calls[0].url, "https://sponsor.ajay.app/api/branding?videoID=ExampleA_01");
    f.calls[0].respond(200, JSON.stringify({ titles: [{ title: "De >bons exemples\u202e 👍", votes: 1 }] }));
    await result;
    assert.deepEqual(f.pages[0].sections, [
        { type: "text", title: "Titre original", text: "Un titre original" },
        { type: "text", title: "Titre communautaire", text: "De bons exemples  👍" }
    ]);
    f.unload();
    assert.equal(f.pages[0].closed, true);
    assert.equal(f.removed, true);
});

test("keeps unrelated and suppressed embeds out of the action and deduplicates choices", async () => {
    const f = fixture({ enabled: true });
    const invalid = embed(firstVideo);
    invalid.video.url = "https://www.youtube.com.different-host.com/embed/ExampleA_01";
    assert.equal(f.action.visible(context([invalid])), false);
    assert.equal(f.action.visible(context([embed(firstVideo)], 4)), false);
    assert.equal(f.action.visible({ ...context([embed(firstVideo)]), currentUserId: null }), false);
    assert.equal(fixture({ enabled: true, replaceElements: 2 }).action.visible(context([embed(firstVideo)])), false);

    await f.action.onPress(context([embed(firstVideo), embed(firstVideo), embed(secondVideo), invalid]));
    assert.equal(f.pages[0].sections.length, 2);
    assert.deepEqual(f.calls, []);
    f.pages[0].sections[1].buttons[0].onPress();
    assert.equal(f.calls[0].url, "https://sponsor.ajay.app/api/branding?videoID=ExampleB-02");
    f.calls[0].respond(200, JSON.stringify({ titles: [{ title: "Non retenu", votes: -1 }] }));
    await setImmediate();
    assert.equal(f.pages[0].closed, true);
    assert.match(f.pages[1].sections[1].text, /ne propose pas encore/u);
});

test("drops in-flight results across account changes or disable and shows a generic provider error", async () => {
    const f = fixture({ enabled: true });
    const first = context([embed(firstVideo)]);
    const old = f.action.onPress(first);
    await f.action.onPress(first);
    assert.equal(f.calls.length, 1);
    f.accountSwitch(secondUser);
    f.calls[0].respond(200, JSON.stringify({ titles: [{ title: "Titre du compte précédent", votes: 1 }] }));
    await old;
    assert.equal(f.action.visible(first), false);
    assert.deepEqual(f.pages, []);

    const other = { ...first, currentUserId: secondUser };
    const broken = f.action.onPress(other);
    f.calls[1].respond(200, "x".repeat(65_537) + " fixture privée");
    await broken;
    assert.deepEqual(f.pages[0].sections[1], {
        type: "text", title: "Titre communautaire", text: "Le service DeArrow est momentanément indisponible."
    });

    const inFlight = f.action.onPress(other);
    f.setEnabled(false);
    f.calls[2].reject(new Error("erreur privée"));
    await inFlight;
    assert.equal(f.pages.length, 1);
    assert.equal(f.pages[0].closed, true);
});
