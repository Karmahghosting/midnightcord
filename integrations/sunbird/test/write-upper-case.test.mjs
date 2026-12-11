/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerWriteUpperCase } from "../write-upper-case.mts";

function fixture(preferences) {
    const settings = {};
    const adapter = registerWriteUpperCase({
        settings: {
            define(schema) {
                assert.equal(schema.writeUpperCaseEnabled.type, "switch");
                assert.equal(schema.writeUpperCaseBlockedWords.type, "text");
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        }
    }, preferences);
    return { ...adapter, settings };
}

test("is opt-in and reads the current exclusion list without altering prefix matching", () => {
    const { transform, settings } = fixture();
    assert.equal(settings.writeUpperCaseBlockedWords, "http, https, ok");
    assert.equal(transform("bonjour. ok !"), "bonjour. ok !");
    settings.writeUpperCaseEnabled = true;
    assert.equal(transform("bonjour. okay ! HTTPS://example.org/case. voilà."), "Bonjour. okay ! HTTPS://example.org/case. Voilà.");
    settings.writeUpperCaseBlockedWords = " , Ne touche, déjà , ";
    assert.equal(transform("ne touche rien. de\u0301ja\u0300 là. ok !"), "ne touche rien. de\u0301ja\u0300 là. Ok !");
    settings.writeUpperCaseBlockedWords = "";
    assert.equal(transform("ok après. bonjour."), "Ok après. Bonjour.");
});

test("capitalises Unicode letters without lowercasing existing content or flattening boundaries", () => {
    const { transform } = fixture({ enabled: true });
    const text = "  «éCOUTE !»\tça va ?\r\n𝕒 ÉTÉ. 𐐨 bonjour. **όμορφα**…  privet！";
    assert.equal(transform(text), "  «ÉCOUTE !»\tÇa va ?\r\n𝕒 ÉTÉ. 𐐀 bonjour. **Όμορφα**…  Privet！");
    assert.equal(transform("**bonjour.** ensuite. 12.5 puis 3.14 seulement."), "**Bonjour.** Ensuite. 12.5 puis 3.14 seulement.");
    assert.equal(transform("une ligne\nde plus."), "Une ligne\nde plus.");
});

test("preserves inline and fenced code, links, Discord markers and email addresses", () => {
    const { transform } = fixture({ enabled: true });
    const prefix = [
        "`x = 'hello. test'`.",
        "``name ` test. value``.",
        "```js\nlet name = 'hello. test';\n```.",
        "[une ressource](https://www.example.org/inner(name)) dans le message.",
        "<https://example.org/path> ici.",
        "<@345678901234567890> et @everyone.",
        "<a:wave:345678901234567890> et <t:1796976000:R>.",
        "</some command:345678901234567890>.",
        "mail@example.org.",
        "discord.gg/chemin."
    ].join(" ");
    assert.equal(transform(prefix + " voici la suite."), prefix + " Voici la suite.");
    assert.equal(transform('« https://example.org/Case?!» puis «https://example.org/second». enfin.'),
        '« https://example.org/Case?!» Puis «https://example.org/second». Enfin.');
    assert.equal(transform("bonjour. `code resté ouvert. à garder"), "Bonjour. `code resté ouvert. à garder");
});

test("empty, already uppercase and unusually long strings retain their contents", () => {
    const { transform } = fixture({ enabled: true });
    assert.equal(transform(""), "");
    assert.equal(transform("ON est partis."), "ON est partis.");
    const large = "a".repeat(32_001);
    assert.equal(transform(large), large);
});
