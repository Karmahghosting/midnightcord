/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerCopyEmojiMarkdown } from "../copy-emoji-markdown.mts";

const messageId = "123456789012345678";
const userId = "234567890123456789";
const nextUser = "345678901234567890";
const staticEmoji = "<:Duck_2:456789012345678901>";
const channelId = "623456789012345678";
const guildId = "723456789012345678";
const animated = "<a:wiggle:5678901234567890123>";

function context(content, currentUserId = userId) {
    return { messageId, currentUserId, message: { id: messageId, content } };
}

function fixture(defaults, scoped = false, picker) {
    const settings = { copyEmojiMarkdownEnabled: undefined };
    const copied = [];
    const actions = [];
    const removed = [];
    const place = { channelId, guildId, currentUserId: userId };
    const toasts = [];
    let schema, switchAccount, unload, menu;
    const module = registerCopyEmojiMarkdown({
        discord: picker?.discord,
        settings: {
            define(definitions) {
                schema = definitions;
                assert.equal(schema.copyEmojiMarkdownEnabled.type, "switch");
                settings.copyEmojiMarkdownEnabled = schema.copyEmojiMarkdownEnabled.default;
                settings.copyEmojiMarkdownUnicode = schema.copyEmojiMarkdownUnicode?.default;
                return settings;
            }
        },
        ui: {
            addMenuAction(spec) { menu = spec; return () => { menu = undefined; }; },
            choose: picker?.choose,
            ...(scoped && { currentPlace: () => ({ ...place }) }),
            addMessageAction(options) {
                actions.push(options);
                return () => { removed.push(options.label); };
            },
            copy(text) { copied.push(text); },
            toast(text) { toasts.push(text); }
        },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; }
    }, defaults);
    return { module, settings, schema, copied, toasts, action: actions[0], unicode: actions[1], place, removed, switchAccount, unload,
        get menu() { return menu; } };
}

const server = { target: "guild", id: guildId, guildId, currentUserId: userId };
const emoji = { name: "wiggle", animated: true, id: "5678901234567890123" };
const flush = () => new Promise(resolve => setImmediate(resolve));
function picker(rows, choose) {
    const reads = [];
    const f = fixture({ enabled: true }, true, {
        discord: {
            canReadForForeground: path => path === `/guilds/${guildId}/emojis`,
            async getForForeground(...args) {
                reads.push(args);
                return { status: 200, text: () => JSON.stringify(rows) };
            }
        }, choose
    });
    return { f, reads };
}

test("the active server menu lists only available emojis on demand and copies a selected animated code", async () => {
    const rows = Array.from({ length: 16 }, (_, i) => ({ name: "duck_" + i, id: String(10000000000000000n + BigInt(i)) }));
    rows.push(emoji, { ...emoji, id: userId, available: false }, { id: nextUser, name: "bad:name" });
    const pages = [];
    const { f, reads } = picker(rows, async view => { pages.push(view); return pages.length === 1 ? 16 : 0; });
    assert.equal(f.menu.visible({ ...server, id: nextUser }), false);
    assert.equal(f.menu.visible(server), true);
    assert.deepEqual(reads, []);
    f.menu.onPress(server);
    await flush();
    assert.deepEqual(reads, [[userId, `/guilds/${guildId}/emojis`]]);
    assert.equal(pages[0].options[16], "Page suivante");
    assert.equal(pages[1].options.length, 2);
    assert.deepEqual(f.copied, [animated]);
    f.unload();
    assert.equal(f.menu, undefined);
});

test("a stale picker or an ambiguous server list cannot modify the clipboard", async () => {
    for (const change of ["disable", "switch", "move", "unload", "cancel", "duplicate", "mismatch"]) {
        const gate = Promise.withResolvers();
        const { f } = picker(change === "duplicate" ? [emoji, emoji] : [emoji], () => gate.promise);
        assert.ok(f.menu.visible(server));
        f.menu.onPress(change === "mismatch" ? { ...server, currentUserId: nextUser } : server);
        await flush();
        if (change === "disable") f.schema.copyEmojiMarkdownEnabled.onChange();
        if (change === "switch") { f.switchAccount(nextUser); f.switchAccount(userId); }
        if (change === "move") f.place.channelId = nextUser;
        if (change === "unload") f.unload();
        gate.resolve(change === "cancel" ? -1 : 0);
        await flush();
        assert.deepEqual(f.copied, []);
    }
});

