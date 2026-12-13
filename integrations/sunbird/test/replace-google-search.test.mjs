/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerReplaceGoogleSearch } from "../replace-google-search.mts";

const currentUserId = "123456789012345679";
const secondUserId = "234567890123456789";
const guildId = "323456789012345679";
const channelId = "423456789012345679";
const otherChannel = "523456789012345679";
const messageId = "623456789012345679";
const localKey = "mcc1-" + "A".repeat(43);
const makeContext = (content, extra = {}) => ({ currentUserId, channelId, guildId, messageId,
    message: { id: messageId, channel_id: channelId, guild_id: guildId, content }, ...extra });

function fixture(defaults, overrides = {}) {
    let place = { currentUserId, channelId, guildId };
    let menu, schema, switchAccount, unload;
    let removals = 0;
    const values = {};
    const pages = [];
    const navigation = [];
    const notices = [];
    const host = {
        ui: {
            supportsRevocablePageInput: true,
            supportsRevocablePageOnClose: true,
            addMessageAction(options) {
                menu = options;
                return () => { removals++; };
            },
            currentPlace: () => place,
            openRevocablePage(options) {
                const page = { ...options, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; page.onClose(); } };
            },
            openUrl(url) { navigation.push(url); },
            toast(text) { notices.push(text); },
            ...overrides
        },
        settings: { define(spec) {
            schema = spec;
            for (const [key, field] of Object.entries(spec)) values[key] = field.default;
            return values;
        } },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerReplaceGoogleSearch(host, defaults);
    return {
        module, menu, schema, values, pages, navigation, notices, unload, switchAccount,
        setPlace(next) { place = next; },
        setting(name, value) { values[name] = value; schema[name].onChange(); },
        click(context) { if (menu.visible(context)) menu.onPress(context); },
        input() { return pages.at(-1)?.sections.find(section => section.type === "input"); },
        button(label) { return pages.at(-1)?.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label); },
        removed: () => removals
    };
}

test("the native message search needs explicit settings opt-in and a matching visible message", () => {
    const unsupported = fixture({ enabled: true }, { supportsRevocablePageInput: undefined });
    assert.equal(unsupported.module, undefined);
    assert.equal(unsupported.schema, undefined);
    const f = fixture();
    const context = makeContext("Un texte");
    assert.equal(f.module.title, "ReplaceGoogleSearch");
    assert.equal(f.menu.visible(context), false);
    f.menu.onPress(context);
    assert.equal(f.pages.length, 0);
    f.setting("replaceGoogleSearchEnabled", true);
    assert.equal(f.menu.visible(context), true);
    for (const other of [
        { ...context, currentUserId: secondUserId },
        { ...context, currentUserId: null },
        { ...context, channelId: otherChannel },
        { ...context, guildId: otherChannel },
        { ...context, messageId: otherChannel },
        { ...context, message: undefined },
        { ...context, message: { ...context.message, redacted: true } },
        { ...context, message: { ...context.message, flags: 1 << 6 } }
    ]) {
        assert.equal(f.menu.visible(other), false);
        f.menu.onPress(other);
    }
    assert.equal(f.pages.length, 0);
    f.menu.onPress(context);
    assert.equal(f.pages.length, 0, "a press without a matching visible row is ignored");
});

test("edits the visible excerpt and navigates to the selected engine only after showing the exact request", () => {
    const f = fixture({ enabled: true });
    f.click(makeContext("cinéma ||confidentiel|| `console` <@123456789012345679> https://example.net/private vidéo"));
    assert.equal(f.input().initial, "cinéma vidéo");
    f.input().onSubmit("cinéma & vidéo #1");
    assert.deepEqual(f.navigation, []);
    f.button("Brave").onPress();
    assert.equal(f.pages.at(-1).title, "Confirmer la recherche");
    assert.match(f.pages.at(-1).sections[0].text, /Brave \(search\.brave\.com\)[\s\S]*cinéma & vidéo #1/u);
    assert.deepEqual(f.navigation, []);
    const confirm = f.button("Ouvrir la recherche");
    confirm.onPress();
    confirm.onPress();
    assert.deepEqual(f.navigation, ["https://search.brave.com/search?q=cin%C3%A9ma%20%26%20vid%C3%A9o%20%231"]);
    assert.ok(f.pages.every(page => page.revoked));
});

test("starts direct messages and sensitive server excerpts with an empty query", () => {
    const f = fixture({ enabled: true, replacementEngine: "DuckDuckGo" });
    f.setPlace({ currentUserId, channelId });
    const content = "Infos privées";
    f.click(makeContext(content, { guildId: null, message: { id: messageId, channel_id: channelId, content } }));
    assert.equal(f.input().initial, "");
    f.setPlace({ currentUserId, channelId, guildId });
    for (const unsafe of [
        localKey, "||caché||", "[lien](https://example.net/path?token=secret)",
        "cinéma ".repeat(35) + localKey, "Un peu de texte ||" + localKey + "||"
    ]) {
        f.click(makeContext(unsafe));
        assert.equal(f.input().initial, "");
    }
    const currentInput = f.input();
    currentInput.onSubmit(localKey);
    currentInput.onSubmit("clé API\nprivée");
    assert.equal(f.notices.length, 2);
    assert.equal(f.pages.at(-1).title, "Rechercher le texte sur le Web");
    assert.deepEqual(f.navigation, []);
});

test("confirms the precise custom HTTPS origin and rejects ambiguous or invalid engine prefixes", () => {
    const f = fixture({ enabled: true, replacementEngine: "custom", customEngineName: "Mon moteur",
        customEngineURL: "https://example.net/search?language=fr&q=" });
    f.click(makeContext("Un texte"));
    f.input().onSubmit("téléphone?test=1");
    assert.match(f.pages.at(-1).sections[0].text, /Mon moteur \(personnalisé\) \(example\.net\)/u);
    f.button("Ouvrir la recherche").onPress();
    assert.deepEqual(f.navigation, ["https://example.net/search?language=fr&q=t%C3%A9l%C3%A9phone%3Ftest%3D1"]);
    for (const unsafe of [
        "http://example.net?q=", "javascript:alert(", "https://trusted.example@unexpected.example/?q=",
        "https://example.net/search?%2Gkey=aa&q=", "https://example.net/search?query=start", "https://example.net/#q="
    ]) {
        f.setting("replaceGoogleSearchCustomEngineUrl", unsafe);
        f.click(makeContext("Un texte"));
        f.input().onSubmit("texte");
        assert.equal(f.pages.at(-1).title, "Choisir un moteur de recherche", unsafe);
        assert.equal(f.button("Mon moteur (personnalisé)"), undefined, unsafe);
    }
    assert.equal(f.navigation.length, 1);
});

test("invalidates old search clicks on close, account switch, navigation, settings change and unload", () => {
    for (const invalidate of [
        f => f.pages.at(-1).onClose(),
        f => { f.switchAccount(secondUserId); f.switchAccount(currentUserId); },
        f => f.setPlace({ currentUserId, channelId: otherChannel, guildId }),
        f => f.setting("replaceGoogleSearchEngine", "Bing"),
        f => f.unload()
    ]) {
        const f = fixture({ enabled: true, replacementEngine: "Google" });
        f.click(makeContext("Texte public"));
        f.input().onSubmit("Un mot");
        const confirm = f.button("Ouvrir la recherche");
        invalidate(f);
        confirm.onPress();
        assert.deepEqual(f.navigation, []);
    }
    const closed = fixture({ enabled: true });
    closed.unload();
    assert.equal(closed.removed(), 1);
});
