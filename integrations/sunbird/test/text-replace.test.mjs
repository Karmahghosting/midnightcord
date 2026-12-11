/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerTextReplace } from "../text-replace.mts";

function fixture(defaults) {
    let definitions;
    const settings = {};
    const result = registerTextReplace({
        settings: {
            define(schema) {
                definitions = schema;
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        }
    }, defaults);
    return {
        ...result,
        definitions,
        settings,
        setRules(rules) { settings.textReplaceStringRules = JSON.stringify(rules); }
    };
}

test("TextReplace is opt-in and loads updated native multiline rules without re-registering", () => {
    const tool = fixture();
    assert.equal(tool.definitions.textReplaceEnabled.default, false);
    assert.equal(tool.definitions.textReplaceStringRules.multiline, true);
    tool.setRules([{ find: "bjr", replace: "bonjour" }]);
    assert.equal(tool.transform("bjr"), "bjr");
    tool.settings.textReplaceEnabled = true;
    assert.equal(tool.transform("bjr"), "bonjour");
    tool.setRules([{ find: "bjr", replace: "salut" }]);
    assert.equal(tool.transform("bjr"), "salut");
    tool.settings.textReplaceStringRules = '["malformed"';
    assert.equal(tool.transform("bjr"), "bjr");
});

test("ordered rules use literal case-sensitive search, the current result for conditions, and outgoing scopes", () => {
    const tool = fixture({ enabled: true });
    tool.setRules([
        { find: "foo.", replace: "intermédiaire", scope: "myMessages", name: "from classic", id: "ignored" },
        { find: "intermédiaire", replace: "final", onlyIfIncludes: "intermédiaire", scope: "allMessages" },
        { find: "final", replace: "wrong", onlyIfIncludes: "foo." },
        { find: "final", replace: "wrong", scope: "othersMessages" },
        { find: "final", replace: "wrong", scope: "unsupported" },
        { find: "last", replace: "", scope: null }
    ]);
    assert.equal(tool.transform("foo. foo. foox FOO. last"), "final final foox FOO.");
    assert.equal(tool.transform("  spaced draft  "), "  spaced draft  ");
});

test("ordinary prose respects the original edge padding, escaped newlines and dollar substitutions", () => {
    const tool = fixture({ enabled: true });
    tool.setRules([{ find: " t ", replace: " rendez-vous\\ndemain " }]);
    assert.equal(tool.transform("t"), "rendez-vous\ndemain");
    assert.equal(tool.transform("et t après"), "et rendez-vous\ndemain après");
    const draft = "avant X après X fini";
    const template = "$`-$&-$'-$1-$$";
    tool.setRules([{ find: "X", replace: template }]);
    assert.equal(tool.transform(draft), (" " + draft + " ").replaceAll("X", template).trim());
});

test("inline/fenced code, links, autolinks, and Discord mentions keep their original syntax", () => {
    const tool = fixture({ enabled: true });
    tool.setRules([
        { find: "mot", replace: "texte" },
        { find: "123456789012345678", replace: "changed" }
    ]);
    const draft = "mot `mot` [mot](https://example.test/mot_(mot)) <https://example.test/mot> https://example.test/mot <@123456789012345678> mot\n```js\n  const mot = '```';\n  mot();\n```";
    assert.equal(tool.transform(draft), "texte `mot` [mot](https://example.test/mot_(mot)) <https://example.test/mot> https://example.test/mot <@123456789012345678> texte\n```js\n  const mot = '```';\n  mot();\n```");
    assert.equal(tool.transform("mot\n```js\n  mot();"), "texte\n```js\n  mot();");
});

test("oversized settings and replacements leave the draft intact, including prior rules", () => {
    const tool = fixture({ enabled: true });
    tool.setRules([{ find: "a", replace: "b" }, { find: "b", replace: "c".repeat(1_000) }]);
    assert.equal(tool.transform("aaa"), "aaa");
    tool.setRules([{ find: "a", replace: "$'".repeat(1_000) }]);
    assert.equal(tool.transform("abcde"), "abcde");
    tool.setRules([{ find: "a", replace: "b".repeat(2_002) }]);
    assert.equal(tool.transform("a"), "a");
    tool.setRules([{ find: " a ", replace: "b".repeat(2_002) }]);
    assert.equal(tool.transform("a"), "a");
    tool.setRules(Array.from({ length: 33 }, () => ({ find: "a", replace: "b" })));
    assert.equal(tool.transform("a"), "a");
    tool.setRules([{ find: "a", replace: "b", name: "x".repeat(16_384) }]);
    assert.equal(tool.transform("a"), "a");
    tool.setRules([{ find: "a", replace: "b".repeat(2_000) }]);
    assert.equal(tool.transform("a"), "b".repeat(2_000));
    assert.equal(tool.transform("a" + "x".repeat(2_000)), "b".repeat(2_000) + "x".repeat(2_000));
});
