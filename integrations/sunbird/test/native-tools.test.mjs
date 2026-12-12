/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerMessageLatency } from "../message-latency.mts";
import { registerQuickCss } from "../quick-css.mts";
import { registerSendTimestamps } from "../send-timestamps.mts";

function preferences() {
    const values = {};
    let schema;
    return {
        settings: {
            define(definitions) {
                schema = definitions;
                for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
                return values;
            }
        },
        set(key, value) {
            values[key] = value;
            schema[key]?.onChange?.(value);
        }
    };
}

test("the timestamp shortcuts and local picker validate dates and preserve fenced code", () => {
    const prefs = preferences();
    const copied = [];
    let command;
    const date = new Date(2026, 11, 11, 15, 30, 30);
    const tool = registerSendTimestamps({
        settings: prefs.settings,
        commands: { register(value) { command = value; } },
        ui: { copy(value) { copied.push(value); } }
    }, {}, () => date);

    assert.equal(tool.transform("Vers `16:00`"), "Vers `16:00`");
    prefs.set("sendTimestampsEnabled", true);
    const inHour = Math.floor(new Date(2026, 11, 11, 16, 0).getTime() / 1000);
    const nextMorning = Math.floor(new Date(2026, 11, 12, 9, 0).getTime() / 1000);
    assert.equal(tool.transform("Vers `16:00` ou `9:00 AM`"), `Vers <t:${inHour}:t> ou <t:${nextMorning}:t>`);
    assert.equal(tool.transform("```\n`16:00`\n```"), "```\n`16:00`\n```");
    assert.equal(tool.transform("`22:99`"), "`22:99`");

    const replies = [];
    const run = options => command.execute("", { currentUserId: null, channelId: "123456789012345678", options,
        reply(message) { replies.push(message); } });
    assert.deepEqual(command.options.map(({ type }) => type), ["text", "text"]);
    run({ date: "2026-02-31 16:00", format: "R" });
    run({ date: "2026-12-11 16:00", format: "unknown" });
    assert.deepEqual(copied, []);
    assert.equal(run({ date: "2026-12-11 16:00", format: "R" }), undefined, "the timestamp must be copied locally");
    assert.deepEqual(copied, [`<t:${inHour}:R>`]);
    assert.equal(replies.at(-1), "Horodatage Discord copié.");
});

test("message latency needs a valid cached nonce and honors live display settings", () => {
    const prefs = preferences();
    let accessory;
    let refreshes = 0;
    registerMessageLatency({
        settings: prefs.settings,
        ui: { addMessageAccessory(options) { accessory = options; return { update() { refreshes++; } }; } }
    });
    const snowflake = time => (BigInt(time) << 22n).toString();
    const nonce = snowflake(375_000_000_000);
    const message = { id: snowflake(375_000_002_450), nonce, author: { id: nonce } };
    assert.equal(accessory.placement, "header");
    assert.equal(accessory.render({ message }), undefined);
    prefs.set("messageLatencyEnabled", true);
    assert.match(accessory.render({ message }), /2 s$/);
    prefs.set("messageLatencyShowMillis", true);
    assert.match(accessory.render({ message }), /2\.45 s$/);
    prefs.set("messageLatencyIgnoreSelf", true);
    assert.equal(accessory.render({ message, currentUserId: nonce }), undefined);
    assert.equal(accessory.render({ message: { ...message, nonce: "42" } }), undefined);
    assert.equal(accessory.render({ message: { ...message, author: { bot: true } } }), undefined);
    assert.equal(refreshes, 3);
});

