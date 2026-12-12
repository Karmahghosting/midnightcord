/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerGoogleThat } from "../google-that.mts";

const firstAccount = "123456789012345678";
const secondAccount = "234567890123456789";

function fixture({ enabled = true, choose = () => -1 } = {}) {
    let command, switchAccount, unload;
    const settings = {};
    const previews = [];
    const copied = [];
    const module = registerGoogleThat({
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                assert.equal(schema.googleThatEngine.options.length, 10);
                assert.equal(schema.googleThatFormat.options.length, 4);
                return settings;
            }
        },
        commands: { register(registered) { command = registered; } },
        ui: {
            async showSheet(options) { previews.push(options); return choose(); },
            copy(url) { copied.push(url); }
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled });
    return {
        command, module, settings, previews, copied, switchAccount, unload,
        async run(query, currentUserId = firstAccount) {
            const replies = [];
            assert.equal(await command.execute("ignored raw options", {
                currentUserId, options: { query }, reply(text) { replies.push(text); return "local-id"; }
            }), undefined, "a returned text would post to the channel");
            return replies;
        }
    };
}

test("only registers on the public command and sheet surfaces and requires opt-in", async () => {
    const noUi = { settings: { define() { assert.fail(); } }, commands: { register() { assert.fail(); } } };
    assert.equal(registerGoogleThat(noUi), undefined);
    const { command, module, settings, run, previews, copied } = fixture({ enabled: false });
    assert.equal(command.name, "midnightcord-googlethat");
    assert.equal(module.title, "GoogleThat");
    assert.match((await run("test"))[0], /Active GoogleThat/);
    assert.deepEqual(previews, []);
    settings.googleThatEnabled = true;
    await run("test");
    assert.equal(previews[0].text, "https://www.google.com/search?q=test");
    assert.deepEqual(copied, []);
});

test("retains the original engine URLs and reads the native engine setting live", async () => {
    const { run, previews, settings } = fixture();
    for (const [engine, base] of [
        ["Google", "https://www.google.com/search?q="],
        ["Bing", "https://www.bing.com/search?q="],
        ["Yahoo", "https://search.yahoo.com/search?p="],
        ["DuckDuckGo", "https://duckduckgo.com/?q="],
        ["Baidu", "https://www.baidu.com/s?wd="],
        ["Yandex", "https://yandex.com/search/?text="],
        ["Ecosia", "https://www.ecosia.org/search?q="],
        ["Ask", "https://www.ask.com/web?q="],
        ["AOL", "https://search.aol.com/aol/search?q="],
        ["LetMeGoogleThatForYou", "https://letmegooglethat.com/?q="],
        ["__proto__", "https://www.google.com/search?q="]
    ]) {
        settings.googleThatEngine = engine;
        await run(" cinéma & vidéo#1 ");
        assert.equal(previews.at(-1).text, base + "cin%C3%A9ma%20%26%20vid%C3%A9o%231");
    }
});

test("preserves link and suppress-preview forms without letting the query change Markdown structure", async () => {
    const { run, previews, settings, copied } = fixture({ choose: () => 0 });
    const base = "https://www.google.com/search?q=";
    const query = "document [x](y)";
    const url = base + "document%20%5Bx%5D%28y%29";
    for (const [format, result] of [
        ["url", url],
        ["no-embed", `<${url}>`],
        ["hyperlink", `[document \\[x\\](y)](${url})`],
        ["hyperlink-no-embed", `[document \\[x\\](y)](<${url}>)`]
    ]) {
        settings.googleThatFormat = format;
        assert.deepEqual(await run(query), ["Lien de recherche copié."]);
        assert.equal(previews.at(-1).text, result);
        assert.equal(previews.at(-1).monospace, true);
        assert.equal(copied.at(-1), result);
    }
});

test("rejects malformed or oversized queries and discards stale clipboard requests", async () => {
    const { run, previews } = fixture();
    for (const query of [[], "   ", "a\nb", "\uD800", "x".repeat(257), "丁".repeat(256)]) {
        assert.equal((await run(query)).length, 1);
    }
    assert.deepEqual(previews, []);
    for (const change of [
        view => view.switchAccount(secondAccount),
        view => view.unload(),
        view => { view.settings.googleThatEnabled = false; }
    ]) {
        let resume;
        const view = fixture({ choose: () => new Promise(resolve => { resume = resolve; }) });
        const action = view.run("test");
        change(view);
        resume(0);
        assert.deepEqual(await action, []);
        assert.deepEqual(view.copied, []);
    }
});


