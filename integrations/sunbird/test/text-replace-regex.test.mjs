import assert from "node:assert/strict";
import test from "node:test";

import { registerTextReplaceRegex } from "../text-replace-regex.mts";

function fixture(initial = [], enabled = true) {
    const settings = { };
    const host = { settings: { define(schema) {
        assert.equal(schema.textReplaceRegexRules.multiline, true);
        settings.textReplaceRegexRules = schema.textReplaceRegexRules.default;
        return settings;
    } } };
    const module = registerTextReplaceRegex(host, { regexRules: JSON.stringify(initial) }, () => enabled);
    return {
        replace: module.transform,
        toggle(next) { enabled = next; },
        load(rules) { settings.textReplaceRegexRules = JSON.stringify(rules); },
        text(value) { settings.textReplaceRegexRules = value; }
    };
}

test("runs ordered Classic rules with global, single, sticky, multiline and case-insensitive modes", () => {
    const f = fixture([
        { find: "/first/gi", replace: "entry" },
        { find: "/^entry/m", replace: "start", onlyIfIncludes: "entry" },
        { find: "entry", replace: "final", scope: "allMessages" },
        { find: "final", replace: "ignored", scope: "othersMessages" }
    ]);
    assert.equal(f.replace("First FIRST\nfirst"), "start final\nfinal");
    f.load([{ find: "/cat/gy", replace: "chat" }]);
    assert.equal(f.replace("catcat xcat"), "chatchat xcat");
    assert.equal(f.replace("xcatcat"), "xcatcat");
    f.load([{ find: "/a.b/s", replace: "creux" }]);
    assert.equal(f.replace("a\nb a\nb"), "creux a\nb");
});

test("supports JS captures, disappearing optional groups, replacements and named groups", () => {
    const f = fixture([
        { find: "/(?<kind>cat)([0-9]{2})(x)?/g", replace: "$<kind>-$02-$3-$&-$$-$42-$24-$01-$<unknown>" }
    ]);
    assert.equal(f.replace("🐈 cat17 cat09x"), "🐈 cat-17--cat17-$-$42-174-cat- cat-09-x-cat09x-$-$42-094-cat-");
    f.load([{ find: "/(cat)/", replace: "$<literal>:$0:$1\\n" }]);
    assert.equal(f.replace("cat next"), "$<literal>:$0:cat\n next");
});

test("protects code, mention and link tokens without creating fake anchor boundaries", () => {
    const f = fixture([{ find: "/rdv/gi", replace: "OK" }]);
    const original = "rdv `rdv` rdv [rdv](https://site.test/rdv) rdv https://test.example/rdv <@123456789012345678> RDV";
    const safe = "OK `rdv` OK [rdv](https://site.test/rdv) OK https://test.example/rdv <@123456789012345678> OK";
    assert.equal(f.replace(original), safe);
    f.load([{ find: "/^rdv/g", replace: "FAUX" }, { find: "/rdv$/g", replace: "fin" }]);
    assert.equal(f.replace("`code`rdv rdv"), "`code`rdv fin");
    f.load([{ find: "/\\bfoo[^!]*bar\\b/g", replace: "do not cross" }]);
    assert.equal(f.replace("foo `keep` bar"), "foo `keep` bar");
    f.load([{ find: "/tac/", replace: "$`-$&-$'" }]);
    assert.equal(f.replace("`SECRET` tac `SECRET`"), "`SECRET`  -tac-  `SECRET`");
});

test("rejects unsupported constructs and oversized compilation before running later valid rules", () => {
    const f = fixture([
        { find: "/(?<=pre)a/g", replace: "not reachable" },
        { find: "/(a)\\1/g", replace: "not reachable" },
        { find: "/[a&&b]/v", replace: "not reachable" },
        { find: "/(a{40}){40}/g", replace: "not reachable" },
        { find: "/a{1000000}/", replace: "not reachable" },
        { find: "/x{4}/", replace: "yes" }
    ]);
    assert.equal(f.replace("preaa xxxx"), "preaa yes");
    f.load([{ find: "/[{}]/g", replace: "bracket" }]);
    assert.equal(f.replace("même {test}"), "même brackettestbracket");
});

test("keeps input on output/match budget exhaustion and updates when local rules change", () => {
    const f = fixture([{ find: "/x/g", replace: "y".repeat(1024) }]);
    assert.equal(f.replace("xx"), "xx");
    f.load([{ find: "/./g", replace: "z" }]);
    assert.equal(f.replace("a".repeat(513)), "a".repeat(513));
    assert.equal(f.replace("abc"), "zzz");
    f.toggle(false);
    assert.equal(f.replace("abc"), "abc");
    f.toggle(true);
    f.text("bad JSON");
    assert.equal(f.replace("abc"), "abc");
    f.load(Array.from({ length: 17 }, () => ({ find: "/a/g", replace: "b" })));
    assert.equal(f.replace("abc"), "abc");
});

test("preserves Unicode indices and bounds zero-length matches", () => {
    const f = fixture([{ find: "/^|$/g", replace: "*" }]);
    assert.equal(f.replace("🙂 abc 🧪"), "*🙂 abc 🧪*");
    f.load([{ find: "/cat/g", replace: "chat" }]);
    assert.equal(f.replace("🙂 cat"), "🙂 chat");
    f.load([{ find: "/$/g", replace: "!" }]);
    assert.equal(f.replace("x ```\ncode"), "x ```\ncode");
});
