/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";

import gifenc from "gifenc";

import { createQuoterRuntime, startQuoterCompanion } from "../quoter-companion.mjs";
import { isRenderedQuoteCard, maxQuoteAvatarBytes, prepareQuoteCard, quoteCardPort } from "../quoter-policy.mts";
import { registerQuoter } from "../quoter.mts";

const accountId = "123456789012345678";
const otherAccount = "223456789012345678";
const channelId = "323456789012345678";
const otherChannel = "423456789012345678";
const messageId = "523456789012345678";
const authorId = "623456789012345678";
const mentionId = "723456789012345678";
const avatarHash = "ab".repeat(16);
const localCode = "mcq1." + "a".repeat(43);
const lifetime = 30 * 60_000;
const { GIFEncoder } = gifenc;

function png(width, height) {
    function chunk(name, data = Buffer.alloc(0)) {
        const type = Buffer.from(name);
        const payload = Buffer.concat([type, data]);
        const result = Buffer.alloc(payload.length + 8);
        result.writeUInt32BE(data.length, 0);
        payload.copy(result, 4);
        result.writeUInt32BE(crc32(payload), result.length - 4);
        return result;
    }

    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk("IHDR", header),
        chunk("IDAT", deflateSync(Buffer.alloc((width * 4 + 1) * height))),
        chunk("IEND")
    ]);
}

function gif(width, height) {
    const encoder = GIFEncoder();
    encoder.writeFrame(new Uint8Array(width * height), width, height, { palette: [[0, 0, 0], [255, 255, 255]] });
    encoder.finish();
    return Buffer.from(encoder.bytesView());
}

const image = png(1200, 600);
const portrait = png(2, 2);
const gifImage = gif(1200, 600);

function message(changes = {}) {
    return {
        messageId,
        channelId,
        currentUserId: accountId,
        message: {
            id: messageId,
            channel_id: channelId,
            content: `Salut <@${mentionId}> ||secret du spoiler||\r\n<#423456789012345678>\t㋡`,
            author: { id: authorId, username: "test-author", global_name: "Auteur public", avatar: avatarHash, email: "private-example@example.invalid" },
            mentions: [{ id: mentionId, username: "Marie", email: "other-private@example.invalid" }],
            attachments: [{ id: "823456789012345678", url: "https://example.invalid/private.png" }],
            referenced_message: { content: "ancienne réponse à ignorer" },
            ...changes
        }
    };
}

function response(data, status = 200) {
    return { status, ok: status === 200, text: () => JSON.stringify({ data: data.toString("base64url") }) };
}

function fixture(preferences = { enabled: true }, capabilities = {}) {
    const { nativePairing = false, commandsAvailable = true, ...overrides } = capabilities;
    let activeAccount = accountId;
    let activeChannel = channelId;
    let time = 0;
    let action, command, accountSwitch, unload;
    let shown = sheet => sheet.options.findIndex(option => option.includes("PNG"));
    let render = async (_url, init) => response(JSON.parse(init.body).format === "gif" ? gifImage : image);
    let avatar = async () => ({ status: 200, body: new Uint8Array(portrait) });
    let offered;
    const calls = { render: [], avatar: [], offer: [], sheet: [], reply: [], toast: [] };
    const settings = {};
    const pages = [];
    let schema;
    const host = {
        platform: "windows",
        settings: { define(spec) {
            schema = spec;
            for (const [key, option] of Object.entries(spec)) settings[key] = option.default;
            return settings;
        } },
        ...(commandsAvailable && { commands: { register(spec) { command = spec; return () => { command = undefined; }; } } }),
        async fetch(url, init) {
            calls.render.push({ url, ...init });
            return render(url, init);
        },
        async fetchBytes(url, init) {
            calls.avatar.push({ url, ...init });
            return avatar(url, init);
        },
        ui: {
            currentPlace: () => ({ currentUserId: activeAccount, channelId: activeChannel }),
            ...(nativePairing && {
                supportsRevocablePageInput: true,
                supportsRevocablePageOnClose: true,
                openRevocablePage(spec) {
                    const shown = { ...spec, revoked: false };
                    pages.push(shown);
                    return { revoke() { shown.revoked = true; } };
                }
            }),
            addMessageAction(spec) { action = spec; return () => { action = undefined; }; },
            async showSheet(sheet) { calls.sheet.push(sheet); return shown(sheet); },
            async offerFileDownload(file) {
                calls.offer.push({ filename: file.filename, data: Buffer.from(file.data), buffer: file.data });
                offered?.();
                return "saved";
            },
            toast: text => calls.toast.push(text)
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; }
    };
    Object.assign(host, overrides);
    const module = registerQuoter(host, preferences, () => time);
    return {
        module, calls, settings, pages, schema,
        get command() { return command; },
        get action() { return action; },
        link(code = localCode, currentUserId = null, accountChannel = channelId) {
            command.execute("", {
                currentUserId, channelId: accountChannel, options: { code },
                reply(text) { calls.reply.push(text); }
            });
        },
        set(key, value) { settings[key] = value; schema[key].onChange?.(value); },
        setTime(value) { time = value; },
        changeAccount(id) { activeAccount = id; },
        changeChannel(id) { activeChannel = id; },
        reportSwitch(id) { accountSwitch(id); },
        onShow(handler) { shown = handler; },
        onRender(handler) { render = handler; },
        onAvatar(handler) { avatar = handler; },
        onOffer(handler) { offered = handler; },
        unload() { unload(); }
    };
}

