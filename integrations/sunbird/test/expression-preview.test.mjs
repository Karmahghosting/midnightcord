/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";

import { registerExpressionPreview } from "../expression-preview.mts";
import { validExpressionFile, validGuildEmojiImage, validGuildStickerImage } from "../expression-preview-media.mts";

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

function stickerRaster(format, secondDelay = 2_500) {
    if (format === "gif") {
        const bytes = Buffer.from(sample("gif"));
        bytes.writeUInt16LE(320, 6);
        bytes.writeUInt16LE(320, 8);
        const gce = Buffer.from([0x21, 0xf9, 4]);
        const firstFrame = bytes.indexOf(gce);
        const secondFrame = bytes.indexOf(gce, firstFrame + gce.length);
        bytes.writeUInt16LE(250, firstFrame + 4);
        bytes.writeUInt16LE(secondDelay / 10, secondFrame + 4);
        return Uint8Array.from(bytes);
    }

    function chunk(type, payload = Buffer.alloc(0)) {
        const data = Buffer.concat([Buffer.from(type), payload]);
        const header = Buffer.alloc(4);
        const checksum = Buffer.alloc(4);
        header.writeUInt32BE(payload.length);
        checksum.writeUInt32BE(crc32(data));
        return Buffer.concat([header, data, checksum]);
    }

    const header = Buffer.alloc(13);
    header.writeUInt32BE(320);
    header.writeUInt32BE(320, 4);
    header[8] = 8;
    header[9] = 6;
    const chunks = [Buffer.from(sample("png").slice(0, 8)), chunk("IHDR", header)];
    const rows = deflateSync(Buffer.alloc(320 * (1 + 320 * 4)));
    if (format === "apng") {
        const animation = Buffer.alloc(8);
        animation.writeUInt32BE(2);
        chunks.push(chunk("acTL", animation));
        const frame = Buffer.alloc(26);
        frame.writeUInt32BE(320, 4);
        frame.writeUInt32BE(320, 8);
        frame.writeUInt16BE(2_500, 20);
        frame.writeUInt16BE(1_000, 22);
        chunks.push(chunk("fcTL", frame), chunk("IDAT", rows));
        frame.writeUInt32BE(1);
        frame.writeUInt16BE(secondDelay, 20);
        chunks.push(chunk("fcTL", frame), chunk("fdAT", Buffer.concat([Buffer.from([0, 0, 0, 2]), rows])));
    } else {
        chunks.push(chunk("IDAT", rows));
    }
    return Uint8Array.from(Buffer.concat([...chunks, chunk("IEND")]));
}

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

function nativeMediaFixture(t, {
    reader, showImage = true, canClose = true, downloadResult = "saved", persistedGuild = guild, configure,
} = {}) {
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
    configure?.(f.host);
    registerExpressionPreview(f.host, { enabled: true });
    return { ...f, get action() { return f.action; }, room, owner, write, reads, fetched, saved, notices };
}

const cloneLabel = "Cloner dans ce serveur";
const createLabel = "Ajouter l’émoji";
const createPermission = (1n << 43n).toString();
const editPermission = (1n << 30n).toString();
const role = "783456789012345678";

function cloneFixture(t, { format = "png", available = true, reader, create, onRead, ...media } = {}) {
    const member = { user: { id: account }, roles: [role], guild_id: guild };
    const server = { id: guild, name: "Salon de test", owner_id: other, roles: [
        { id: guild, permissions: "0" },
        { id: role, permissions: createPermission }
    ] };
    const requests = [];
    const writes = [];
    const body = sample(format);
    const f = nativeMediaFixture(t, {
        ...media,
        reader: reader ?? (() => ({ status: 200, body })),
        configure(host) {
            host.ui.supportsRevocablePageInput = true;
            host.discord = {
                async getForForeground(requestAccount, path) {
                    requests.push({ account: requestAccount, path });
                    assert.equal(requestAccount, account);
                    assert.ok(path === `/users/@me/guilds/${guild}/member` || path === `/guilds/${guild}`);
                    onRead?.(path, requests.length);
                    const value = path.endsWith("/member") ? member : server;
                    return { status: 200, text: () => JSON.stringify(value) };
                },
                ...(available && { async createGuildEmojiForForeground(requestAccount, requestGuild, requestChannel, name, image) {
                    writes.push({ account: requestAccount, guild: requestGuild, channel: requestChannel, name,
                        image: { format: image.format, bytes: Uint8Array.from(image.bytes) } });
                    return create?.() ?? { status: "created", emoji: { id: hidden, name, animated: format === "gif" } };
                } })
            };
            media.configure?.(host);
        }
    });
    const content = format === "gif" ? "<a:visible:" + emoji + ">" : "<:visible:" + emoji + ">";
    return {
        ...f, member, server, requests, writes, body, content,
        open() {
            const selected = context({ content });
            f.write(selected.message);
            f.action.onPress(selected);
            f.click(cloneLabel);
        },
        name(value, page = f.last()) {
            const section = page.sections.find(row => row.type === "input");
            assert.ok(section);
            section.onSubmit(value);
        }
    };
}

