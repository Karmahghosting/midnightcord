/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerShikiCodeblocks } from "../shiki-codeblocks.mts";

const messageId = "123456789012345678";
const firstAccount = "234567890123456789";
const secondAccount = "345678901234567890";
const channelId = "456789012345678901";
const secondChannel = "567890123456789012";
const guildId = "678901234567890123";
const fence = "`".repeat(3);

function context(content, currentUserId = firstAccount) {
    return { messageId, currentUserId, channelId, guildId, message: { id: messageId, channel_id: channelId, guild_id: guildId, content } };
}

function fixture({ enabled = true, unindent = false, scoped = true, choose = () => -1, show = () => -1 } = {}) {
    let action, switchAccount, unload, setting;
    let place = { currentUserId: firstAccount, guildId, channelId };
    let removed = 0;
    const settings = { shikiCodeblocksEnabled: false };
    const choices = [];
    const sheets = [];
    const copied = [];
    const module = registerShikiCodeblocks({
        settings: {
            define({ shikiCodeblocksEnabled }) {
                setting = shikiCodeblocksEnabled;
                settings.shikiCodeblocksEnabled = setting.default;
                return settings;
            }
        },
        ui: {
            ...(scoped && { currentPlace: () => place }),
            addMessageAction(options) {
                action = options;
                return () => { removed++; };
            },
            async choose(options) { choices.push(options); return choose(); },
            async showSheet(options) { sheets.push(options); return show(); },
            copy(text) { copied.push(text); }
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled }, () => unindent);
    return {
        module, action, setting, choices, sheets, copied, switchAccount, unload,
        removed: () => removed,
        setPlace(value) { place = { ...place, ...value }; },
        setUnindent(value) { unindent = value; },
        toggle(value) { settings.shikiCodeblocksEnabled = value; setting.onChange(value); },
        async press(message) { action.onPress(message); await setImmediate(); }
    };
}

test("provides an opt-in action for complete cached fenced code", async () => {
    assert.equal(registerShikiCodeblocks({ ui: {}, settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture({ enabled: false });
    const message = context(`${fence}js\nconst x = 1;\n${fence}`);
    assert.equal(view.module.title, "Blocs de code");
    assert.equal(view.setting.default, false);
    assert.equal(view.action.visible(message), false);
    await view.press(message);
    assert.deepEqual(view.sheets, []);
    view.toggle(true);
    assert.equal(view.action.visible(message), true);
    await view.press(message);
    assert.deepEqual(view.sheets, [
        { title: "Bloc de code · js", text: "const x = 1;\n", monospace: true, highlight: true, options: ["Copier le code"] }
    ]);
    assert.deepEqual(view.copied, []);
});

test("selects just the chosen block and copies its exact original whitespace on request", async () => {
    const view = fixture({ choose: () => 1, show: () => 0 });
    const opening = fence + "`";
    const source = `  block;\r\n${fence}\r\n  end; \r\n`;
    const message = context(`before\r\n${fence}ts\r\nfirst\r\n${fence}\r\n${opening}c++\r\n${source}${opening}\r\nafter`);
    await view.press(message);
    assert.deepEqual(view.choices[0].options, ["Bloc 1 · ts", "Bloc 2 · c++"]);
    assert.equal(view.sheets[0].title, "Bloc de code · c++");
    assert.deepEqual(view.copied, [source]);
});

test("ignores inline, unterminated, empty, oversized and mismatched message data", async () => {
    const view = fixture();
    const invalid = [
        context("texte `code`"),
        context(`${fence}js\ncode`),
        context(`${fence}\n \n${fence}`),
        context(`${fence}\n${"a".repeat(8_001)}\n${fence}`),
        context("a".repeat(32_001)),
        { ...context(`${fence}\na\n${fence}`), messageId: firstAccount },
        { messageId }
    ];
    for (const message of invalid) {
        assert.equal(view.action.visible(message), false);
        await view.press(message);
    }
    assert.deepEqual(view.choices, []);
    assert.deepEqual(view.sheets, []);
    assert.deepEqual(view.copied, []);
});

test("blocks account changes, unloads and disable-reenable from applying a stale copy", async () => {
    for (const end of [
        view => view.switchAccount(secondAccount),
        view => view.unload(),
        view => { view.toggle(false); view.toggle(true); }
    ]) {
        let resume;
        const view = fixture({ show: () => new Promise(resolve => { resume = resolve; }) });
        const message = context(`${fence}\nexemple\n${fence}`);
        const pending = view.press(message);
        assert.equal(view.sheets.length, 1);
        end(view);
        resume(0);
        await pending;
        assert.deepEqual(view.copied, []);
    }
    const view = fixture();
    view.unload();
    view.unload();
    assert.equal(view.removed(), 1);
});

test("uses the current Unindent setting to preview and copy received code while offering original bytes", async () => {
    const source = "\tif (x) {\r\n\t\treturn x || y;\r\n\t}\r\n";
    const expected = "if (x) {\r\n    return x || y;\r\n}\r\n";
    const message = context(fence + "js\r\n" + source + fence);
    let choice = 0;
    const view = fixture({ show: () => choice });
    assert.equal(view.action.visible(message), true);
    await view.press(message);
    view.setUnindent(true);
    await view.press(message);
    choice = 1;
    await view.press(message);
    assert.deepEqual(view.sheets.map(({ text }) => text), [source, expected, expected]);
    assert.deepEqual(view.sheets.map(({ options }) => options), [
        ["Copier le code"],
        ["Copier le code désindenté", "Copier le code original"],
        ["Copier le code désindenté", "Copier le code original"]
    ]);
    assert.deepEqual(view.copied, [source, expected, source]);
    const oldHost = fixture({ unindent: true, scoped: false, show: () => 0 });
    await oldHost.press(message);
    assert.deepEqual(oldHost.copied, [source]);
});

test("rechecks the foreground, content and Unindent toggle before copying from a pending preview", async () => {
    for (const change of [
        view => view.setPlace({ channelId: secondChannel }),
        view => view.setPlace({ currentUserId: secondAccount }),
        view => view.setPlace({ guildId: null }),
        view => view.setUnindent(false),
        (_, message) => { message.message.content = "edited message"; }
    ]) {
        let resume;
        const view = fixture({ unindent: true, show: () => new Promise(resolve => { resume = resolve; }) });
        const message = context(fence + "\n  code\n" + fence);
        const pending = view.press(message);
        assert.equal(view.sheets[0].text, "code\n");
        change(view, message);
        resume(0);
        await pending;
        assert.deepEqual(view.copied, []);
    }
});

test("ignores hidden messages and a forged channel before opening the sheet", async () => {
    const view = fixture({ unindent: true });
    const text = fence + "\n  code\n" + fence;
    for (const overrides of [{ flags: 1 << 6 }, { deleted: true }, { channel_id: secondChannel }]) {
        const message = context(text);
        Object.assign(message.message, overrides);
        assert.equal(view.action.visible(message), false);
        await view.press(message);
    }
    assert.deepEqual(view.sheets, []);
});
