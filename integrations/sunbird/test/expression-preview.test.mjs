/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerExpressionPreview } from "../expression-preview.mts";
import { validExpressionFile } from "../expression-preview-media.mts";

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
// Two-pixel synthetic sample files encoded as PNG/APNG/GIF/WebP.
const rasterSamples = {
    png: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR4nGP86hXwn4GBgYEJRIAwACe9ApInyA5YAAAAAElFTkSuQmCC",
    apng: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAACAAAAAgAAAAAAAAAAAAMAFAAAhCwBGgAAABVJREFUeJxj/OoV8J+BgYGBCUSAMAAnvQKSJ8gOWAAAABpmY1RMAAAAAQAAAAIAAAACAAAAAAAAAAAAAwAUAAAfX+vOAAAAGWZkQVQAAAACeJxjtMn7+p+BgYGBCUSAMAAnXwKirappRwAAAABJRU5ErkJggg==",
    gif: "R0lGODlhAgACAIEAAPVKUAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQADwAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBDwABACwAAAAAAgACAIE8bvUAAAAAAAAAAAAIBgABCAQQEAA7",
    webp: "UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoCAAIAAUAmJaACdLoAA5gA/q4X/gLp7oxb/94z/+4z/+4z/5EAAA==",
    "animated-webp": "UklGRsIAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAAAAAAAAABBTk1GRgAAAAAAAAAAAAEAAAEAAJYAAAJWUDggLgAAADABAJ0BKgIAAgABQCYloAADcAD+rhf/+xfW39kYt///eM//+4z//7jP/kQAAABBTk1GSAAAAAAAAAAAAAEAAAEAAJYAAABWUDggMAAAADQBAJ0BKgIAAgAAACYloAADcAD+6Wkf//cHH/9wcf/3Bx+9b//8gx/oa/wV3YAAAA=="
};
const sample = format => Uint8Array.from(Buffer.from(rasterSamples[format], "base64"));
const cacheKey = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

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
                return { revoke() { shown.revoked = true; shown.onClose?.(); } };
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

function nativeMediaFixture(t, { reader, showImage = true, canClose = true, downloadResult = "saved", persistedGuild = guild } = {}) {
    const f = fixture();
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB)");
    t.after(() => db.close());
    const insert = (table, key, row) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(key, JSON.stringify(row));
    const room = fields => insert("channels", cacheKey(persistedGuild ?? "0", channel), {
        id: channel, ...(persistedGuild && { guild_id: persistedGuild }), type: persistedGuild ? 0 : 1, ...fields
    });
    const owner = id => insert("meta", "me", { id });
    owner(account);
    room();
    const write = row => insert("messages", cacheKey(channel, message), row);
    if (persistedGuild === null) delete f.place.guildId;
    write(context({ guild_id: persistedGuild }).message);
    const reads = [];
    const fetched = [];
    const saved = [];
    const notices = [];
    f.host.stores = { async sql(query, ...values) {
        reads.push(values);
        return db.prepare(query).all(Object.fromEntries(values.map((value, i) => [`?${i + 1}`, value])));
    } };
    f.host.fetchBytes = async (url, options) => {
        fetched.push({ url, options });
        return reader ? reader(url, options) : { status: 200, body: sample("webp") };
    };
    f.host.ui.supportsPageImages = showImage;
    f.host.ui.supportsRevocablePageOnClose = canClose;
    f.host.ui.offerFileDownload = async ({ filename, data }) => {
        saved.push({ filename, data: Uint8Array.from(data) });
        return downloadResult;
    };
    f.host.ui.toast = text => notices.push(text);
    registerExpressionPreview(f.host, { enabled: true });
    return { ...f, get action() { return f.action; }, room, owner, write, reads, fetched, saved, notices };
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

test("previews only the explicitly selected expression using the native image surface and exact cache", async t => {
    const f = nativeMediaFixture(t);
    f.action.onPress(context());
    const initial = f.last();
    assert.ok(f.labels(initial).includes("Afficher l’aperçu ici"));
    assert.ok(initial.sections.every(row => row.type !== "image"));
    assert.deepEqual(f.reads, []);
    f.click("Afficher l’aperçu ici");
    await setImmediate();
    assert.ok(initial.revoked);
    assert.deepEqual(f.last().sections.find(row => row.type === "image"), {
        type: "image", url: `https://cdn.discordapp.com/emojis/${emoji}.webp?size=128`, width: 144, height: 144
    });
    assert.equal(f.reads.length, 1);
    assert.deepEqual(f.fetched, []);
    assert.deepEqual(f.opened, []);
    f.click("Afficher l’aperçu ici", initial);
    assert.equal(f.pages.length, 2);
});

test("hides optional actions when native preview and close capabilities are absent", t => {
    const noImage = nativeMediaFixture(t, { showImage: false });
    noImage.action.onPress(context());
    assert.ok(noImage.labels(noImage.last()).includes("Enregistrer le fichier"));
    assert.ok(!noImage.labels(noImage.last()).includes("Afficher l’aperçu ici"));
    const noClose = nativeMediaFixture(t, { canClose: false });
    noClose.action.onPress(context());
    assert.deepEqual(noClose.labels(noClose.last()), ["Copier le lien", "Copier le code Markdown", "Aperçu dans le navigateur"]);
});