function stickerCloneFixture(t, { format = "png", reader, onRead, create, ...media } = {}) {
    const id = format === "gif" ? gifSticker : apngSticker;
    const item = { id, name: "Sticker visible", format_type: { png: 1, apng: 2, gif: 4 }[format] };
    const fields = { content: "", sticker_items: [item] };
    const sticker = { ...item, type: 2, available: true, description: "Une description", tags: "wave",
        user: { username: "Identité non affichée" } };
    const member = { user: { id: account }, roles: [role], guild_id: guild };
    const server = { id: guild, name: "Serveur cible", owner_id: other, roles: [
        { id: guild, permissions: "0" },
        { id: role, permissions: createPermission }
    ] };
    const requests = [];
    const writes = [];
    const body = stickerRaster(format);
    const f = nativeMediaFixture(t, {
        ...media,
        reader: reader ?? (() => ({ status: 200, body })),
        configure(host) {
            host.ui.supportsRevocablePageInput = true;
            host.discord = {
                async getForForeground(requestAccount, path) {
                    requests.push(path);
                    assert.equal(requestAccount, account);
                    assert.ok([`/users/@me/guilds/${guild}/member`, `/guilds/${guild}`, `/stickers/${id}`].includes(path));
                    onRead?.(path, requests.length);
                    const value = path.endsWith("/member") ? member : path.startsWith("/stickers/") ? sticker : server;
                    return { status: 200, text: () => JSON.stringify(value) };
                },
                async createGuildStickerForForeground(requestAccount, requestGuild, requestChannel, request) {
                    writes.push({ account: requestAccount, guild: requestGuild, channel: requestChannel,
                        ...request, bytes: Uint8Array.from(request.bytes) });
                    return create?.() ?? { status: "created", sticker: { id: hidden, name: request.name, format } };
                }
            };
            media.configure?.(host);
        }
    });
    const selected = context({ ...fields, ...(media.persistedGuild === null && { guild_id: null }) });
    return {
        ...f, id, fields, body, selected, sticker, member, server, requests, writes,
        open() {
            f.write(selected.message);
            f.action.onPress(selected);
            f.click(cloneLabel);
        },
        editName(name) {
            const input = f.last().sections.find(row => row.type === "input");
            assert.ok(input);
            input.onSubmit(name);
        }
    };
}

const source = { target: "guild", currentUserId: account, id: "912345678901234567", guildId: "912345678901234567" };
function serverFixture(t, kind = "emoji") {
    let menu;
    const calls = [];
    const state = { allowed: true, rows: [] };
    const create = kind === "emoji" ? cloneFixture : stickerCloneFixture;
    const f = create(t, {
        configure(host) {
            host.ui.addMenuAction = action => { menu = action; return () => { menu = undefined; }; };
            const read = host.discord.getForForeground;
            const path = `/guilds/${source.id}/${kind}s`;
            host.discord.canReadForForeground = target => state.allowed && path === target;
            host.discord.getForForeground = async (id, target) => {
                if (target !== path) return read(id, target);
                calls.push([id, target]);
                return { status: 200, text: () => JSON.stringify(state.rows) };
            };
        }
    });
    state.rows.push(kind === "emoji" ? { id: emoji, name: "visible", animated: false }
        : { ...f.sticker, guild_id: source.id });
    return {
        ...f, calls, state,
        get menu() { return menu; },
        async browse() {
            assert.equal(menu.visible(source), true);
            menu.onPress(source);
            await setImmediate();
        }
    };
}

