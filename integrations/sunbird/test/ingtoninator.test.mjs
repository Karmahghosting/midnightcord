/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerIngtoninator } from "../ingtoninator.mts";

function fixture(defaults, random = () => 0) {
    let definitions;
    let button;
    let cleanup;
    const stored = {};
    const tool = registerIngtoninator({
        settings: {
            define(schema) {
                definitions = schema;
                for (const [key, spec] of Object.entries(schema)) stored[key] = spec.default;
                return stored;
            }
        },
        ui: {
            addComposerButton(options) {
                assert.equal(button, undefined);
                button = options;
                return Object.assign(() => { button = undefined; }, {
                    update(patch) { Object.assign(options, patch); }
                });
            }
        },
        onUnload(handler) { cleanup = handler; }
    }, defaults, random);
    return {
        ...tool, stored,
        get button() { return button; },
        set(key, value) {
            stored[key] = value;
            definitions[key].onChange();
        },
        unload() { cleanup(); }
    };
}

test("the addon is opt-in and its optional composer button updates the persisted mode", () => {
    const tool = fixture();
    tool.refresh();
    assert.equal(tool.button, undefined);
    assert.equal(tool.transform("train"), "train");
    tool.set("ingtoninatorEnabled", true);
    assert.equal(tool.transform("train"), "traington");
    assert.match(tool.button.label, /pause/);
    tool.button.onPress();
    assert.equal(tool.stored.ingtoninatorMode, "paused");
    assert.match(tool.button.label, /^Reprendre/);
    assert.equal(tool.transform("train"), "train");
    tool.button.onPress();
    assert.equal(tool.stored.ingtoninatorMode, "active");
    tool.set("ingtoninatorShowIcon", false);
    assert.equal(tool.button, undefined);
    assert.equal(tool.transform("train"), "traington");
    tool.unload();
    assert.equal(tool.transform("train"), "train");
});

test("keeps classic case and partial suffixes with exactly one eligible choice", () => {
    const tool = fixture({ enabled: true, showIcon: false }, () => 0.99);
    tool.refresh();
    assert.equal(tool.button, undefined);
    assert.equal(tool.transform("i menu train WORKING"), "i menu train WORKINGTON");
    assert.equal(tool.transform("already WASHINGTON"), "already WASHINGTON");
    assert.equal(tool.transform("bonjour Chat"), "bonjour Chatington");
    assert.equal(tool.transform("I a menu"), "I a menu");
    assert.equal(fixture({ enabled: true, isEnabled: false }).transform("chat"), "chat");
});

test("preserves links, labels, mentions, emoji identifiers and fenced or inline code", () => {
    const tool = fixture({ enabled: true });
    const protectedText = [
        "https://example.test/wordington",
        "[caption](https://example.test/)",
        "person@example.test",
        "@someone <#123456789012345678> :sparkle: <:wave:123456789012345678>",
        "`inlineword`",
        "```text\nblockword\n```"
    ].join(" ");
    const beforeFence = protectedText.replace(" ```text", "\n```text");
    assert.equal(tool.transform(beforeFence + "\nchat"), beforeFence + "\nchatington");
    assert.equal(tool.transform("012 foo123 code_name https://example.test/word"), "012 foo123 code_name https://example.test/word");
});

test("keeps overlong messages and the existing draft character bracket", () => {
    const tool = fixture({ enabled: true });
    const standard = "chat " + " ".repeat(1_995);
    const extended = "chat " + " ".repeat(3_995);
    assert.equal(tool.transform(standard), standard);
    assert.equal(tool.transform(extended), extended);
    assert.equal(tool.transform(extended + "x"), extended + "x");
});
