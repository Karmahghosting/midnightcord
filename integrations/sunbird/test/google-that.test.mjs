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