test("the source server picker reuses the explicit clone confirmation in the active destination", async t => {
    const f = serverFixture(t);
    assert.equal(f.menu.visible({ ...source, id: guild, guildId: guild }), false);
    assert.equal(f.menu.visible({ ...source, currentUserId: other }), false);
    assert.equal(f.menu.visible({ ...source, guildId: guild }), false);
    assert.deepEqual(f.calls, []);
    await f.browse();
    assert.deepEqual(f.calls, [[account, `/guilds/${source.id}/emojis`]]);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.fetched, []);
    assert.equal(f.last().title, "Expressions du serveur source");
    f.click(cloneLabel);
    await setImmediate();
    assert.match(f.last().sections[0].text, new RegExp(guild));
    f.name("New_emoji");
    assert.deepEqual(f.writes, []);
    f.click(createLabel);
    await setImmediate();
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].guild, guild);
    assert.equal(f.writes[0].name, "New_emoji");
    assert.equal(f.notices.at(-1), "Émoji ajouté au serveur.");
    f.unload();
    assert.equal(f.menu, undefined);
});

test("the server picker filters a long list locally and ignores input from a previous page", async t => {
    const f = serverFixture(t);
    for (let i = 0; i < 12; i++) f.state.rows.push({ name: "test_" + i, id: String(BigInt(emoji) + 1n + BigInt(i)) });
    await f.browse();
    const search = f.last().sections.find(row => row.type === "input");
    search.onSubmit("VISIBLE");
    search.onSubmit("test");
    assert.deepEqual(f.labels(f.last()), [":visible: · WebP"]);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.fetched, []);
    assert.deepEqual(f.writes, []);
});

test("server stickers must belong to the selected source and pass a fresh metadata check", async t => {
    const f = serverFixture(t, "sticker");
    f.state.rows.push({ ...f.sticker, id: other, guild_id: guild });
    await f.browse();
    assert.deepEqual(f.calls, [[account, `/guilds/${source.id}/stickers`]]);
    f.click(cloneLabel);
    await setImmediate();
    f.editName("Sticker local");
    assert.deepEqual(f.writes, []);
    f.click("Ajouter le sticker");
    await setImmediate();
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].guild, guild);
    assert.equal(f.writes[0].name, "Sticker local");
});

test("no clone can outlive a removed source, account change, permission loss or destination change", async t => {
    for (const change of ["switch", "removed", "permission", "move", "renamed", "unload"]) {
        const f = serverFixture(t);
        await f.browse();
        f.click(cloneLabel);
        await setImmediate();
        f.name("New_emoji");
        const confirm = f.last();
        if (change === "switch") { f.switchTo(other); f.switchTo(account); }
        if (change === "removed") f.state.rows.length = 0;
        if (change === "renamed") f.state.rows[0].name = "replaced";
        if (change === "permission") f.state.allowed = false;
        if (change === "move") f.place.guildId = other;
        if (change === "unload") f.unload();
        f.click(createLabel, confirm);
        await setImmediate();
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.fetched, []);
    }
});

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

test("clones one scoped emoji with validated editable name only after the guild confirmation", async t => {
    for (const format of ["png", "gif"]) {
        const f = cloneFixture(t, { format });
        f.open();
        await setImmediate();
        const entry = f.last();
        assert.match(entry.sections[0].text, new RegExp(`Salon de test\\nIdentifiant ${guild}`));
        assert.deepEqual(f.fetched, []);
        assert.deepEqual(f.writes, []);
        f.name("nom invalide!");
        assert.equal(f.last(), entry);
        f.name("Nouveau_32");
        const confirmation = f.last();
        assert.equal(confirmation.sections[1].title, ":Nouveau_32:");
        assert.equal(entry.revoked, true);
        assert.deepEqual(f.fetched, []);
        f.click(createLabel, confirmation);
        f.click(createLabel, confirmation);
        await setImmediate();

        assert.deepEqual(f.requests, [
            { account, path: `/users/@me/guilds/${guild}/member` },
            { account, path: `/guilds/${guild}` },
            { account, path: `/users/@me/guilds/${guild}/member` },
            { account, path: `/guilds/${guild}` }
        ]);
        assert.deepEqual(f.fetched, [{
            url: `https://cdn.discordapp.com/emojis/${emoji}.${format}?size=128`,
            options: { maxBytes: 256 * 1024 }
        }]);
        assert.deepEqual(f.writes, [{ account, guild, channel, name: "Nouveau_32", image: { format, bytes: sample(format) } }]);
        assert.ok(f.body.every(byte => byte === 0));
        assert.equal(f.notices.at(-1), "Émoji ajouté au serveur.");
        assert.equal(confirmation.revoked, true);
        f.click(createLabel, confirmation);
        assert.equal(f.writes.length, 1);
    }
});