test("the action is disabled unless opted in or previously enabled", () => {
    const ctx = context(staticEmoji);
    const disabled = fixture();
    assert.equal(disabled.action.visible(ctx), false);
    disabled.action.onPress(ctx);
    assert.deepEqual(disabled.copied, []);
    assert.equal(fixture({ enabled: true }).action.visible(ctx), true);
    assert.equal(fixture({ enabled: "true" }).action.visible(ctx), false);
});

test("copies one custom emoji without any surrounding message text", () => {
    const { action, copied, toasts } = fixture({ enabled: true });
    const ctx = context(`Bonjour ${staticEmoji} !`);
    assert.equal(action.visible(ctx), true);
    action.onPress(ctx);
    assert.deepEqual(copied, [staticEmoji]);
    assert.equal(toasts.length, 1);
});

test("normalizes name suffixes, keeps animation and preserves emoji order and repetition", () => {
    const { action, copied } = fixture({ enabled: true });
    const disambiguated = animated.replace("wiggle:", "wiggle~12:");
    action.onPress(context(`${staticEmoji} 🥳\n${disambiguated} encore ${staticEmoji}`));
    assert.deepEqual(copied, [`${staticEmoji} ${animated} ${staticEmoji}`]);
});

test("does not offer or copy malformed, unrelated, oversized or unavailable content", () => {
    const { action, copied, toasts } = fixture({ enabled: true });
    const contexts = [
        context("👋 :wave: <@456789012345678901> <t:1716425000:R>"),
        context("<:bad-name:456789012345678901> <:bad:12345> <:bad:456789012345678901234>"),
        context("a".repeat(32_000) + staticEmoji),
        { messageId, currentUserId: userId },
        { ...context(staticEmoji), messageId: nextUser }
    ];
    for (const ctx of contexts) {
        assert.equal(action.visible(ctx), false);
        action.onPress(ctx);
    }
    assert.deepEqual(copied, []);
    assert.deepEqual(toasts, []);
});

test("checks the live preference and ignores previous-account or unloaded callbacks", () => {
    const { action, copied, settings, switchAccount, unload } = fixture({ enabled: true });
    const old = context(staticEmoji);
    assert.equal(action.visible(old), true);
    settings.copyEmojiMarkdownEnabled = false;
    action.onPress(old);
    settings.copyEmojiMarkdownEnabled = true;
    switchAccount(nextUser);
    action.onPress(old);
    assert.equal(action.visible(old), false);
    assert.equal(action.visible(context(animated, nextUser)), true);
    unload();
    action.onPress(context(animated, nextUser));
    assert.deepEqual(copied, []);
});

function scopedContext(content, patch = {}, messagePatch = {}) {
    return {
        ...context(content), channelId, guildId, ...patch,
        message: { ...context(content).message, channel_id: channelId, guild_id: guildId, type: 0, ...messagePatch }
    };
}

test("Unicode defaults on with the plugin and keeps custom Markdown separate", () => {
    const f = fixture({ enabled: true }, true);
    assert.equal(f.schema.copyEmojiMarkdownUnicode.default, true);
    assert.equal(f.unicode.label, "Copier les émojis Unicode");
    const ctx = scopedContext("Bonjour " + staticEmoji + " 👋 puis 🌈 !");
    assert.equal(f.action.visible(ctx), true);
    assert.equal(f.unicode.visible(ctx), true);
    f.action.onPress(ctx);
    f.unicode.onPress(ctx);
    assert.deepEqual(f.copied, [staticEmoji, "👋 🌈"]);
    assert.equal(fixture({ enabled: true }).unicode, undefined);
});

test("copies complete Unicode clusters in order, preserving modifiers, flags, keycaps and ZWJ", () => {
    const f = fixture({ enabled: true }, true);
    const scotland = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}";
    const all = ["👩🏽‍💻", "🏳️‍🌈", "🇫🇷", "1️⃣", "🫠", "❤️", scotland, "🇨🇦", "👩🏽‍💻"];
    const ctx = scopedContext("prose " + all.join(" puis ") + " et les symboles © ☀ ©️");
    f.unicode.onPress(ctx);
    assert.deepEqual(f.copied, [all.join(" ") + " ©️"]);
});

