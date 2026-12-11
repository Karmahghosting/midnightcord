/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerMarkdownTables } from "../markdown-tables.mts";

const table = "| A | B | C |\n| :--- | :---: | ---: |\n| x | 22 | 1 |\n| zz | z | 10 |";
const messageId = "223456789012345678";
const channelId = "123456789012345678";
const accountId = "323456789012345678";
const nextAccount = "423456789012345678";

function context(content, overrides = {}) {
    return { messageId, channelId, currentUserId: accountId, message: { id: messageId, channel_id: channelId, content, ...overrides } };
}

function fixture(defaults, choices = []) {
    const stored = {};
    const sheets = [];
    let definitions;
    let action;
    let cleanup;
    let accountSwitch;
    let registrations = 0;
    const module = registerMarkdownTables({
        settings: {
            define(schema) {
                definitions = schema;
                for (const [key, spec] of Object.entries(schema)) stored[key] = spec.default;
                return stored;
            }
        },
        ui: {
            addMessageAction(menu) {
                assert.equal(action, undefined);
                action = menu;
                registrations++;
                return () => { action = undefined; };
            },
            showSheet(options) {
                sheets.push(options);
                return Promise.resolve(choices.length ? choices.shift() : -1);
            }
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { cleanup = handler; }
    }, defaults);
    return {
        module, sheets,
        get action() { return action; },
        get registrations() { return registrations; },
        set(key, value) {
            stored[key] = value;
            definitions[key].onChange();
        },
        switchAccount(id) { accountSwitch(id); },
        unload() { cleanup(); }
    };
}

test("the native menu is opt-in, idempotent and detached on disable or unload", () => {
    assert.equal(registerMarkdownTables({ ui: {} }), undefined);
    const tool = fixture();
    tool.module.refresh();
    assert.equal(tool.action, undefined);
    tool.set("markdownTablesEnabled", true);
    tool.module.refresh();
    assert.equal(tool.registrations, 1);
    assert.equal(tool.action.visible(context(table)), true);
    tool.set("markdownTablesEnabled", false);
    assert.equal(tool.action, undefined);
    tool.set("markdownTablesEnabled", true);
    tool.unload();
    tool.set("markdownTablesEnabled", true);
    assert.equal(tool.action, undefined);
    assert.equal(tool.registrations, 2);
});

test("uses the original parser and formats left, center and right aligned cells in a native sheet", async () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    await tool.action.onPress(context("Tableau de test\n" + table));
    assert.equal(tool.sheets.length, 1);
    const [first] = tool.sheets;
    assert.deepEqual(first.options, ["Fermer"]);
    assert.equal(first.monospace, true);
    assert.equal(first.highlight, false);
    assert.equal(first.text, [
        "+----+----+----+",
        "| A  | B  |  C |",
        "+----+----+----+",
        "| x  | 22 |  1 |",
        "| zz | z  | 10 |",
        "+----+----+----+"
    ].join("\n"));

    await tool.action.onPress(context("| x\\|y | b | c |\n| 12 | 2 | 3 |"));
    assert.match(tool.sheets[1].text, /x\|y/);
});

test("can toggle the raw table without exposing adjacent cached message text", async () => {
    const tool = fixture({ enabled: true, hideToggle: false }, [0, 0, -1]);
    tool.module.refresh();
    await tool.action.onPress(context("Before\n" + table + "\nAfter"));
    assert.equal(tool.sheets.length, 3);
    assert.deepEqual(tool.sheets.map(sheet => sheet.options[0]), [
        "Voir le Markdown brut", "Voir le tableau", "Voir le Markdown brut"
    ]);
    assert.equal(tool.sheets[1].text, table);
});

test("skips missing/mismatched cache, hidden spoilers, fenced examples, and oversized inputs", () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    assert.equal(tool.action.visible({ messageId, channelId }), false);
    assert.equal(tool.action.visible(context(table, { id: "another" })), false);
    assert.equal(tool.action.visible(context(table, { channel_id: "another" })), false);
    assert.equal(tool.action.visible(context("||\n" + table + "\n||")), false);
    assert.equal(tool.action.visible(context("```\n" + table + "\n```")), false);
    assert.equal(tool.action.visible(context(table + " ".repeat(8_000))), false);
});

test("an account switch ends a pending raw toggle", async () => {
    let answer;
    const pending = new Promise(resolve => { answer = resolve; });
    const tool = fixture({ enabled: true, hideToggle: false }, [pending]);
    tool.module.refresh();
    const viewing = tool.action.onPress(context(table));
    assert.equal(tool.sheets.length, 1);
    tool.switchAccount(nextAccount);
    answer(0);
    await viewing;
    assert.equal(tool.sheets.length, 1);
    assert.equal(tool.action.visible(context(table)), false);
    await tool.action.onPress(context(table));
    assert.equal(tool.sheets.length, 1);
    assert.equal(tool.action.visible({ ...context(table), currentUserId: nextAccount }), true);
});
