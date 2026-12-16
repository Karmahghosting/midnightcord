/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import preferencesModule from "../preferences.ts";
import { readClassicUrlPatterns, readNativeUrlPatterns, urlHighlighterLimits } from "../url-highlighter-settings.mjs";

const { includesSunbirdPreferences, mergeSunbirdPreferences, readSunbirdPreferencesFromObject } = preferencesModule;
const first = { pattern: "*.Example.invalid/test?", color: "#EB7396" };
const second = { pattern: "docs.example.invalid", color: "#663399" };
const canonical = [{ pattern: "*.example.invalid/test?", color: "#eb7396" }, second];

test("canonically compares URL rules without changing order, duplicate rows or Classic placeholders", () => {
    const raw = [{ color: "#EB7396", pattern: " " + first.pattern + " " }, second, first, { pattern: "", color: "#FF3300" }];
    const classic = readClassicUrlPatterns(raw);
    assert.deepEqual(classic.rows, [...canonical, canonical[0], { pattern: "", color: "#ff3300" }]);
    assert.deepEqual(readNativeUrlPatterns(JSON.stringify(raw, null, 2)), classic);
    assert.equal(readNativeUrlPatterns("[]").serialized, "[]");
    for (const invalid of [null, "[]", Array(urlHighlighterLimits.rules + 1).fill(first), [first, null], [{ ...first, pattern: "bad\u202e" }],
        [{ ...first, color: "#ab3" }], [{ ...first, pattern: "İ".repeat(urlHighlighterLimits.patternLength) }],
        [{ ...first, engine: "unsupported" }]]) {
        assert.equal(readClassicUrlPatterns(invalid), undefined);
    }
    assert.equal(readNativeUrlPatterns(" ".repeat(urlHighlighterLimits.serializedLength) + "[]"), undefined);
});

test("portable preferences round-trip settings, preserve Classic array type and skip equivalent writes", () => {
    const backup = { plugins: { UrlHighlighter: { enabled: true, boldUrls: true, patterns: [first, second], highlightEmbeds: true } } };
    const portable = readSunbirdPreferencesFromObject(backup, { preserveMissing: true });
    assert.deepEqual(portable, { UrlHighlighter: { enabled: true, boldUrls: true, highlightEmbeds: true, patterns: JSON.stringify(canonical) } });
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: portable }), portable);
    assert.ok(includesSunbirdPreferences(portable, { UrlHighlighter: { patterns: JSON.stringify([first, second], null, 4) } }));
    assert.equal(mergeSunbirdPreferences(backup.plugins, portable), 0);
    assert.deepEqual(backup.plugins.UrlHighlighter.patterns, [first, second]);

    const destination = { UrlHighlighter: { highlightEmbeds: true } };
    assert.equal(mergeSunbirdPreferences(destination, portable), 3);
    assert.deepEqual(destination.UrlHighlighter, { highlightEmbeds: true, enabled: true, boldUrls: true, patterns: canonical });
    assert.equal(mergeSunbirdPreferences(destination, { UrlHighlighter: { boldUrls: false } }), 1);
    assert.deepEqual(destination.UrlHighlighter.patterns, canonical);
    assert.equal(mergeSunbirdPreferences(destination, { UrlHighlighter: { patterns: "[]" } }), 1);
    assert.deepEqual(destination.UrlHighlighter.patterns, []);
    assert.equal(mergeSunbirdPreferences(destination, { UrlHighlighter: { highlightEmbeds: false } }), 1);
    assert.equal(destination.UrlHighlighter.highlightEmbeds, false);
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: { UrlHighlighter: { highlightEmbeds: "true" } } }), {});
});

test("invalid records are ignored when reading and cannot replace incompatible Classic backup data", () => {
    const backup = { UrlHighlighter: { enabled: false, patterns: [{ pattern: "no-color" }] } };
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: backup }), { UrlHighlighter: { enabled: false } });
    const desired = { UrlHighlighter: { enabled: true, patterns: JSON.stringify(canonical) } };
    assert.throws(() => mergeSunbirdPreferences(backup, desired), /UrlHighlighter Cloud incompatible/u);
    assert.deepEqual(backup, { UrlHighlighter: { enabled: false, patterns: [{ pattern: "no-color" }] } });
});