const endpoint = "http://127.0.0.1:" + quoteCardPort + "/v1/quote";

test("pairs Quoter from native settings without commands and rejects closed or stale code prompts", async () => {
    const unavailable = fixture({ enabled: true }, { commandsAvailable: false });
    assert.equal(unavailable.module, undefined);
    const f = fixture({ enabled: true }, { nativePairing: true, commandsAvailable: false });
    assert.equal(f.command, undefined);
    const button = f.schema.quoterPairCompanion;
    assert.equal(button.type, "button");
    button.onPress();
    const first = f.pages.at(-1);
    assert.equal(first.sections[0].maxLength, 48);
    first.sections[0].onSubmit("wrong-code");
    assert.match(f.calls.toast.at(-1), /invalide/);
    first.onClose();
    first.sections[0].onSubmit(localCode);
    f.action.onPress(message());
    await setImmediate();
    assert.deepEqual(f.calls.render, []);

    button.onPress();
    const stale = f.pages.at(-1);
    f.changeAccount(otherAccount);
    f.reportSwitch(otherAccount);
    assert.equal(stale.revoked, true);
    f.changeAccount(accountId);
    f.reportSwitch(accountId);
    stale.sections[0].onSubmit(localCode);
    f.action.onPress(message());
    await setImmediate();
    assert.deepEqual(f.calls.render, []);

    button.onPress();
    const current = f.pages.at(-1);
    current.sections[0].onSubmit(localCode);
    assert.equal(current.revoked, true);
    assert.deepEqual(f.calls.render, []);
    f.action.onPress(message());
    await setImmediate();
    assert.equal(f.calls.render.length, 1);
    assert.equal(f.calls.render[0].url, endpoint);
    assert.equal(f.calls.offer[0].filename, "midnightcord-citation.png");
});

test("the selected quote is previewed before any request and only its displayed fields are sent to the local renderer", async () => {
    const f = fixture({ enabled: true, showWatermark: true, watermark: "Crédit local" });
    assert.ok(f.module);
    f.link();
    assert.equal(f.calls.reply.length, 1);
    assert.ok(!f.calls.reply[0].includes(localCode));
    f.onShow(sheet => {
        assert.deepEqual(f.calls.avatar, []);
        assert.deepEqual(f.calls.render, []);
        return sheet.options.findIndex(option => option.includes("PNG"));
    });
    const context = message();
    assert.equal(f.action.visible(context), true);
    f.action.onPress(context);
    await setImmediate();
    assert.ok(f.calls.sheet[0].text.includes("Salut @Marie [spoiler]\n#salon ㋡"));
    assert.match(f.calls.sheet[0].text, /Auteur public/u);
    assert.match(f.calls.sheet[0].text, /test-author/u);
    assert.match(f.calls.sheet[0].text, /Crédit local/u);
    assert.deepEqual(f.calls.avatar, [{
        url: `https://cdn.discordapp.com/avatars/${authorId}/${avatarHash}.png?size=512`,
        maxBytes: maxQuoteAvatarBytes
    }]);
    assert.equal(f.calls.render.length, 1);
    const request = f.calls.render[0];
    assert.equal(request.url, endpoint);
    assert.equal(request.method, "POST");
    assert.deepEqual(request.headers, { Authorization: "Bearer " + localCode, "Content-Type": "application/json" });
    assert.deepEqual(JSON.parse(request.body), {
        text: "Salut @Marie [spoiler]\n#salon ㋡",
        displayName: "Auteur public", username: "test-author", quoteFont: "M PLUS Rounded 1c",
        grayScale: true, watermark: "Crédit local", format: "png", avatar: portrait.toString("base64url")
    });
    assert.equal(f.calls.offer[0].filename, "midnightcord-citation.png");
    assert.deepEqual(f.calls.offer[0].data, image);
    assert.ok(f.calls.offer[0].buffer.every(byte => byte === 0));
});

