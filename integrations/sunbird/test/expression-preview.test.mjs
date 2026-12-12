/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerExpressionPreview } from "../expression-preview.mts";

const account = "123456789012345678";
const other = "223456789012345678";
const channel = "323456789012345678";
const guild = "423456789012345678";
const message = "523456789012345678";
const emoji = "623456789012345678";
const emoji2 = "723456789012345678";
const gifSticker = "823456789012345678";
const apngSticker = "923456789012345678";
const hidden = "1234567890123456789";

function context(fields = {}, scope = {}) {
    return {
        currentUserId: account, channelId: channel, messageId: message,
        message: { id: message, channel_id: channel, guild_id: guild, type: 0, content: "<:visible:" + emoji + ">", ...fields },
        ...scope
    };
}

function fixture({ previewUrl = true } = {}) {
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const pages = [];
    const copied = [];
    const opened = [];
    const waits = [];
    const signals = new Map();
    const gateway = { messageUpdate: "messageUpdate", messageDelete: "messageDelete", messageDeleteBulk: "messageDeleteBulk" };
    const settings = { expressionPreviewEnabled: true };
    let schema, action, switchAccount, unload, removed = 0;
    const host = {
        gateway,
        on(signal, callback) { signals.set(signal, callback); },
        settings: { define(spec) {
            schema = spec.expressionPreviewEnabled;
            settings.expressionPreviewEnabled = schema.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(value) { action = value; return () => { removed++; }; },
            openRevocablePage(spec) {
                const shown = { ...spec, revoked: false };
                pages.push(shown);
                return { revoke() { shown.revoked = true; } };
            },
            copy(text) { copied.push(text); },
            ...(previewUrl && { openUrl(url) { opened.push(url); } })
        },
        sleep(ms) {
            assert.ok(ms > 0 && ms <= 1_000);
            return new Promise(resolve => waits.push(resolve));
        },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; }
    };
    return {
        host, place, pages, copied, opened, waits,
        get action() { return action; },
        set(enabled) { settings.expressionPreviewEnabled = enabled; schema.onChange(); },
        switchTo(id) { place.currentUserId = id; switchAccount(id); },
        change(signal, payload, accepted = true) { signals.get(signal)?.(payload, accepted); },
        unload() { unload(); },
        removed: () => removed,
        last: () => pages.at(-1),
        labels: page => page?.sections.flatMap(row => (row.buttons ?? []).map(button => button.label)),
        click(label, page = pages.at(-1)) {
            const button = page?.sections.flatMap(row => row.buttons ?? []).find(value => value.label === label);
            assert.ok(button, "Missing " + label);
            button.onPress();
        }
    };
}

test("requires native settings context and explicit selected-message and preview clicks", () => {
    const f = fixture();
    assert.equal(registerExpressionPreview({ ...f.host, ui: { ...f.host.ui, currentPlace: undefined } }), undefined);
    assert.equal(registerExpressionPreview(f.host).title, "Expressions du message");
    const selected = context();
    assert.equal(f.action.visible(selected), false);
    f.action.onPress(selected);
    assert.deepEqual(f.pages, []);
    f.set(true);

    assert.equal(f.action.visible(selected), true);
    assert.deepEqual(f.pages, []);
    f.action.onPress(selected);
    assert.equal(f.last().sections[0].title, ":visible:");
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.opened, []);
    f.click("Copier le lien");
    f.click("Aperçu dans le navigateur");
    f.click("Copier le code Markdown");
    const url = "https://cdn.discordapp.com/emojis/" + emoji + ".webp";
    assert.deepEqual(f.copied, [url, "<:visible:" + emoji + ">"]);
    assert.deepEqual(f.opened, [url]);
});

test("keeps expression order, deduplicates typed sources and uses only canonical Discord CDN urls", () => {
    const f = fixture();
    registerExpressionPreview(f.host, { enabled: true });
    const details = context({
        content: "<a:first~22:" + emoji + "> ||<:private:" + hidden + ">|| \\<:escaped:" + hidden + "> <:duplicate:" + emoji + "> 🧪",
        reactions: [
            { emoji: { id: emoji, name: "same", animated: true } },
            { emoji: { id: null, name: "❤️" } },
            { emoji: { id: emoji2, name: "reaction", animated: false, image: "https://example.invalid/token" } }
        ],
        sticker_items: [
            { id: gifSticker, name: "Vive Noël", format_type: 4, url: "https://example.invalid/raw" },
            { id: apngSticker, name: "Dégradé", format_type: 2 },
            { id: hidden, name: "Lottie", format_type: 3 }
        ],
        stickers: [{ id: gifSticker, name: "Duplicate", format_type: 1 }]
    });
    f.action.onPress(details);
    assert.deepEqual(f.labels(f.last()), [":first: · WebP animé", ":reaction: · WebP", "Vive Noël · GIF", "Dégradé · APNG"]);
    f.click(":first: · WebP animé");
    f.click("Copier le lien");
    f.click("Autres expressions");
    f.click("Vive Noël · GIF");
    f.click("Copier le lien");
    f.click("Autres expressions");
    f.click("Dégradé · APNG");
    f.click("Copier le lien");
    assert.deepEqual(f.copied, [
        "https://cdn.discordapp.com/emojis/" + emoji + ".webp?animated=true",
        "https://media.discordapp.net/stickers/" + gifSticker + ".gif",
        "https://cdn.discordapp.com/stickers/" + apngSticker + ".png"
    ]);
    assert.deepEqual(f.opened, []);
});