test("keeps cloning out of private conversations and sticker pages and requires the optional SDK", t => {
    const disabled = cloneFixture(t, { available: false });
    disabled.action.onPress(context());
    assert.ok(!disabled.labels(disabled.last()).includes(cloneLabel));

    const dm = cloneFixture(t, { persistedGuild: null });
    dm.action.onPress(context({ guild_id: null }));
    assert.ok(!dm.labels(dm.last()).includes(cloneLabel));

    const stickerOnly = cloneFixture(t);
    stickerOnly.action.onPress(context({ content: "", sticker_items: [{ id: gifSticker, name: "Sticker", format_type: 4 }] }));
    assert.ok(!stickerOnly.labels(stickerOnly.last()).includes(cloneLabel));
    assert.deepEqual(stickerOnly.requests, []);
});

test("requires exact current membership and Create Expressions, Administrator or ownership", async t => {
    for (const mutate of [
        f => { f.server.roles[1].permissions = editPermission; },
        f => { f.server.roles.push(f.server.roles[0]); },
        f => { f.member.roles = [emoji2]; },
        f => { f.member.user.id = other; },
        f => { f.member.guild_id = other; },
        f => { f.member.pending = true; },
        f => { f.server.id = other; }
    ]) {
        const f = cloneFixture(t);
        mutate(f);
        f.open();
        await setImmediate();
        assert.ok(!f.last().sections.some(row => row.type === "input"));
        assert.deepEqual(f.fetched, []);
        assert.deepEqual(f.writes, []);
        assert.match(f.notices.at(-1), /droit de créer/);
    }
    for (const authority of [
        f => { f.server.roles[1].permissions = "8"; },
        f => { f.member.roles = []; f.server.owner_id = account; }
    ]) {
        const f = cloneFixture(t);
        authority(f);
        f.open();
        await setImmediate();
        assert.ok(f.last().sections.some(row => row.type === "input"));
    }
});

test("rechecks the destination authority and source immediately before writing", async t => {
    for (const change of [
        f => { f.server.roles[1].permissions = editPermission; },
        f => { f.server.name = "Autre destination"; },
        f => { f.write(context({ content: "||" + f.content + "||" }).message); }
    ]) {
        let current;
        const f = cloneFixture(t, { onRead(_path, readCount) { if (readCount === 4) change(current); } });
        current = f;
        f.open();
        await setImmediate();
        f.name("valide");
        f.click(createLabel);
        await setImmediate();
        assert.equal(f.fetched.length, 1);
        assert.deepEqual(f.writes, []);
        assert.ok(f.body.every(byte => byte === 0));
    }
});

test("drops pending media and confirmation when changing account, channel or closing, or when the selection expires", async t => {
    for (const invalidate of [
        f => { f.switchTo(other); f.switchTo(account); },
        f => { f.place.channelId = other; },
        f => { f.last().onClose(); },
        f => { f.change("messageDelete", { channel_id: channel, id: message }); }
    ]) {
        const response = Promise.withResolvers();
        const f = cloneFixture(t, { reader: () => response.promise });
        f.open();
        await setImmediate();
        f.name("valide");
        f.click(createLabel);
        await setImmediate();
        assert.equal(f.fetched.length, 1);
        invalidate(f);
        response.resolve({ status: 200, body: f.body });
        await setImmediate();
        assert.deepEqual(f.writes, []);
        assert.ok(f.body.every(byte => byte === 0));
    }

    const now = t.mock.method(Date, "now", () => 10_000);
    const expired = cloneFixture(t);
    expired.open();
    await setImmediate();
    expired.name("valide");
    const confirmation = expired.last();
    now.mock.mockImplementation(() => 40_000);
    expired.click(createLabel, confirmation);
    await setImmediate();
    assert.equal(confirmation.revoked, true);
    assert.deepEqual(expired.fetched, []);
    assert.deepEqual(expired.writes, []);
});

