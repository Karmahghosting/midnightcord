/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerAbbreviation } from "../abbreviation.mts";

function fixture(enabled) {
    const values = {};
    const adapter = registerAbbreviation({
        settings: { define(schema) {
            for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
            return values;
        } }
    }, { enabled });
    const rules = (...rows) => { values.abbreviationEntries = JSON.stringify(rows); };
    return { ...adapter, values, rules };
}

test("expands only complete words by default and preserves whitespace", () => {
    const f = fixture();
    f.rules({ abbrev: "rdv", phrase: "rendez-vous" });
    assert.equal(f.transform("RDV"), "RDV");
    f.values.abbreviationEnabled = true;
    assert.equal(f.transform("RDV \t rdv.\nrdv"), "rendez-vous \t rdv.\nrendez-vous");
    assert.equal(f.transform("rdv https://test.example/rdv <@123456789012345678>"), "rendez-vous https://test.example/rdv <@123456789012345678>");
});

test("whole-message mode and case-sensitive rules follow the live settings", () => {
    const f = fixture(true);
    f.rules({ abbrev: "éq", phrase: "équipe" }, { abbrev: "ÉQ", phrase: "bilan" });
    f.values.abbreviationMatchMode = "exact";
    assert.equal(f.transform("  E\u0301Q "), "équipe");
    f.values.abbreviationCaseSensitive = true;
    assert.equal(f.transform("ÉQ"), "bilan");
    assert.equal(f.transform("éQ"), "éQ");
    assert.equal(f.transform("hello éq"), "hello éq");
    f.values.abbreviationMatchMode = "word";
    assert.equal(f.transform("hello éq"), "hello équipe");
});

test("leaves code, invalid settings and oversized expansions intact", () => {
    const f = fixture(true);
    f.rules({ abbrev: "rdv", phrase: "rendez-vous" }, { abbrev: "https://test.example", phrase: "unsafe" });
    const tick = String.fromCharCode(96);
    const code = tick + "rdv" + tick;
    const block = tick.repeat(3) + "\nrdv\n" + tick.repeat(3);
    assert.equal(f.transform(code + " rdv\n" + block), code + " rendez-vous\n" + block);
    assert.equal(f.transform("https://test.example"), "https://test.example");
    f.values.abbreviationEntries = "oops";
    assert.equal(f.transform("rdv"), "rdv");
    f.rules({ abbrev: "rdv", phrase: "x".repeat(512) });
    const original = "rdv ".repeat(5);
    assert.equal(f.transform(original), original);
});