function nativeFixture({ enabled = true, nativeClose = true } = {}) {
    const place = { currentUserId: firstAccount };
    const settings = {};
    const pages = [];
    const copied = [];
    const notices = [];
    let schema, switched, cleanup;
    const host = {
        settings: { define(spec) {
            schema = spec;
            for (const [key, option] of Object.entries(spec)) settings[key] = option.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            supportsRevocablePageInput: true,
            ...(nativeClose && { supportsRevocablePageOnClose: true }),
            openRevocablePage(options) {
                const page = { ...options, revoked: false, revoke() { this.revoked = true; this.onClose(); } };
                pages.push(page);
                return page;
            },
            copy: value => copied.push(value),
            toast: value => notices.push(value),
            openUrl() { assert.fail("Preparing a link must not open it"); }
        },
        fetch() { assert.fail("Preparing a link must not send the search to a provider"); },
        onAccountSwitch(handler) { switched = handler; },
        onUnload(handler) { cleanup = handler; }
    };
    const module = registerGoogleThat(host, { enabled, defaultEngine: "DuckDuckGo" });
    return {
        module, pages, copied, notices, place,
        get schema() { return schema; },
        input() { return pages.at(-1).sections.find(section => section.type === "input"); },
        buttons() { return pages.at(-1).sections.find(section => section.type === "buttons").buttons; },
        change(key, value) { settings[key] = value; schema[key].onChange(); },
        switchTo(value) { place.currentUserId = value; switched(value); },
        unload() { cleanup(); }
    };
}

test("opens an account-scoped link generator from Settings and Backpack without commands", () => {
    const f = nativeFixture({ enabled: false });
    assert.equal(f.module.title, "GoogleThat");
    assert.deepEqual(f.module.buttons, []);
    f.schema.googleThatOpen.onPress();
    assert.deepEqual(f.pages, []);
    f.change("googleThatEnabled", true);
    assert.equal(f.module.buttons[0].label, f.schema.googleThatOpen.title);
    f.schema.googleThatOpen.onPress();
    assert.equal(f.input().maxLength, 256);
    assert.equal(f.input().initial, "");
    f.input().onSubmit(" café & audio ");
    const preview = f.pages[1];
    assert.equal(f.pages[0].revoked, true);
    assert.deepEqual(preview.sections[0], {
        type: "code", text: "https://duckduckgo.com/?q=caf%C3%A9%20%26%20audio", monospace: true
    });
    assert.deepEqual(f.copied, []);
    f.buttons()[0].onPress();
    assert.deepEqual(f.copied, [preview.sections[0].text]);
    const oldCopy = f.buttons()[0];
    f.buttons()[1].onPress();
    assert.equal(preview.revoked, true);
    assert.equal(f.input().initial, "café & audio");
    oldCopy.onPress();
    assert.equal(f.copied.length, 1);
    f.module.buttons[0].onPress();
    assert.equal(f.input().initial, "");
});

test("reuses engine and format choices and leaves the input page available after an invalid query", () => {
    const f = nativeFixture();
    f.change("googleThatEngine", "Ecosia");
    f.change("googleThatFormat", "hyperlink-no-embed");
    f.module.buttons[0].onPress();
    const input = f.input();
    for (const malformed of [[], " ", "ligne\nseconde", "\uD800", "x".repeat(257), "丁".repeat(256)]) {
        input.onSubmit(malformed);
    }
    assert.equal(f.pages.length, 1);
    assert.equal(f.notices.length, 6);
    assert.deepEqual(f.copied, []);
    input.onSubmit("musique [live]");
    const preview = f.pages.at(-1).sections[0].text;
    assert.equal(preview, "[musique \\[live\\]](<https://www.ecosia.org/search?q=musique%20%5Blive%5D>)");
    f.buttons()[0].onPress();
    assert.deepEqual(f.copied, [preview]);
});

test("revokes native input and copy when a page closes, settings change or the active account changes", () => {
    for (const ending of [
        f => f.pages.at(-1).onClose(),
        f => { f.place.currentUserId = secondAccount; },
        f => { f.switchTo(secondAccount); f.switchTo(firstAccount); },
        f => { f.change("googleThatEnabled", false); f.change("googleThatEnabled", true); },
        f => { f.change("googleThatEngine", "Bing"); },
        f => { f.change("googleThatFormat", "no-embed"); },
        f => { f.unload(); }
    ]) {
        const f = nativeFixture();
        f.module.buttons[0].onPress();
        const input = f.input();
        input.onSubmit("premier lien");
        const copy = f.buttons()[0];
        ending(f);
        input.onSubmit("aucune page");
        copy.onPress();
        assert.equal(f.pages.length, 2);
        assert.deepEqual(f.copied, []);
    }
});

test("omits a native-only generator when the runtime cannot revoke callbacks after dismissal", () => {
    const f = nativeFixture({ nativeClose: false });
    assert.equal(f.module, undefined);
    assert.equal(f.schema, undefined);
    assert.deepEqual(f.pages, []);
});
