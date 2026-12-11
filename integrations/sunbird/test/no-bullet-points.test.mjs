/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerNoBulletPoints } from "../no-bullet-points.mts";

function fixture(defaults) {
    let setting;
    const stored = {};
    const tools = registerNoBulletPoints({
        settings: {
            define({ midnightcordHelperNoBulletPoints }) {
                setting = midnightcordHelperNoBulletPoints;
                stored.midnightcordHelperNoBulletPoints = setting.default;
                return stored;
            }
        }
    }, defaults);
    return { ...tools, setting, stored };
}

test("the option is disabled by default and the live original preference enables it", () => {
    const tool = fixture();
    assert.equal(tool.setting.default, false);
    assert.equal(tool.transform("- un"), "- un");
    tool.stored.midnightcordHelperNoBulletPoints = true;
    assert.equal(tool.transform("- un"), "\\- un");
    tool.stored.midnightcordHelperNoBulletPoints = false;
    assert.equal(tool.transform("- un"), "- un");
    assert.equal(fixture({ noBulletPoints: true }).transform("- un"), "\\- un");
});

test("escapes leading unordered-list markers while preserving indentation and line endings", () => {
    const tool = fixture({ noBulletPoints: true });
    const text = "- un\r\n  +\tdeux\n\t* trois\r-\tquatre";
    assert.equal(tool.transform(text), "\\- un\r\n  \\+\tdeux\n\t\\* trois\r\\-\tquatre");
    assert.equal(tool.transform("\n\n-\n* \n    "), "\n\n-\n\\* \n    ");
});

test("leaves ordered and escaped text, thematic rules, and inline/fenced code untouched", () => {
    const tool = fixture({ noBulletPoints: true });
    const before = "1. un\n---\n+5\n\\* déjà\nligne - deux\n`inline` - suite\n```text\n- contenu\n```";
    assert.equal(tool.transform(before + "\n- après"), before + "\n\\- après");
    assert.equal(tool.transform("- avant\n```text\n- incomplet"), "\\- avant\n```text\n- incomplet");
    assert.equal(tool.transform("`ligne\n- interne` - suite"), "`ligne\n- interne` - suite");
});

test("does not grow a draft beyond its existing Discord size bracket", () => {
    const tool = fixture({ noBulletPoints: true });
    const standard = "- " + "x".repeat(1_998);
    const extended = "- " + "x".repeat(3_998);
    assert.equal(tool.transform(standard), standard);
    assert.equal(tool.transform(extended), extended);
    assert.equal(tool.transform(extended + "x"), extended + "x");
    assert.equal(tool.transform("- " + "x".repeat(1_997)).length, 2_000);
});
