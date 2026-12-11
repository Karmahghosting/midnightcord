/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerToneIndicators } from "../tone-indicators.mts";

const messageId = "222345678901234567";
const channelId = "123456789012345678";

function fixture(defaults) {
    let accessory;
    let definitions;
    let refreshes = 0;
    const settings = {};
    const module = registerToneIndicators({
        settings: {
            define(spec) {
                definitions = spec;
                for (const [key, { default: value }] of Object.entries(spec)) settings[key] = value;
                return settings;
            }
        },
        ui: {
            addMessageAccessory(spec) {
                accessory = spec;
                return Object.assign(() => {}, { update() { refreshes++; } });
            }
        }
    }, defaults);
    return {
        module,
        accessory,
        get refreshes() { return refreshes; },
        set(key, value) {
            settings[key] = value;
            definitions[key].onChange();
        },
        render(content, message = {}) {
            return accessory.render({ messageId, channelId, message: { id: messageId, channel_id: channelId, content, ...message } });
        }
    };
}

test("the accessory is opt-in and reads only the cached message given by Sunbird", () => {
    assert.equal(registerToneIndicators({ ui: {} }), undefined);
    const tone = fixture();
    assert.equal(tone.accessory.placement, "content");
    assert.equal(tone.render("/j"), undefined);
    tone.set("toneIndicatorsEnabled", true);
    assert.equal(tone.refreshes, 1);
    assert.equal(tone.accessory.render({ messageId, channelId }), undefined);
    assert.equal(tone.render("/j", { id: "different" }), undefined);
    assert.equal(tone.render("/j", { channel_id: "different" }), undefined);
    assert.equal(tone.render("/j"), "/j — Joking");
});

test("defaults and aliases are reused with case-insensitive, bounded whole indicator matching", () => {
    const tone = fixture({ enabled: true });
    assert.equal(tone.render("/GQ! /sarc, /SRS /srs /ly"), "/GQ — Genuine Question · /sarc — Sarcastic · /SRS — Serious · /ly — Lyrics");
    assert.equal(tone.render("a/j /jk /j/path /j_ /jé /j2"), undefined);
    assert.equal(tone.render("/j" + " ".repeat(8_000)), undefined);
    const many = tone.render("/j /hj /s /gen /srs /pos /neg /neu /nbh /lu");
    assert.equal(many.split(" · ").length, 8);
    assert.ok(!many.includes("/nbh"));
});

test("code, disguised links and hidden spoiler text do not produce accessories", () => {
    const tone = fixture({ enabled: true });
    const hidden = [
        "`inline /j`",
        "```js\n  const code = '```';\n  /gen\n```",
        "[hidden /srs](https://example.test/a_(b))",
        "[link /hj [inner]](https://example.test/j)",
        "<https://example.test/j>",
        "https://example.test/srs",
        "||hidden /ly||"
    ].join("\n");
    assert.equal(tone.render(hidden), undefined);
    assert.equal(tone.render(hidden + "\n/gq"), "/gq — Genuine Question");
    assert.equal(tone.render("|| /srs\\|| /j || /g"), "/g — Genuine");
    assert.equal(tone.render("```js\n/srs"), undefined);
});

test("prefix and custom definitions refresh immediately, including escaped Markdown prefixes and overrides", () => {
    const tone = fixture({
        enabled: true, prefix: "++", customIndicators: " jk = Pour rire; srs=Très sérieux; _gq=Question = réelle"
    });
    assert.equal(tone.render("++JK ++srs ++gq /j"), "++JK — Pour rire · ++srs — Très sérieux · ++gq — Question = réelle");

    tone.set("toneIndicatorsPrefix", "*");
    tone.set("toneIndicatorsCustomIndicators", "jk=Amical; _s=Ironie; _z=Alias; z=Priorité");
    assert.equal(tone.refreshes, 2);
    assert.equal(tone.render("\\*jk *s *Z *sarc ++jk"), "*jk — Amical · *s — Ironie · *Z — Priorité · *sarc — Sarcastic");
    tone.module.refresh();
    assert.equal(tone.refreshes, 3);

    tone.set("toneIndicatorsPrefix", "");
    tone.set("toneIndicatorsCustomIndicators", "j=Changé\u202E; _= ; __proto__=Chaîne ordinaire");
    assert.equal(tone.render("/j"), "/j — Joking");
    tone.set("toneIndicatorsEnabled", false);
    assert.equal(tone.render("/j"), undefined);
});
