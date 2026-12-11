/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerRevealAllSpoilers } from "../reveal-all-spoilers.mts";

const messageId = "1290070000000000001";
const accountId = "1290070000000000002";
const nextAccountId = "1290070000000000003";
const tick = "`";
const fence = tick.repeat(3);

function context(content, currentUserId = accountId) {
    return { messageId, currentUserId, message: { id: messageId, content } };
}

function fixture(enabled) {
    let action;
    let removeCount = 0;
    let accountSwitch;
    let unload;
    let option;
    const settings = { revealAllSpoilersEnabled: false };
    const pages = [];
    const module = registerRevealAllSpoilers({
        settings: {
            define({ revealAllSpoilersEnabled }) {
                option = revealAllSpoilersEnabled;
                settings.revealAllSpoilersEnabled = option.default;
                return settings;
            }
        },
        ui: {
            addMessageAction(registered) {
                action = registered;
                return () => { removeCount++; };
            },
            openPage(options) {
                const page = { options, closed: false, close() { this.closed = true; } };
                pages.push(page);
                return page;
            }
        },
        onUnload(callback) { unload = callback; },
        onAccountSwitch(callback) { accountSwitch = callback; }
    }, { enabled });
    return {
        module, action, accountSwitch, unload, pages,
        get removeCount() { return removeCount; },
        enable(value) {
            settings.revealAllSpoilersEnabled = value;
            option.onChange(value);
        }
    };
}

test("reveals all text spoilers only after the user selects the message action", () => {
    assert.equal(registerRevealAllSpoilers({ ui: {} }), undefined);
    const tool = fixture();
    assert.equal(tool.module.title, "Afficher les spoilers");
    const content = context("Texte visible ||premier|| suivi de ||second\navec émoji 🥐||.");
    assert.equal(tool.action.visible(content), false);
    tool.action.onPress(content);
    tool.enable(true);
    assert.equal(tool.action.visible(content), true);
    assert.deepEqual(tool.pages, []);
    tool.action.onPress(content);
    assert.deepEqual(tool.pages[0].options, {
        title: "Spoilers du message",
        sections: [{ type: "text", text: "premier\n\nsecond\navec émoji 🥐" }]
    });
});

test("ignores escaped, unfinished and code delimiters while keeping inline code in real spoilers", () => {
    const tool = fixture(true);
    const escaped = "\\||texte visible";
    const fenced = [fence + "md", "||visible dans le code||", fence].join("\n");
    const inline = tick + "||visible dans le code||" + tick;
    for (const content of [escaped, fenced, inline, "texte ||sans fin", "|||| ||   ||", fence + "\n||code ouvert||"]) {
        assert.equal(tool.action.visible(context(content)), false);
        tool.action.onPress(context(content));
    }
    assert.deepEqual(tool.pages, []);
    const literalPipes = tick + "a || b" + tick;
    const message = context([fenced, escaped, "||caché avec " + literalPipes + "|| ||adjacent||||encore||"].join("\n"));
    tool.action.onPress(message);
    assert.equal(tool.pages[0].options.sections[0].text, "caché avec " + literalPipes + "\n\nadjacent\n\nencore");
});

test("keeps context and page lifecycle tied to the selected account and registered action", () => {
    const tool = fixture(true);
    const content = context("||spoiler||");
    for (const invalid of [
        context("||" + "a".repeat(4_000) + "||"),
        context("||token nul\u0000||"),
        context("||hors compte||", null),
        { ...content, messageId: nextAccountId }
    ]) {
        assert.equal(tool.action.visible(invalid), false);
        tool.action.onPress(invalid);
    }
    assert.deepEqual(tool.pages, []);
    tool.action.onPress(content);
    tool.accountSwitch(nextAccountId);
    assert.equal(tool.pages[0].closed, true);
    tool.action.onPress(content);
    assert.equal(tool.pages.length, 1);
    const next = context("||autre spoiler||", nextAccountId);
    tool.action.onPress(next);
    tool.enable(false);
    assert.equal(tool.pages[1].closed, true);
    tool.enable(true);
    tool.action.onPress(next);
    tool.unload();
    assert.equal(tool.pages[2].closed, true);
    assert.equal(tool.removeCount, 1);
    assert.equal(tool.action.visible(next), false);
});