test("both copy actions skip code, escaped tokens, opaque URLs and spoilers while retaining visible neighbors", () => {
    const f = fixture({ enabled: true }, true);
    const hidden = "<:hidden:678901234567890123>";
    const ctx = scopedContext(
        `${staticEmoji} 😀 \x60${hidden} 😶\x60 ||${hidden} 🤫 \x60|| ${hidden}\x60|| \\${hidden} https://example.invalid/${hidden} ${animated} 🌈`
    );
    assert.equal(f.action.visible(ctx), true);
    f.action.onPress(ctx);
    f.unicode.onPress(ctx);
    assert.deepEqual(f.copied, [`${staticEmoji} ${animated}`, "😀 🌈"]);
});

test("custom Markdown copy checks the visible message and current native account", () => {
    const f = fixture({ enabled: true }, true);
    const rejected = [
        scopedContext(staticEmoji, { currentUserId: nextUser }),
        scopedContext(staticEmoji, {}, { channel_id: nextUser }),
        scopedContext(staticEmoji, {}, { flags: 1 << 14 }),
        scopedContext(staticEmoji, {}, { deleted_at: "2026-12-13" }),
        scopedContext("<:invalid:18446744073709551616>")
    ];
    for (const ctx of rejected) {
        assert.equal(f.action.visible(ctx), false);
        f.action.onPress(ctx);
    }
    assert.deepEqual(f.copied, []);
});

test("omits spoilers, escaped text, URL contents, code, shortcodes and text-style symbols", () => {
    const f = fixture({ enabled: true }, true);
    f.unicode.onPress(scopedContext("😀 ||🤫|| \\😂 https://example.invalid/🤭 :wave: © ☀ 👋\uFE0E"));
    assert.deepEqual(f.copied, ["😀"]);
    for (const text of [
        "||🙈", "\x60😶\x60", "\x60\x60\x60text\n👻\n\x60\x60\x60", "[lien](https://example.invalid/🙉)",
        "🇫", "🏽", "www.example.invalid/🙊", ":wave:"
    ]) {
        assert.equal(f.unicode.visible(scopedContext(text)), false);
        f.unicode.onPress(scopedContext(text));
    }
    assert.deepEqual(f.copied, ["😀"]);
});

test("uses the current account and exact native message scope and suppresses hidden or stale data", () => {
    const f = fixture({ enabled: true }, true);
    const visible = scopedContext("👋", {}, { type: 19 });
    assert.equal(f.unicode.visible(visible), true);
    for (const ctx of [
        scopedContext("👋", { currentUserId: nextUser }),
        scopedContext("👋", { channelId: nextUser }),
        scopedContext("👋", { guildId: nextUser }),
        scopedContext("👋", {}, { channel_id: nextUser }),
        scopedContext("👋", {}, { guild_id: nextUser }),
        scopedContext("👋", {}, { type: 6 }),
        scopedContext("👋", {}, { flags: 1 << 6 }),
        scopedContext("👋", {}, { deleted_at: "2026-01-01" }),
        scopedContext("👋", {}, { redacted: true }),
        scopedContext("a".repeat(8_000) + "👋")
    ]) {
        assert.equal(f.unicode.visible(ctx), false);
        f.unicode.onPress(ctx);
    }
    f.place.channelId = nextUser;
    f.unicode.onPress(visible);
    f.place.channelId = channelId;
    f.switchAccount(nextUser);
    f.unicode.onPress(visible);
    f.unload();
    f.unicode.onPress(visible);
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.removed, ["Copier les émojis en Markdown", "Copier les émojis Unicode"]);
});

test("preference changes affect the Unicode action without disturbing custom codes", () => {
    const f = fixture({ enabled: true, copyUnicode: false }, true);
    const ctx = scopedContext("😃 " + staticEmoji);
    assert.equal(f.schema.copyEmojiMarkdownUnicode.default, false);
    assert.equal(f.unicode.visible(ctx), false);
    f.unicode.onPress(ctx);
    f.action.onPress(ctx);
    assert.deepEqual(f.copied, [staticEmoji]);
    f.settings.copyEmojiMarkdownUnicode = true;
    f.unicode.onPress(ctx);
    assert.deepEqual(f.copied, [staticEmoji, "😃"]);
    f.settings.copyEmojiMarkdownEnabled = false;
    f.unicode.onPress(ctx);
    assert.deepEqual(f.copied, [staticEmoji, "😃"]);
});

test("caps Unicode clipboard output on long repeated emoji sequences", () => {
    const f = fixture({ enabled: true }, true);
    f.unicode.onPress(scopedContext("🧑🏿‍🚒 ".repeat(1_000)));
    assert.equal(f.copied[0]?.split(" ").length, 64);
});
