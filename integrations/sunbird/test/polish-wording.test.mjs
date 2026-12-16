/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerPolishWording } from "../polish-wording.mts";

function fixture(defaults) {
    let definitions;
    const settings = {};
    const tool = registerPolishWording({
        settings: {
            define(schema) {
                definitions = schema;
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        }
    }, defaults);
    return { ...tool, settings, definitions };
}

test("PolishWording is opt-in and defaults to apostrophe repair only", () => {
    const tool = fixture();
    assert.equal(tool.definitions.polishWordingEnabled.default, false);
    assert.equal(tool.transform("i dont think theyre here"), "i dont think theyre here");
    tool.settings.polishWordingEnabled = true;
    assert.equal(tool.transform("i dont think theyre here"), "i don't think they're here");
    assert.equal(tool.transform("IM sure you WONT. ill shed wed édont déjà"), "I'M sure you WON'T. ill shed wed édont déjà");
    tool.settings.polishWordingFixApostrophes = false;
    assert.equal(tool.transform("i dont"), "i dont");
});

test("optional expansion supports curly apostrophes, original casing and unpunctuated contractions", () => {
    const tool = fixture({ enabled: true });
    tool.settings.polishWordingFixApostrophes = false;
    tool.settings.polishWordingExpandContractions = true;
    assert.equal(tool.transform("I’m sure theyre here. DON'T panic. They'd help."), "I am sure they are here. DO NOT panic. They would help.");
});

test("the Classic pause and word list preserve the enabled plugin and its configured formatting", () => {
    const tool = fixture({
        enabled: true, quickDisable: true, blockedWords: "ok,o'neil", fixCapitalization: true, fixPunctuation: true
    });
    const source = "ok. o'neil dont know";
    assert.equal(tool.transform(source), source);
    tool.settings.polishWordingQuickDisable = false;
    assert.equal(tool.transform(source), "ok. o'neil don't know.");
    assert.equal(tool.settings.polishWordingEnabled, true);
    assert.equal(tool.settings.polishWordingFixCapitalization, true);
    assert.equal(tool.settings.polishWordingFixPunctuation, true);
    tool.settings.polishWordingBlockedWords = "";
    assert.equal(tool.transform(source), "Ok. O'neil don't know.");
    assert.equal(fixture({ blockedWords: "one,  two" }).settings.polishWordingBlockedWords, "");
});

test("capitalization respects live exclusions, sentence breaks, initials, abbreviations and decimal values", () => {
    const tool = fixture({ enabled: true });
    tool.settings.polishWordingFixCapitalization = true;
    tool.settings.polishWordingBlockedWords = "ok, écho";
    assert.equal(tool.transform("ok. oui! e\u0301cho? été avec dr. smith; U.S. report\nmath 3.14 est correct"), "ok. Oui! e\u0301cho? Été avec dr. smith; U.S. report\nMath 3.14 est correct");
    assert.equal(tool.transform("then i dont know and i is a symbol"), "Then I don't know and i is a symbol");
    tool.settings.polishWordingBlockedWords = "";
    assert.equal(tool.transform("ok"), "Ok");
});

test("punctuation is optional and preserves original whitespace and line endings", () => {
    const tool = fixture({ enabled: true });
    tool.settings.polishWordingFixPunctuation = true;
    tool.settings.polishWordingFixPunctuationFrequency = 0;
    assert.equal(tool.transform("un test  "), "un test  ");
    tool.settings.polishWordingFixPunctuationFrequency = 100;
    assert.equal(tool.transform("un test  \r\n\r\nété\nbonjour!\n"), "un test.  \r\n\r\nété.\nbonjour!\n");
});

test("decimal startup frequency uses the Classic threshold and invalid defaults use 100 percent", t => {
    const tool = fixture({ enabled: true, fixPunctuation: true, fixPunctuationFrequency: 12.5 });
    let roll = 0.12;
    t.mock.method(Math, "random", () => roll);
    assert.equal(tool.transform("bonjour"), "bonjour.");
    roll = 0.125;
    assert.equal(tool.transform("bonjour"), "bonjour");
    for (const invalid of [-1, 101, Infinity, NaN, "12.5"]) {
        const fallback = fixture({ enabled: true, fixPunctuation: true, fixPunctuationFrequency: invalid });
        assert.equal(fallback.settings.polishWordingFixPunctuationFrequency, 100);
        assert.equal(fallback.transform("bonjour"), "bonjour.");
    }
});

test("code, mentions, and link or email tokens are left untouched around editable prose", () => {
    const tool = fixture({ enabled: true });
    Object.assign(tool.settings, {
        polishWordingFixCapitalization: true,
        polishWordingFixPunctuation: true,
        polishWordingExpandContractions: true
    });
    const source = [
        "dont `dont` youre fine",
        "dont https://example.test/dont",
        "dont [dont](https://example.test/dont_(a))",
        "dont <https://example.test/dont>",
        "dont dont@example.test",
        "dont dont.example",
        "dont <@123456789012345678>",
        "dont @dont #dont :dont:",
        "```js",
        "const dont = '```';",
        "dont",
        "```",
        "its fine",
        "```js",
        "dont"
    ].join("\n");
    const expected = source.replace("dont `dont` youre fine", "Do not `dont` you are fine.")
        .replace(/^dont (?=[\[<@h]|dont[.@])/gm, "Do not ")
        .replace("its fine", "Its fine.");
    assert.equal(tool.transform(source), expected);
});

test("formatting keeps the original message when expansion exceeds the applicable size bound", () => {
    const tool = fixture({ enabled: true });
    tool.settings.polishWordingExpandContractions = true;
    const standardDraft = "dont ".repeat(400);
    assert.equal(tool.transform(standardDraft), standardDraft);
    const extendedDraft = "dont ".repeat(800);
    assert.equal(tool.transform(extendedDraft), extendedDraft);
    assert.equal(tool.transform("dont ".repeat(801)), "dont ".repeat(801));
});
