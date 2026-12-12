/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerWordBomb } from "../word-bomb.mts";

const account = "123456789012345679";
const otherAccount = "223456789012345679";
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").join(" ");
const encode = value => new TextEncoder().encode(value);

function fixture({ enabled, nativeInput = true, nativeClose = true, withPicker = true, choose, sleep } = {}) {
    const pages = [];
    const clipboard = [];
    const notices = [];
    const settings = {};
    let selectedAccount = account;
    let schema, switched, unload;
    const plugin = registerWordBomb({
        settings: { define(spec) {
            schema = spec;
            for (const [key, field] of Object.entries(spec)) settings[key] = field.default;
            return settings;
        } },
        ui: {
            supportsRevocablePageInput: nativeInput,
            supportsRevocablePageOnClose: nativeClose,
            currentPlace: () => ({ currentUserId: selectedAccount }),
            copy(text) { clipboard.push(text); },
            toast(text) { notices.push(text); },
            ...(withPicker && { async chooseLocalFile(options) {
                assert.equal(options.maxBytes, 6 * 1024 * 1024);
                return choose?.();
            } }),
            openRevocablePage(options) {
                const page = { ...options, revoked: false, revoke() { page.revoked = true; } };
                pages.push(page);
                return page;
            }
        },
        sleep: sleep ?? (() => Promise.resolve()),
        onAccountSwitch(handler) { switched = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled });
    const page = () => pages.at(-1);
    const input = () => page()?.sections.find(section => section.type === "input");
    const buttons = () => page()?.sections.flatMap(section => section.buttons ?? []) ?? [];
    return {
        plugin, schema, pages, clipboard, notices, page, input, buttons,
        get letters() { return page().sections.find(section => section.title === "Lettres restantes").text; },
        get suggestions() { return buttons().map(button => button.label).filter(label => label.startsWith("Copier ")).map(label => label.slice(7)); },
        settingsOpen() { schema.wordBombOpen.onPress(); },
        backpackOpen() { plugin.buttons[0].onPress(); },
        async submit(syllable) { input().onSubmit(syllable); await setImmediate(); },
        async press(label) {
            const button = buttons().find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
            await setImmediate();
        },
        configure(key, value) { settings[key] = value; schema[key].onChange(); },
        switchTo(value) { selectedAccount = value; switched(value); },
        unload() { unload(); }
    };
}

test("WordBomb is opt-in from settings, launches in Backpack, and works from the included French dictionary", async () => {
    const f = fixture({ withPicker: false });
    f.settingsOpen();
    assert.equal(f.pages.length, 0);
    assert.deepEqual(f.plugin.buttons, []);
    f.configure("wordBombEnabled", true);
    assert.equal(f.plugin.buttons[0].label, "Ouvrir WordBomb");
    f.backpackOpen();
    assert.equal(f.page().title, "WordBomb");
    assert.equal(f.letters, alphabet);
    assert.equal(f.input().maxLength, 15);
    assert.equal(f.buttons().length, 0);
    await f.submit("A B");
    assert.equal(f.pages.length, 1);
    await f.submit("CHÂ");
    assert.equal(f.input().initial, "châ");
    assert.equal(f.suggestions.length, 5);
    assert.ok(f.suggestions.every(word => word.normalize("NFD").replace(/\p{M}/gu, "").includes("cha")));
    assert.match(f.suggestions.join(" "), /cha/u);
    assert.deepEqual(f.clipboard, []);
    await f.submit("E\u0301CH");
    assert.equal(f.input().initial, "éch");
    assert.ok(f.suggestions.length);
    assert.equal(f.pages[0].revoked, true);
});

test("copies a local suggestion, restores the exact alphabet on rejection, and retries the same syllable", async () => {
    const bytes = encode("chat\nchat\0\nchats\rchaleur fiche\nchandelle\r\nchanson\nchacal\nchâtaigne\ncharmant");
    const f = fixture({ enabled: true, choose: () => bytes });
    f.settingsOpen();
    await f.press("Importer un dictionnaire");
    assert.ok(bytes.every(byte => byte === 0));
    assert.equal(f.notices.at(-1), "Dictionnaire local chargé · 8 mots.");
    await f.submit("CHAT");
    assert.ok(f.suggestions.includes("chat"));
    await f.press("Copier chat");
    assert.deepEqual(f.clipboard, ["chat"]);
    assert.equal(f.letters, alphabet.split(" ").filter(letter => !"CHAT".includes(letter)).join(" "));
    assert.ok(!f.suggestions.includes("chat"));
    await f.press("Écarter le dernier mot");
    assert.equal(f.letters, alphabet);
    assert.ok(!f.suggestions.includes("chat"));
    const first = f.suggestions;
    await f.press("Autres suggestions");
    assert.ok(f.suggestions.every(word => !first.includes(word)));
    await f.submit("CHA");
    assert.ok(first.some(word => f.suggestions.includes(word)), "rerolls only skip suggestions for the selected syllable");
    assert.ok(!f.suggestions.includes("chat"), "rejections remain active for this game");
    await f.press("Réinitialiser la partie");
    assert.equal(f.letters, alphabet);
    await f.submit("CHAT");
    assert.ok(f.suggestions.includes("chat"));
});

test("keeps the existing dictionary after a failed picker and applies the exact Classic difficulty lengths", async () => {
    let next;
    const f = fixture({ enabled: true, choose: () => next });
    f.settingsOpen();
    next = encode('["chat", "chanson", "chaleur", "chaleureusement", "charnellement", "voici une phrase", null]');
    await f.press("Importer un dictionnaire");
    assert.ok(next.every(byte => byte === 0));
    await f.submit("cha");
    assert.equal(f.suggestions.length, 5);
    next = new Uint8Array([0xc3, 0x28]);
    await f.press("Importer un dictionnaire");
    assert.ok(next.every(byte => byte === 0));
    assert.match(f.notices.at(-1), /texte UTF-8/);
    const opened = f.pages.length;
    next = null;
    await f.press("Importer un dictionnaire");
    assert.equal(f.pages.length, opened);
    f.configure("wordBombMode", "Noob");
    assert.equal(f.page().revoked, true);
    f.settingsOpen();
    await setImmediate();
    assert.deepEqual(new Set(f.suggestions), new Set(["chat", "chanson", "chaleur"]));
    f.configure("wordBombMode", "Pro");
    f.backpackOpen();
    await setImmediate();
    assert.deepEqual(new Set(f.suggestions), new Set(["chaleureusement", "charnellement"]));
    await f.press("Reprendre le dictionnaire inclus");
    assert.ok(!f.buttons().some(button => button.label === "Reprendre le dictionnaire inclus"));
    assert.ok(f.suggestions.every(word => word.length >= 13));
});

test("rejects account-stale picker and page callbacks, resets after switching back, and stops on unload", async () => {
    let finish;
    const f = fixture({ enabled: true, choose: () => new Promise(resolve => { finish = resolve; }) });
    f.settingsOpen();
    const previous = f.page();
    const oldInput = f.input();
    f.buttons().find(button => button.label === "Importer un dictionnaire").onPress();
    f.switchTo(otherAccount);
    assert.equal(previous.revoked, true);
    f.backpackOpen();
    const bytes = encode("chaleur");
    finish(bytes);
    oldInput.onSubmit("cha");
    await setImmediate();
    assert.ok(bytes.every(byte => byte === 0));
    assert.equal(f.notices.length, 0);
    assert.equal(f.pages.length, 2);
    assert.equal(f.input().initial, "");
    assert.equal(f.letters, alphabet);
    f.switchTo(account);
    f.settingsOpen();
    assert.equal(f.input().initial, "");
    f.unload();
    f.settingsOpen();
    assert.equal(f.pages.length, 3);
    assert.equal(f.page().revoked, true);
    assert.deepEqual(f.plugin.buttons, []);
    assert.deepEqual(f.clipboard, []);
});

test("cancels dictionary preparation on native dismissal or disabling before it can reopen the page", async () => {
    let release;
    const f = fixture({ enabled: true, sleep: () => new Promise(resolve => { release = resolve; }) });
    f.settingsOpen();
    f.input().onSubmit("cha");
    assert.equal(typeof release, "function");
    f.page().onClose();
    release();
    await setImmediate();
    assert.equal(f.pages.length, 1);
    f.settingsOpen();
    assert.equal(f.input().initial, "cha");
    f.input().onSubmit("cha");
    f.configure("wordBombEnabled", false);
    release();
    await setImmediate();
    assert.equal(f.pages.length, 2);
    assert.deepEqual(f.plugin.buttons, []);
    assert.equal(f.page().revoked, true);
});

test("requires native input and native dismissal callbacks", () => {
    assert.equal(fixture({ nativeInput: false }).plugin, undefined);
    assert.equal(fixture({ nativeClose: false }).plugin, undefined);
});