test("saves verified static and animated assets from canonical Discord URLs and preserves portable extensions", async t => {
    const examples = [
        ["webp", context(), `https://cdn.discordapp.com/emojis/${emoji}.webp?size=128`, `emoji-visible-${emoji}.webp`],
        ["animated-webp", context({ content: `<a:anim:${emoji}>` }),
            `https://cdn.discordapp.com/emojis/${emoji}.webp?size=128&animated=true`, `emoji-anim-${emoji}.webp`],
        ["png", context({ content: "", sticker_items: [{ id: apngSticker, name: "CON", format_type: 1 }] }),
            `https://cdn.discordapp.com/stickers/${apngSticker}.png`, `sticker-CON-${apngSticker}.png`],
        ["apng", context({ content: "", sticker_items: [{ id: apngSticker, name: "Carte Noël", format_type: 2 }] }),
            `https://cdn.discordapp.com/stickers/${apngSticker}.png`, `sticker-Carte-Noel-${apngSticker}.png`],
        ["gif", context({ content: "", sticker_items: [{ id: gifSticker, name: "anim", format_type: 4, url: "https://example.invalid/private" }] }),
            `https://media.discordapp.net/stickers/${gifSticker}.gif`, `sticker-anim-${gifSticker}.gif`]
    ];
    for (const [format, selected, url, filename] of examples) {
        const downloaded = sample(format);
        const f = nativeMediaFixture(t, { reader: async () => ({ status: 200, body: downloaded }) });
        f.write(selected.message);
        f.action.onPress(selected);
        f.click("Enregistrer le fichier");
        await setImmediate();
        const maximum = filename.startsWith("emoji-") ? 256 * 1024 : 512 * 1024;
        assert.deepEqual(f.fetched, [{ url, options: { maxBytes: maximum } }], format);
        assert.equal(f.reads.length, 2, format);
        assert.deepEqual(f.saved, [{ filename, data: sample(format) }], format);
        assert.ok(downloaded.every(byte => byte === 0));
        assert.equal(f.notices.at(-1), "Expression enregistrée.");
    }
});

test("cancels the media work when cache proof vanishes or the active view changes during a download", async t => {
    for (const reason of ["removed expression", "changed account", "page closed", "selected message deleted", "older place", "disabled"]) {
        const response = Promise.withResolvers();
        const f = nativeMediaFixture(t, { reader: () => response.promise });
        f.action.onPress(context());
        const selection = f.last();
        f.click("Enregistrer le fichier");
        f.click("Enregistrer le fichier");
        await setImmediate();
        assert.equal(f.fetched.length, 1);
        if (reason === "removed expression") f.write(context({ content: "émoji retiré" }).message);
        if (reason === "changed account") { f.switchTo(other); f.switchTo(account); }
        if (reason === "page closed") selection.onClose();
        if (reason === "selected message deleted") f.change("messageDelete", { id: message, channel_id: channel });
        if (reason === "older place") f.place.channelId = other;
        if (reason === "disabled") f.set(false);
        const bytes = sample("webp");
        response.resolve({ status: 200, body: bytes });
        await setImmediate();
        assert.deepEqual(f.saved, [], reason);
        assert.ok(bytes.every(byte => byte === 0), reason);
    }
});

test("matches message visibility and account ownership before any media request, including in an active DM", async t => {
    const f = nativeMediaFixture(t, { persistedGuild: null });
    const selected = context({ guild_id: undefined });
    f.action.onPress(selected);
    f.owner(other);
    f.click("Afficher l’aperçu ici");
    await setImmediate();
    assert.ok(f.last().sections.every(row => row.type !== "image"));
    f.owner(account);
    f.room({ is_message_request: true });
    f.click("Enregistrer le fichier");
    await setImmediate();
    assert.deepEqual(f.fetched, []);
    f.room();
    f.write(context({ guild_id: undefined, ephemeral: true }).message);
    f.click("Enregistrer le fichier");
    await setImmediate();
    assert.deepEqual(f.fetched, []);
    f.write(selected.message);
    f.click("Afficher l’aperçu ici");
    await setImmediate();
    assert.ok(f.last().sections.some(row => row.type === "image"));
});

test("rejects truncated or mismatched media before showing the native save dialog", async t => {
    for (const name of Object.keys(rasterSamples)) {
        const bytes = sample(name);
        assert.ok(validExpressionFile(bytes, name, 512 * 1024), name);
        assert.equal(validExpressionFile(bytes.slice(0, -1), name, 512 * 1024), false, name);
        assert.equal(validExpressionFile(bytes, name, bytes.byteLength - 1), false, name);
    }
    assert.equal(validExpressionFile(sample("webp"), "animated-webp", 512 * 1024), false);
    assert.equal(validExpressionFile(sample("animated-webp"), "png", 512 * 1024), false);
    assert.equal(validExpressionFile(sample("apng"), "png", 512 * 1024), false);
    const f = nativeMediaFixture(t, { reader: async () => ({ status: 200, body: sample("png") }) });
    f.action.onPress(context());
    f.click("Enregistrer le fichier");
    await setImmediate();
    assert.deepEqual(f.saved, []);
    assert.match(f.notices.at(-1), /format est inattendu/);
});