test("refuses an incompatible, incomplete or oversized clone asset and reports unconfirmed writes without retry", async t => {
    const tooWide = sample("png");
    new DataView(tooWide.buffer).setUint32(16, 129);
    const noPixels = new Uint8Array([...sample("png").slice(0, 33), ...sample("png").slice(-12)]);
    const withTrailing = new Uint8Array([...sample("png"), ...sample("png").slice(-12)]);
    for (const bytes of [sample("webp"), sample("apng"), tooWide, noPixels, withTrailing, new Uint8Array(256 * 1024 + 1)]) {
        assert.equal(validGuildEmojiImage(bytes, "png"), false);
    }
    const singleFrame = Uint8Array.from(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
    assert.equal(validExpressionFile(singleFrame, "gif", 256 * 1024), true);
    assert.equal(validGuildEmojiImage(singleFrame, "gif"), false);
    assert.equal(validGuildEmojiImage(sample("gif").slice(0, -1), "gif"), false);
    const invalid = cloneFixture(t, { reader: () => ({ status: 200, body: tooWide }) });
    invalid.open();
    await setImmediate();
    invalid.name("valide");
    invalid.click(createLabel);
    await setImmediate();
    assert.deepEqual(invalid.writes, []);
    assert.ok(tooWide.every(byte => byte === 0));

    const unknown = cloneFixture(t, { create: () => ({ status: "unconfirmed" }) });
    unknown.open();
    await setImmediate();
    unknown.name("valide");
    const confirmation = unknown.last();
    unknown.click(createLabel, confirmation);
    await setImmediate();
    unknown.click(createLabel, confirmation);
    assert.equal(unknown.writes.length, 1);
    assert.match(unknown.notices.at(-1), /vérifie les émojis/i);

    const refusal = cloneFixture(t, { create: () => ({ status: "refused", reason: "toString" }) });
    refusal.open();
    await setImmediate();
    refusal.name("valide");
    refusal.click(createLabel);
    await setImmediate();
    assert.equal(refusal.notices.at(-1), "Discord a refusé la création de cet émoji.");
});

test("clones PNG, APNG and GIF stickers in one scoped call with the original deadline and confirmed metadata", async t => {
    let now = 10_000;
    t.mock.method(Date, "now", () => now);
    for (const format of ["png", "apng", "gif"]) {
        const f = stickerCloneFixture(t, { format });
        if (format === "png") f.sticker.description = null;
        const began = now;
        f.open();
        await setImmediate();
        assert.equal(f.last().sections[1].initial, f.sticker.name);
        assert.deepEqual(f.fetched, []);
        f.editName("Z");
        assert.equal(f.last().sections[1].type, "input");
        f.editName(" Sticker cloné ");
        const confirmation = f.last();
        const description = f.sticker.description ?? "";
        assert.equal(confirmation.sections[0].text, `Serveur cible\nIdentifiant ${guild}`);
        assert.deepEqual(confirmation.sections.slice(1, 4), [
            { type: "text", title: "Nom du sticker", text: "Sticker cloné" },
            { type: "text", title: "Description", text: description || "Aucune" },
            { type: "text", title: "Tags", text: "wave" }
        ]);
        assert.doesNotMatch(JSON.stringify(confirmation), /Identité non affichée/);
        assert.deepEqual(f.writes, []);
        now = began + 4_000;
        f.click("Ajouter le sticker");
        f.click("Ajouter le sticker");
        await setImmediate();
        assert.deepEqual(f.requests, [
            `/users/@me/guilds/${guild}/member`, `/guilds/${guild}`, `/stickers/${f.id}`,
            `/stickers/${f.id}`, `/users/@me/guilds/${guild}/member`, `/guilds/${guild}`
        ]);
        assert.deepEqual(f.fetched, [{
            url: format === "gif" ? `https://media.discordapp.net/stickers/${f.id}.gif` : `https://cdn.discordapp.com/stickers/${f.id}.png`,
            options: { maxBytes: 512 * 1024 }
        }]);
        assert.deepEqual(f.writes, [{
            account, guild, channel, name: "Sticker cloné", description, tags: "wave", format,
            bytes: stickerRaster(format), remainingMs: 26_000
        }]);
        assert.ok(f.body.every(byte => byte === 0));
        assert.equal(confirmation.revoked, true);
        assert.equal(f.notices.at(-1), "Sticker ajouté au serveur.");
        f.click("Ajouter le sticker", confirmation);
        assert.equal(f.writes.length, 1);
    }
});

test("requires a real visible sticker format in the selected guild and exact relevant metadata", async t => {
    const dm = stickerCloneFixture(t, { persistedGuild: null });
    dm.action.onPress(dm.selected);
    assert.ok(!dm.labels(dm.last()).includes(cloneLabel));

    const lottie = stickerCloneFixture(t);
    assert.equal(lottie.action.visible(context({
        content: "", sticker_items: [{ id: hidden, name: "Sticker Lottie", format_type: 3 }]
    })), false);
    for (const fields of [
        { id: hidden }, { format_type: 4 }, { name: "Autre sticker" }, { available: false },
        { description: undefined }, { description: "x" }, { tags: undefined }, { tags: " " }, { tags: "x".repeat(201) }
    ]) {
        const f = stickerCloneFixture(t);
        Object.assign(f.sticker, fields);
        f.open();
        await setImmediate();
        assert.ok(!f.last().sections.some(row => row.type === "input"));
        assert.deepEqual(f.fetched, []);
        assert.deepEqual(f.writes, []);
        assert.match(f.notices.at(-1), /métadonnées/);
    }
});

test("refreshes sticker metadata, permissions, source and remaining time after the download", async t => {
    let now = 10_000;
    t.mock.method(Date, "now", () => now);
    for (const change of [
        f => { f.sticker.tags = "changé"; },
        f => { f.server.roles[1].permissions = editPermission; },
        f => { f.write({ ...f.selected.message, sticker_items: [] }); },
        f => { f.place.guildId = other; },
        () => { now += 30_000; }
    ]) {
        const response = Promise.withResolvers();
        const f = stickerCloneFixture(t, { reader: () => response.promise });
        f.open();
        await setImmediate();
        f.editName("Copie valide");
        f.click("Ajouter le sticker");
        await setImmediate();
        assert.equal(f.fetched.length, 1);
        change(f);
        response.resolve({ status: 200, body: f.body });
        await setImmediate();
        assert.deepEqual(f.writes, []);
        assert.ok(f.body.every(byte => byte === 0));
    }
});

test("requires a 320×320 sticker with an animation cycle of at most five seconds", async t => {
    for (const format of ["png", "apng", "gif"]) {
        assert.equal(validGuildStickerImage(stickerRaster(format), format), true, format);
        assert.equal(validGuildStickerImage(stickerRaster(format).slice(0, -1), format), false, format);
        assert.equal(validGuildStickerImage(sample(format), format), false, format);
    }
    assert.equal(validGuildStickerImage(stickerRaster("png"), "apng"), false);
    assert.equal(validGuildStickerImage(stickerRaster("apng"), "png"), false);
    assert.equal(validGuildStickerImage(stickerRaster("apng", 2_501), "apng"), false);
    assert.equal(validGuildStickerImage(stickerRaster("gif", 2_510), "gif"), false);
    assert.equal(validGuildStickerImage(new Uint8Array(512 * 1024 + 1), "png"), false);

    const tooLong = stickerRaster("gif", 2_510);
    const f = stickerCloneFixture(t, { format: "gif", reader: () => ({ status: 200, body: tooLong }) });
    f.open();
    await setImmediate();
    f.editName("Copie valide");
    f.click("Ajouter le sticker");
    await setImmediate();
    assert.deepEqual(f.writes, []);
    assert.ok(tooLong.every(byte => byte === 0));
});