test("hides other scopes and invisible or unproven expressions", () => {
    const f = fixture({ previewUrl: false });
    registerExpressionPreview(f.host, { enabled: true });
    const token = "<:hidden:" + emoji + ">";
    for (const ctx of [
        context({ channel_id: other }), context({}, { channelId: other }), context({}, { currentUserId: other }),
        context({ id: other }), context({ guild_id: other }), context({ deleted: true }),
        context({ flags: 1 << 6 }), context({ flags: 1 << 7 }), context({ flags: 1 << 14 }), context({ flags: 1 << 15 }),
        context({ type: 7 }), context({ content: "||" + token + "||" }),
        context({ content: "\x60" + token + "\x60" }), context({ content: "[link](https://example.invalid/" + token + ")" }),
        context({ content: "\\" + token }), context({ content: "<:bad:18446744073709551616>" }),
        context({ content: "https://cdn.discordapp.com/emojis/" + emoji + ".webp" })
    ]) {
        assert.equal(f.action.visible(ctx), false);
        f.action.onPress(ctx);
    }
    assert.deepEqual(f.pages, []);
    f.action.onPress(context());
    assert.deepEqual(f.labels(f.last()), ["Copier le lien", "Copier le code Markdown"]);
});

test("copies the selected visible reaction or inline emoji in a private conversation", () => {
    const f = fixture();
    registerExpressionPreview(f.host, { enabled: true });
    delete f.place.guildId;
    f.action.onPress(context({
        guild_id: undefined, content: "<a:first~22:" + emoji + "> \x60<:private:" + hidden + ">\x60",
        reactions: [{ emoji: { id: emoji2, name: "reaction", animated: false } }]
    }));
    assert.deepEqual(f.labels(f.last()), [":first: · WebP animé", ":reaction: · WebP"]);
    f.click(":first: · WebP animé");
    f.click("Copier le code Markdown");
    f.click("Autres expressions");
    f.click(":reaction: · WebP");
    f.click("Copier le code Markdown");
    assert.deepEqual(f.copied, ["<a:first:" + emoji + ">", "<:reaction:" + emoji2 + ">"]);
});

test("revokes selected expression actions when an accepted edit or deletion reaches the same message", () => {
    const f = fixture();
    registerExpressionPreview(f.host, { enabled: true });
    f.action.onPress(context());
    const first = f.last();
    f.change("messageUpdate", { id: message, channel_id: channel }, false);
    f.change("messageUpdate", { id: message, channel_id: other });
    assert.equal(first.revoked, false);
    f.change("messageUpdate", { id: message, channel_id: channel });
    f.click("Copier le code Markdown", first);
    assert.equal(first.revoked, true);

    f.action.onPress(context());
    const second = f.last();
    f.change("messageDeleteBulk", { ids: [other, message], channel_id: channel });
    f.click("Copier le lien", second);
    assert.equal(second.revoked, true);
    assert.deepEqual(f.copied, []);
});

test("revokes choices and actions after navigation, account lifecycle, replacing the view or disabling", async () => {
    const f = fixture();
    registerExpressionPreview(f.host, { enabled: true });
    f.action.onPress(context());
    const first = f.last();
    f.action.onPress(context({ content: "<:second:" + emoji2 + ">" }));
    assert.equal(first.revoked, true);
    f.click("Copier le lien", first);
    assert.deepEqual(f.copied, []);

    const second = f.last();
    f.place.channelId = other;
    f.waits.at(-1)();
    await Promise.resolve();
    assert.equal(second.revoked, true);
    f.place.channelId = channel;
    f.click("Aperçu dans le navigateur", second);
    assert.deepEqual(f.opened, []);

    f.action.onPress(context());
    const third = f.last();
    f.switchTo(other);
    f.switchTo(account);
    assert.equal(third.revoked, true);
    f.click("Copier le lien", third);
    f.action.onPress(context());
    const fourth = f.last();
    f.set(false);
    assert.equal(fourth.revoked, true);
    f.click("Copier le lien", fourth);
    assert.deepEqual(f.copied, []);
    assert.equal(f.action.visible(context()), false);
    f.unload();
    assert.equal(f.removed(), 1);
});

test("paginates bounded native selections and invalidates actions on the previous page", () => {
    const f = fixture();
    registerExpressionPreview(f.host, { enabled: true });
    const reactions = Array.from({ length: 30 }, (_, index) => {
        return { emoji: { id: (BigInt(emoji) + BigInt(index)).toString(), name: "emoji_" + index } };
    });
    f.action.onPress(context({ content: "", reactions }));
    const first = f.last();
    assert.match(first.sections[0].text, /Page 1 sur 5/);
    f.click("Page suivante");
    const second = f.last();
    assert.match(second.sections[0].text, /Page 2 sur 5/);
    f.click(":emoji_0: · WebP", first);
    assert.equal(f.last(), second);
    f.click(":emoji_5: · WebP", second);
    f.click("Copier le lien");
    assert.deepEqual(f.copied, ["https://cdn.discordapp.com/emojis/" + (BigInt(emoji) + 5n) + ".webp"]);
});
