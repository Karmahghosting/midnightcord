/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";

import { registerOutgoingTextTools } from "../outgoing-text.mts";

const account = { channelId: "123456789012345678", currentUserId: "222345678901234567" };
const otherAccount = { ...account, currentUserId: "333345678901234567" };

function fixture(preferences, register = registerOutgoingTextTools) {
    let definitions;
    let button;
    let currentButton;
    let accountSwitch;
    const storedSettings = {};
    const host = {
        settings: {
            define(schema) {
                definitions = schema;
                for (const [key, spec] of Object.entries(schema)) storedSettings[key] = spec.default;
                return storedSettings;
            }
        },
        ui: {
            addComposerButton(spec) {
                button = spec;
                currentButton = { label: spec.label, tint: null };
                return Object.assign(() => { button = undefined; }, {
                    update(patch) { Object.assign(currentButton, patch); }
                });
            }
        },
        onAccountSwitch(listener) { accountSwitch = listener; }
    };
    const tools = register(host, preferences);
    tools.refresh();
    return {
        ...tools,
        storedSettings,
        get button() { return button; },
        get buttonState() { return currentButton; },
        switchAccount() { accountSwitch(); },
        set(key, value) {
            storedSettings[key] = value;
            definitions[key].onChange?.(value);
        }
    };
}

test("both plugins are opt-in and ignore a send without a valid channel and signed-in account", () => {
    const tool = fixture();
    const draft = "```js\n  hello\n```";
    assert.equal(tool.transform(draft, account), draft);
    assert.equal(tool.button, undefined);
    assert.equal(tool.storedSettings.unindentEnabled, false);
    assert.equal(tool.storedSettings.talkInReverseEnabled, false);

    tool.set("unindentEnabled", true);
    assert.equal(tool.transform(draft, undefined), draft);
    assert.equal(tool.transform(draft, { ...account, channelId: "missing" }), draft);
    assert.equal(tool.transform(draft, { ...account, currentUserId: null }), draft);
    assert.equal(tool.transform(draft, account), "```js\nhello\n```");
});

test("Unindent trims the common indent within fences and preserves inline code, delimiters, and line endings", () => {
    const tool = fixture({ Unindent: { enabled: true } });
    const text = [
        "preamble ```  inline  ```",
        "````js",
        "\tconst example = '```';",
        "\t  nested();",
        "````",
        "footer \t text",
        "```js",
        "   const inlineFence = '```';",
        "     console.log(inlineFence);",
        "```",
        "```text",
        "  incomplete"
    ].join("\r\n");
    const expected = text
        .replace("\tconst", "const")
        .replace("\t  nested()", "  nested()")
        .replace("   const inlineFence", "const inlineFence")
        .replace("     console.log", "  console.log");
    assert.equal(tool.transform(text, account), expected);
});

test("TalkInReverse uses a native per-session toggle and clears it on account or switch changes", () => {
    const tool = fixture({ TalkInReverse: { enabled: true } });
    assert.equal(tool.transform("bonjour", account), "bonjour");
    assert.match(tool.buttonState.label, /^Activer/);
    tool.button.onPress({ ...account, channelId: null });
    assert.equal(tool.transform("bonjour", account), "bonjour");
    tool.button.onPress(account);
    assert.match(tool.buttonState.label, /^Désactiver/);
    assert.equal(tool.transform("bonjour", account), "ruojnob");
    assert.equal(tool.transform("bonjour", { ...account, channelId: otherAccount.currentUserId }), "ruojnob");
    assert.equal(tool.transform("bonjour", otherAccount), "bonjour");
    assert.equal(tool.transform("bonjour", account), "bonjour");
    assert.equal(tool.buttonState.tint, null);

    tool.button.onPress(account);
    tool.switchAccount();
    assert.equal(tool.transform("bonjour", account), "bonjour");
    tool.button.onPress(account);
    tool.set("talkInReverseEnabled", false);
    assert.equal(tool.button, undefined);
    tool.set("talkInReverseEnabled", true);
    assert.equal(tool.transform("bonjour", account), "bonjour");
    tool.storedSettings.talkInReverseEnabled = false;
    tool.refresh();
    assert.equal(tool.button, undefined);
});

test("the two transforms compose while preserving code, Discord syntax, and URLs", () => {
    const tool = fixture({ Unindent: { enabled: true }, TalkInReverse: { enabled: true } });
    tool.button.onPress(account);
    const draft = "avant `inline()` après\n```js\n  input()\n```\nbonjour <@222345678901234567> bonne nuit https://example.com";
    assert.equal(tool.transform(draft, account), "tnava `inline()` sèrpa\n```js\ninput()\n```\nruojnob <@222345678901234567> tiun ennob https://example.com");
    assert.equal(tool.transform("**bonjour**", account), "**bonjour**");
    assert.equal(tool.transform("moc.elpmaxe//:sptth", account), "moc.elpmaxe//:sptth");
    assert.equal(tool.transform("enoyreve@", account), "enoyreve@");
});

function checkGraphemes(register) {
    const tool = fixture({ TalkInReverse: { enabled: true } }, register);
    tool.button.onPress(account);
    assert.equal(tool.transform("e\u0301👩🏽‍💻🇫🇷1️⃣", account), "1️⃣🇫🇷👩🏽‍💻e\u0301");
    assert.equal(tool.transform("a\r\nb", account), "b\r\na");
    return tool;
}

test("grapheme reversal keeps emoji, accents, and CRLF intact with Intl.Segmenter", () => {
    checkGraphemes(registerOutgoingTextTools);
});

test("grapheme reversal works without Intl and leaves unsupported scripts unchanged", async () => {
    const { outputFiles } = await build({
        entryPoints: [fileURLToPath(new URL("../outgoing-text.mts", import.meta.url))],
        format: "iife",
        globalName: "outgoingText",
        bundle: true,
        write: false
    });
    const namespace = runInNewContext(`${outputFiles[0].text}; outgoingText`, { Intl: undefined });
    const tool = checkGraphemes(namespace.registerOutgoingTextTools);
    assert.equal(tool.transform("क्‍ष नमस्ते", account), "क्‍ष नमस्ते");
});