test("cancel, an expired or missing session, and invalid or private cached messages avoid all requests", async () => {
    const f = fixture();
    f.action.onPress(message());
    await setImmediate();
    assert.deepEqual(f.calls.sheet, []);
    f.link("mcq1.invalid");
    f.action.onPress(message());
    await setImmediate();
    assert.deepEqual(f.calls.sheet, []);
    f.link();
    f.onShow(sheet => sheet.options.indexOf("Annuler"));
    f.action.onPress(message());
    await setImmediate();
    assert.equal(f.calls.sheet.length, 1);
    f.setTime(lifetime);
    f.action.onPress(message());
    await setImmediate();
    assert.equal(f.calls.sheet.length, 1);
    f.link();
    for (const context of [
        message({ flags: 1 << 6 }),
        message({ flags: 1 << 15 }),
        message({ channel_id: otherChannel }),
        message({ id: authorId }),
        message({ content: { text: "Malformed content" } }),
        { ...message(), currentUserId: otherAccount }
    ]) {
        assert.equal(f.action.visible(context), false);
        f.action.onPress(context);
    }
    await setImmediate();
    assert.equal(f.calls.sheet.length, 1);
    assert.deepEqual(f.calls.avatar, []);
    assert.deepEqual(f.calls.render, []);
    assert.deepEqual(f.calls.offer, []);
});

test("the selected message, channel, account, permission, and lease are rechecked after confirmation", async () => {
    for (const revoke of [
        f => f.changeAccount(otherAccount),
        f => { f.reportSwitch(otherAccount); f.reportSwitch(accountId); },
        f => f.changeChannel(otherChannel),
        f => f.setTime(lifetime),
        f => f.set("quoterEnabled", false),
        f => f.unload(),
        f => f.link(),
        (_f, context) => { context.message.content = "edited message"; },
        (_f, context) => {
            context.messageId = authorId;
            context.message.id = authorId;
        }
    ]) {
        const f = fixture();
        f.link();
        let accept;
        f.onShow(() => new Promise(resolve => { accept = resolve; }));
        const context = message();
        f.action.onPress(context);
        revoke(f, context);
        accept(0);
        await setImmediate();
        assert.deepEqual(f.calls.avatar, []);
        assert.deepEqual(f.calls.render, []);
        assert.deepEqual(f.calls.offer, []);
    }
});

test("a real CDN portrait is optional, bounded and discarded if the authorization changes before rendering", async () => {
    for (const avatar of ["https://example.invalid/avatar.png", "../bad", avatarHash + "?other=private", null]) {
        const f = fixture({ enabled: true, saveAsGif: true });
        f.link();
        f.onShow(sheet => sheet.options.findIndex(option => option.includes("GIF")));
        const context = message();
        context.message.author.avatar = avatar;
        f.action.onPress(context);
        await setImmediate();
        assert.deepEqual(f.calls.avatar, []);
        assert.ok(!Object.hasOwn(JSON.parse(f.calls.render[0].body), "avatar"));
        assert.equal(f.calls.offer[0].filename, "midnightcord-citation.gif");
        assert.deepEqual(f.calls.offer[0].data, gifImage);
    }

    const invalid = fixture();
    invalid.link();
    invalid.onAvatar(async () => ({ status: 200, body: new Uint8Array(gifImage) }));
    invalid.action.onPress(message());
    await setImmediate();
    assert.equal(invalid.calls.avatar.length, 1);
    assert.ok(!Object.hasOwn(JSON.parse(invalid.calls.render[0].body), "avatar"));

    const revoked = fixture();
    revoked.link();
    let completeAvatar;
    revoked.onAvatar(() => new Promise(resolve => { completeAvatar = resolve; }));
    const context = message();
    revoked.action.onPress(context);
    await setImmediate();
    context.message.content = "edited while reading portrait";
    completeAvatar({ status: 200, body: new Uint8Array(portrait) });
    await setImmediate();
    assert.deepEqual(revoked.calls.render, []);
    assert.deepEqual(revoked.calls.offer, []);
});

