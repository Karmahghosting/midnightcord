/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerUrlHighlighter } from "../url-highlighter.mts";

const account = "123456789012345679";
const otherAccount = "223456789012345679";
const guildId = "323456789012345679";
const channelId = "423456789012345680";
const messageId = "523456789012345681";
const otherChannel = "623456789012345682";
const otherGuild = "723456789012345683";
const example = { pattern: "*.example.com/*", color: "#eb7396" };

function fixture(defaults = { enabled: true, patterns: [example] }) {
    const place = { currentUserId: account, channelId, guildId };
    const settings = {};
    const accessories = new Set();
    let hooks, onSwitch, onUnload;
    const module = registerUrlHighlighter({
        settings: { define(schema) {
            hooks = schema;
            for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAccessory(spec) {
                assert.equal(spec.placement, "content");
                accessories.add(spec.render);
                return () => accessories.delete(spec.render);
            }
        },
        onAccountSwitch(callback) { onSwitch = callback; },
        onUnload(callback) { onUnload = callback; }
    }, defaults);
    module.refresh();
    return {
        module, place, hooks, accessories,
        render(content, context, message) {
            const supplied = { messageId, ...place, message: { id: messageId, channel_id: channelId, guild_id: guildId, type: 0, content, ...message }, ...context };
            return [...accessories].flatMap(render => render(supplied) ?? []);
        },
        set(key, value) { settings[key] = value; hooks[key].onChange(); },
        switchTo(value) { place.currentUserId = value; onSwitch(value); },
        unload() { onUnload(); }
    };
}

test("native body tint is opt-in and limited to a single bare, visible matching link", () => {
    const f = fixture();
    const link = "https://docs.example.com/page";
    assert.equal(f.render(link)[0].textColor, undefined);
    f.set("urlHighlighterSingleLink", true);
    assert.equal(f.render(link)[0].textColor, 0xffeb7396);
    for (const text of ["Voir " + link, link + " ailleurs", link + "\n" + link, "||" + link + "||", "[texte](" + link + ")"]) {
        assert.ok(f.render(text).every(row => row.textColor === undefined));
    }
    f.set("urlHighlighterSingleLink", false);
    assert.equal(f.render(link)[0].textColor, undefined);
});

test("registers native settings and honors ordered Classic star/question patterns with independent colors", () => {
    const f = fixture({ enabled: false, patterns: [
        { pattern: "*.Example.com/rele?se", color: "#123456" }, example,
        { pattern: "release.test", color: "#632211" }, { pattern: "example.fr", color: "#ffdd00" }
    ] });
    assert.equal(f.hooks.urlHighlighterEnabled.default, false);
    assert.equal(f.hooks.urlHighlighterPatterns.multiline, true);
    assert.equal(f.accessories.size, 0);
    f.set("urlHighlighterEnabled", true);
    const links = "Voici (https://files.Example.com/Release?id=keep-private), https://docs.example.com/home, https://release.test/app, https://example.fr/extra";
    assert.deepEqual(f.render(links), [
        { text: "Lien correspondant · files.example.com", color: 0xff123456 },
        { text: "Lien correspondant · docs.example.com", color: 0xffeb7396 },
        { text: "Lien correspondant · release.test", color: 0xff632211 }
    ]);
    f.set("urlHighlighterBold", true);
    assert.deepEqual(f.render(links)[0], { text: "**Lien correspondant · files.example.com**", color: 0xff123456, markup: true });
    f.set("urlHighlighterEnabled", false);
    assert.equal(f.accessories.size, 0);
});

test("does not render a hidden Markdown destination, misleading label, code or spoiler", () => {
    const f = fixture();
    assert.deepEqual(f.render([
        "[Lien](https://one.example.com/inside)",
        "[https://misleading.example.com/path](https://other.invalid/nested(paren))",
        "<https://angle.example.com/raw>",
        "||https://spoiler.example.com/hidden `code` more||",
        "`https://inline.example.com/raw`",
        "https://used.example.com/real?token=secrets-not-exported",
        "https://used.example.com/duplicated",
        "||https://unclosed.example.com/path"
    ].join(" ")), [{ text: "Lien correspondant · used.example.com", color: 0xffeb7396 }]);
    assert.deepEqual(f.render("[https://looks-legit.example.com/foo `code`](<https://hidden.example.com/real>)"), []);
    assert.deepEqual(f.render("\n```\nhttps://fenced.example.com/code\n```\nhttps://normal.example.com/path"), [
        { text: "Lien correspondant · normal.example.com", color: 0xffeb7396 }
    ]);
});

test("rejects malformed, embedded or credential-bearing URLs and treats regex metacharacters literally", () => {
    const f = fixture({ enabled: true, patterns: [{ pattern: "[safe]/?", color: "#fedcba" }, example] });
    assert.deepEqual(f.render("http://foo.test/[safe]/a http://foo.test/safe/a"), [
        { text: "Lien correspondant · foo.test", color: 0xfffedcba }
    ]);
    for (const url of [
        "https://used.example.com:70000/path", "https://user:pass@used.example.com/path", "https://good.example.com@evil.example.com/path",
        "https://bad-.example.com/path", "https://bad..example.com/path", "https://bad.example.com/path\u202efoo",
        "embeddedhttps://used.example.com/path", "https://local/path"
    ]) assert.deepEqual(f.render(url), [], url);
});

test("scopes the accessory to the current account and active message and ignores restricted message flags", () => {
    const f = fixture();
    const value = "Bonne adresse https://valid.example.com/doc";
    assert.equal(f.render(value, { currentUserId: null, channelId: null }).length, 1);
    assert.deepEqual(f.render(value, { currentUserId: otherAccount }), []);
    assert.deepEqual(f.render(value, { channelId: otherChannel }), []);
    assert.deepEqual(f.render(value, {}, { channel_id: otherChannel }), []);
    assert.deepEqual(f.render(value, {}, { guild_id: otherGuild }), []);
    assert.deepEqual(f.render(value, {}, { flags: 1 << 6 }), []);
    assert.equal(f.render(value, {}, { flags: 1 << 2 }).length, 1, "suppressing an embed leaves the body link visible");
    assert.deepEqual(f.render(value, {}, { type: 1 }), []);
    f.switchTo(otherAccount);
    assert.deepEqual(f.render(value, { currentUserId: account }), []);
    f.unload();
    assert.equal(f.accessories.size, 0);
});

test("a malformed or oversized configuration registers no accessories and settings changes replace cached previews", () => {
    const f = fixture({ enabled: true, patterns: "{" });
    assert.equal(f.accessories.size, 0);
    f.set("urlHighlighterPatterns", JSON.stringify(Array.from({ length: 25 }, () => example)));
    assert.equal(f.accessories.size, 0);
    const value = "https://valid.example.com/doc";
    f.set("urlHighlighterPatterns", JSON.stringify([example]));
    assert.equal(f.render(value)[0].color, 0xffeb7396);
    f.set("urlHighlighterPatterns", JSON.stringify([{ ...example, color: "#eeeeee" }]));
    assert.equal(f.render(value)[0].color, 0xffeeeeee);
    f.set("urlHighlighterPatterns", JSON.stringify([{ ...example, color: "#bad" }]));
    assert.equal(f.accessories.size, 0);
});
