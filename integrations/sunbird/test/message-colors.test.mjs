/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerMessageColors } from "../message-colors.mts";

const messageId = "223456789012345678";
const channelId = "123456789012345678";

function fixture(defaults, { update = true } = {}) {
    let definitions;
    let accessory;
    let cleanup;
    let updates = 0;
    let removals = 0;
    const stored = {};
    const module = registerMessageColors({
        settings: {
            define(schema) {
                definitions = schema;
                for (const [key, spec] of Object.entries(schema)) stored[key] = spec.default;
                return stored;
            }
        },
        ui: {
            addMessageAccessory(spec) {
                assert.equal(accessory, undefined);
                accessory = spec;
                const remove = () => {
                    if (accessory === spec) accessory = undefined;
                    removals++;
                };
                return update ? Object.assign(remove, { update() { updates++; } }) : remove;
            }
        },
        onUnload(handler) { cleanup = handler; }
    }, defaults);
    const tool = {
        module,
        get accessory() { return accessory; },
        get updates() { return updates; },
        get removals() { return removals; },
        set(key, value) {
            stored[key] = value;
            definitions[key].onChange();
        },
        unload() { cleanup(); },
        render(content, overrides = {}) {
            return accessory.render({ messageId, channelId, message: { id: messageId, channel_id: channelId, content, ...overrides } });
        }
    };
    return tool;
}

test("the native accessory is opt-in and is removed on disable and unload", () => {
    assert.equal(registerMessageColors({ ui: {} }), undefined);
    assert.equal(registerMessageColors({ ui: { addMessageAccessory() {} } }), undefined);
    const tool = fixture();
    tool.module.refresh();
    assert.equal(tool.accessory, undefined);
    tool.set("messageColorsEnabled", true);
    assert.equal(tool.accessory.placement, "content");
    const { render } = tool.accessory;
    tool.set("messageColorsEnabled", false);
    assert.equal(tool.accessory, undefined);
    assert.equal(render({ messageId, channelId, message: { id: messageId, channel_id: channelId, content: "#369" } }), undefined);
    tool.set("messageColorsEnabled", true);
    tool.unload();
    tool.set("messageColorsEnabled", true);
    assert.equal(tool.accessory, undefined);
    assert.equal(tool.removals, 2);
});

test("shows the first valid color without tinting the author or original message", () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    assert.deepEqual(tool.render("Palette #39f et #112233"), { text: "◼ #39f", color: 0xff3399ff });
    tool.set("messageColorsEnableShortHexCodes", false);
    assert.equal(tool.updates, 1);
    assert.deepEqual(tool.render("Palette #39f et #112233"), { text: "◼ #112233", color: 0xff112233 });
    assert.equal(tool.render("#12345678 #abcefZ #12cd foo#feedca"), undefined);
});

test("supports RGB, RGBA and HSL with bounded channels and unsigned ARGB", () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    assert.deepEqual(tool.render("RGB(255, 0, 64)"), { text: "◼ RGB(255, 0, 64)", color: 0xffff0040 });
    assert.deepEqual(tool.render("rgba(10 20 30 / .5)"), { text: "◼ rgba(10 20 30 / .5)", color: 0x800a141e });
    assert.deepEqual(tool.render("rgba(10,20,30,0)"), { text: "◼ rgba(10,20,30,0) (transparent)" });
    assert.deepEqual(tool.render("hsl(480° 100% 50%)"), { text: "◼ hsl(480° 100% 50%)", color: 0xff00ff00 });
    assert.equal(tool.render("rgb(1000 0 0) rgba(1 2 3 / 2) hsl(120 101% 50%)"), undefined);
});

test("leaves code, URL fragments, nested Markdown links, and hidden spoilers unpreviewed", () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    const masked = [
        "`inline #00FF00`",
        "```js\n  const sample = '```';\n  '#AAAAAA';\n```",
        "[link #2700AA [inner]](https://example.test/a_(b)#DDAAAA)",
        "<https://example.test/#AC0000>",
        "https://example.test/#AA0000",
        "||hidden `inline` #BABABA||"
    ].join("\n");
    assert.equal(tool.render(masked), undefined);
    assert.deepEqual(tool.render(masked + "\n#456789"), { text: "◼ #456789", color: 0xff456789 });
    assert.equal(tool.render("||spoiler \\|| still hidden #100100"), undefined);
    assert.equal(tool.render("```text\n#123456"), undefined);
});

test("skips missing or mismatched cached messages and refreshes on hosts without update", () => {
    const tool = fixture({ enabled: true }, { update: false });
    tool.module.refresh();
    assert.equal(tool.accessory.render({ messageId, channelId }), undefined);
    assert.equal(tool.render("#39f", { id: "another" }), undefined);
    assert.equal(tool.render("#39f", { channel_id: "another" }), undefined);
    assert.equal(tool.render("#39f" + " ".repeat(8_000)), undefined);
    tool.set("messageColorsEnableShortHexCodes", false);
    assert.equal(tool.removals, 1);
    assert.equal(tool.render("#39f"), undefined);
});