test("only PNG or GIF with the selected signature and card dimensions reaches the native save dialog", async () => {
    assert.equal(isRenderedQuoteCard(image, "png"), true);
    assert.equal(isRenderedQuoteCard(gifImage, "gif"), true);
    for (const [offered, bytes] of [
        ["png", gifImage], ["gif", image], ["png", portrait], ["gif", gif(1, 1)],
        ["png", image.subarray(0, 32)], ["gif", gifImage.subarray(0, -1)]
    ]) {
        const f = fixture();
        f.link();
        f.onShow(sheet => sheet.options.findIndex(option => option.includes(offered.toUpperCase())));
        f.onRender(async () => response(bytes));
        f.action.onPress(message({ author: { id: authorId, username: "test-author" } }));
        await setImmediate();
        assert.equal(f.calls.render.length, 1);
        assert.deepEqual(f.calls.offer, []);
    }
});

test("an account switch while rendering discards the response and an unauthorized renderer expires the pairing", async () => {
    const f = fixture();
    f.link();
    let complete;
    f.onRender(() => new Promise(resolve => { complete = resolve; }));
    f.action.onPress(message({ author: { id: authorId, username: "test-author" } }));
    await setImmediate();
    f.changeAccount(otherAccount);
    complete({ status: 200, ok: true, text() { throw new Error("stale response parsed"); } });
    await setImmediate();
    assert.deepEqual(f.calls.offer, []);
    assert.deepEqual(f.calls.toast, []);

    f.changeAccount(accountId);
    f.link();
    f.onRender(async () => response(image, 401));
    f.action.onPress(message());
    await setImmediate();
    assert.match(f.calls.toast.at(-1), /expiré/u);
    f.action.onPress(message());
    await setImmediate();
    assert.equal(f.calls.render.length, 2);
    assert.deepEqual(f.calls.offer, []);
});

test("policy rejects oversized, ambiguous spoiler or secret text and prevents unsafe avatar locations", () => {
    const settings = { quoteFont: "Open Sans", grayscale: true, showWatermark: false, watermark: "", saveAsGif: false };
    const fabricated = "ghp_" + "aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY";
    for (const content of ["a".repeat(1601), "line\n".repeat(25), "||unclosed", fabricated]) {
        assert.equal(prepareQuoteCard(message({ content }).message, settings), undefined);
    }
    const selected = message();
    selected.message.author.avatar = "https://cdn.discordapp.com.evil.invalid/avatar.png";
    assert.equal(prepareQuoteCard(selected.message, settings).avatar, undefined);
});

test("native pairing without commands saves real offline PNG and GIF cards from the loopback companion", {
    skip: !process.env.MIDNIGHTCORD_QUOTER_RENDER,
    timeout: 30_000
}, async t => {
    const runtime = await createQuoterRuntime();
    t.after(() => runtime.close());
    const companion = await startQuoterCompanion(runtime, { port: 0 });
    t.after(() => companion.close());
    const native = fixture({ enabled: true }, { fetchBytes: undefined, nativePairing: true, commandsAvailable: false });
    native.schema.quoterPairCompanion.onPress();
    native.pages.at(-1).sections[0].onSubmit(companion.code);
    native.onRender(async (url, init) => {
        assert.equal(url, endpoint);
        const reply = await fetch(`http://127.0.0.1:${companion.port}/v1/quote`, { ...init, signal: t.signal });
        const body = await reply.text();
        return { status: reply.status, ok: reply.ok, text: () => body };
    });

    for (const format of ["png", "gif"]) {
        const done = Promise.withResolvers();
        native.onOffer(done.resolve);
        native.onShow(sheet => sheet.options.findIndex(option => option.includes(format.toUpperCase())));
        native.action.onPress(message());
        await done.promise;
        await setImmediate();
        const saved = native.calls.offer.at(-1);
        assert.equal(saved.filename, "midnightcord-citation." + format);
        assert.equal(isRenderedQuoteCard(saved.data, format), true);
        assert.ok(saved.buffer.every(byte => byte === 0));
    }
    assert.equal(native.calls.render.length, 2);
    assert.deepEqual(native.calls.avatar, []);
});