test("a local QuickCSS file waits for approval and cannot apply after an account switch", async () => {
    let css = ".before {}";
    let choose;
    let switchAccount;
    let command;
    const replies = [];
    const module = registerQuickCss({
        themes: {
            supported: () => true,
            quickCss: () => css,
            setQuickCss(value, expected) {
                if (css !== expected) return false;
                css = value;
                return true;
            },
            setCss() { assert.fail("Editing QuickCSS must never replace the base theme"); }
        },
        commands: { register(entry) { command = entry; } },
        ui: { copy() {}, showSheet: () => new Promise(resolve => { choose = resolve; }) },
        onAccountSwitch(handler) { switchAccount = handler; }
    });
    assert.equal(module.title, "QuickCSS");
    const context = {
        options: { fichier: { filename: "fixture.css", data: new TextEncoder().encode(".after {}") } },
        reply(value) { replies.push(value); }
    };
    const stale = command.execute("", context);
    await Promise.resolve();
    assert.equal(css, ".before {}");
    switchAccount();
    choose(0);
    await stale;
    assert.equal(css, ".before {}");
    const approved = command.execute("", context);
    await Promise.resolve();
    choose(0);
    await approved;
    assert.equal(css, ".after {}");
    const racing = command.execute("", context);
    await Promise.resolve();
    css = ".user-edit {}";
    choose(0);
    await racing;
    assert.equal(css, ".user-edit {}");
    assert.match(replies.at(-1), /QuickCSS a changé/);
    context.options.fichier.data = new Uint8Array();
    const clear = command.execute("", context);
    await Promise.resolve();
    choose(0);
    await clear;
    assert.equal(css, "");
    assert.match(replies.at(-1), /QuickCSS effacé/);
});

test("the native QuickCSS picker stays local, wipes its bytes, and protects a competing stylesheet", async () => {
    const owner = "123456789012345678";
    let css = ".before {}";
    let account = owner;
    let button, chooser, confirmation;
    let opened = 0;
    const notices = [], applied = [];
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const utf8 = text => new TextEncoder().encode(text);
    const tools = registerQuickCss({
        themes: {
            supported: () => true,
            quickCss: () => css,
            setQuickCss(value, expected) {
                applied.push([value, expected]);
                if (css !== expected) return false;
                css = value;
                return true;
            }
        },
        settings: { define(schema) { button = schema.quickCssImport; } },
        ui: {
            currentPlace: () => ({ currentUserId: account }),
            chooseLocalFile(options) {
                opened++;
                assert.deepEqual(options, { maxBytes: 256 * 1024 });
                const pending = Promise.withResolvers();
                chooser = pending.resolve;
                return pending.promise;
            },
            showSheet(options) {
                const pending = Promise.withResolvers();
                confirmation = { options, resolve: pending.resolve };
                return pending.promise;
            },
            copy() {},
            toast: value => notices.push(value)
        },
        onAccountSwitch() {},
        onUnload() {}
    });
    assert.equal(button.title, "Importer une feuille QuickCSS");
    button.onPress();
    tools.buttons.find(action => action.label === button.title).onPress();
    assert.equal(opened, 1);
    css = ".concurrent {}";
    const original = utf8("\uFEFF.after {}");
    chooser(original);
    await tick();
    assert.ok(original.every(byte => byte === 0));
    assert.deepEqual(confirmation.options.options, ["Appliquer", "Annuler"]);
    assert.equal(css, ".concurrent {}");
    confirmation.resolve(0);
    await tick();
    assert.deepEqual(applied, [[".after {}", ".before {}"]]);
    assert.match(notices.at(-1), /QuickCSS a changé/);

    confirmation = undefined;
    button.onPress();
    account = "223456789012345678";
    const stale = utf8(".hidden {}");
    chooser(stale);
    await tick();
    assert.ok(stale.every(byte => byte === 0));
    assert.equal(confirmation, undefined);
    assert.equal(applied.length, 1);
    account = owner;

    button.onPress();
    chooser(null);
    await tick();
    assert.equal(confirmation, undefined);

    button.onPress();
    const invalid = Uint8Array.of(0xff);
    chooser(invalid);
    await tick();
    assert.ok(invalid.every(byte => byte === 0));
    assert.equal(confirmation, undefined);
    assert.match(notices.at(-1), /UTF-8/);

    button.onPress();
    chooser(utf8(""));
    await tick();
    assert.deepEqual(confirmation.options.options, ["Effacer le QuickCSS", "Annuler"]);
    confirmation.resolve(0);
    await tick();
    assert.equal(css, "");
    assert.match(notices.at(-1), /QuickCSS effacé/);
});

test("the public theme API without a persisted setter offers only the copy action", () => {
    let copied;
    const module = registerQuickCss({
        themes: {
            supported: () => true, quickCss: () => ":root {}",
            setCss() { assert.fail("The old inline setter must not be used"); }
        },
        commands: { register() { assert.fail("A restore command must not appear without a persisted setter"); } },
        ui: { copy(value) { copied = value; } }
    });
    module.buttons[0].onPress();
    assert.equal(copied, ":root {}");
});
