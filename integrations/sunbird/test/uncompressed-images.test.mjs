/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerUncompressedImages } from "../uncompressed-images.mts";

const messageId = "1290070000000000001";
const channelId = "1290070000000000002";
const attachmentId = "1290070000000000003";
const accountId = "1290070000000000004";
const nextAccountId = "1290070000000000005";
const otherAttachmentId = "1290070000000000006";
const hiddenAttachmentId = "1290070000000000007";
const changedChannelId = "1290070000000000008";
const guildId = "1290070000000000009";
const messagePath = `/channels/${channelId}/messages/${messageId}`;
const filename = "image étoile.png";
const address = `https://cdn.discordapp.com/attachments/${channelId}/${attachmentId}/${encodeURIComponent(filename)}`;
const secondAddress = `https://cdn.discordapp.com/attachments/${channelId}/${otherAttachmentId}/another.webp`;
const signature = `is=1aa23&hm=${"c".repeat(64)}&ex=1bb23`;
const thumbnail = `${address}?width=500&is=1aa23&height=250&hm=${"c".repeat(64)}&format=webp&quality=lossless&ex=1bb23&`;

function context(attachment = {}, message = {}) {
    return {
        messageId,
        currentUserId: accountId,
        channelId,
        guildId,
        message: {
            id: messageId,
            channel_id: channelId,
            guild_id: guildId,
            type: 0,
            attachments: [{ id: attachmentId, filename, url: thumbnail, width: 4000, height: 2000, content_type: "image/png", ...attachment }],
            ...message
        }
    };
}

function multiple() {
    const candidate = context();
    candidate.message.attachments.push(
        { id: otherAttachmentId, filename: "another.webp", url: secondAddress, width: 600, height: 450 },
        { ...candidate.message.attachments[0], id: hiddenAttachmentId, flags: 1 << 3 }
    );
    return candidate;
}

function response(message, status = 200) {
    return { status, ok: status === 200, text: () => JSON.stringify(message) };
}

function fixture({ enabled, chooser = true, failed = false, lookup } = {}) {
    const opened = [];
    const toasts = [];
    const choices = [];
    const reads = [];
    const events = new Map();
    let place = { currentUserId: accountId, channelId, guildId };
    let verified;
    let action, accountSwitch, unload, schema, setting;
    let removalCount = 0;
    const module = registerUncompressedImages({
        settings: {
            define({ uncompressedImagesEnabled }) {
                schema = uncompressedImagesEnabled;
                setting = schema.default;
                return { get uncompressedImagesEnabled() { return setting; } };
            }
        },
        discord: {
            getForForeground(account, route) {
                reads.push([account, route]);
                return lookup ? lookup(account, route) : Promise.resolve(response(verified));
            }
        },
        gateway: { messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        on(event, handler) { events.set(event, handler); },
        ui: {
            currentPlace: () => place,
            addMessageAction(registered) {
                action = registered;
                return () => { removalCount++; };
            },
            choose: chooser ? options => new Promise(resolve => choices.push({ options, resolve })) : undefined,
            openUrl(url) {
                if (failed) throw new Error("internal failed navigation");
                opened.push(url);
            },
            toast(value) { toasts.push(value); }
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled });
    return {
        module, action, unload, choices, opened, reads, toasts,
        switchAccount(value) {
            place = { ...place, currentUserId: value };
            accountSwitch(value);
        },
        move(value) { place = { ...place, ...value }; },
        change(event, payload) { events.get(event)(payload); },
        click(candidate, fresh = candidate.message) {
            action.visible(candidate);
            verified = fresh;
            action.onPress(candidate);
        },
        setEnabled(value) { setting = value; schema.onChange(); },
        get removalCount() { return removalCount; }
    };
}

test("opens the refreshed signed original explicitly and leaves the thumbnail and dimensions intact", async () => {
    assert.equal(registerUncompressedImages({ ui: {} }), undefined);
    const tool = fixture();
    const candidate = context();
    assert.equal(tool.module.title, "Images originales");
    assert.equal(tool.action.visible(candidate), false);
    tool.action.onPress(candidate);
    tool.setEnabled(true);
    assert.equal(tool.action.visible(candidate), true);
    assert.deepEqual(tool.opened, []);
    const renewed = `is=2aa23&hm=${"e".repeat(64)}&ex=2bb23`;
    tool.click(candidate, context({ url: `${address}?${renewed}` }).message);
    await setImmediate();
    tool.click(context({ url: `${address}?ex=1`, proxy_url: thumbnail.replace("cdn.discordapp.com", "media.discordapp.net") }));
    await setImmediate();
    tool.click(context({ url: address }));
    await setImmediate();
    assert.deepEqual(tool.reads, Array.from({ length: 3 }, () => [accountId, messagePath]));
    assert.deepEqual(tool.opened, [`${address}?${renewed}`, `${address}?${signature}`, address]);
    assert.deepEqual(candidate, context());
});

test("omits hidden or non-image attachments and rejects invalid CDN paths and queries", () => {
    const tool = fixture({ enabled: true });
    const rejected = [
        context({ url: address.replace("https:", "http:") }),
        context({ url: address.replace("discordapp.com", "discordapp.com.evil.example") }),
        context({ url: address.replace("discordapp.com", "discordapp.com@evil.example") }),
        context({ url: address.replace("discordapp.com", "discordapp.com:443") }),
        context({ url: address.replace("/attachments/", "/ephemeral-attachments/") }),
        context({ url: address.replace(channelId, otherAttachmentId) }),
        context({ url: address.replace(attachmentId, otherAttachmentId) }),
        context({ url: address.replace(".png", "%2F.png") }),
        context({ url: `${address}#fragment` }),
        context({ url: `${address}\n` }),
        context({ url: `${address}?ex=1` }),
        context({ url: `${address}?${signature}&ex=1` }),
        context({ url: `${address}?${signature}&redirect=another.example` }),
        context({ url: secondAddress, filename: "not-the-right-file.webp" }),
        context({ content_type: "text/html" }),
        context({ width: null }),
        context({ ephemeral: true }),
        context({ is_thumbnail: true }),
        context({ is_spoiler: true }),
        context({ filename: `SPOILER_${filename}`, url: address.replace("/image", "/SPOILER_image") }),
        ...[1, 3, 4, 6, 7].map(bit => context({ flags: 1 << bit })),
        ...[6, 7, 14, 15].map(bit => context({}, { flags: 1 << bit })),
        context({ filename: "\u202eknown.png" }),
        context({ content_type: ["image/png"] }),
        context({}, { guild_id: changedChannelId }),
        context({}, { type: 20 }),
        context({}, { deleted: true }),
        { ...context(), channelId: changedChannelId },
        { ...context(), messageId: otherAttachmentId },
        { ...context(), currentUserId: null }
    ];
    for (const [index, candidate] of rejected.entries()) {
        assert.equal(tool.action.visible(candidate), false, `accepted fixture ${index}`);
        tool.action.onPress(candidate);
    }
    assert.deepEqual(tool.opened, []);
});

test("selects a specific visible image, and a single image needs no chooser", async () => {
    const standalone = fixture({ enabled: true, chooser: false });
    assert.equal(standalone.action.visible(context()), true);
    assert.equal(standalone.action.visible(multiple()), false);
    standalone.action.onPress(multiple());
    standalone.click(context());
    await setImmediate();
    assert.deepEqual(standalone.opened, [`${address}?${signature}`]);

    const tool = fixture({ enabled: true });
    const candidate = multiple();
    assert.equal(tool.action.visible(candidate), true);
    tool.click(candidate);
    tool.click(candidate);
    assert.equal(tool.choices.length, 1);
    assert.deepEqual(tool.choices[0].options.options, [filename, "another.webp"]);
    assert.deepEqual(tool.opened, []);
    tool.choices[0].resolve(1);
    await setImmediate();
    assert.deepEqual(tool.opened, [secondAddress]);
});

test("ignores dismissed selections and pending work invalidated by setting, account, or unload", async () => {
    const tool = fixture({ enabled: true });
    const candidate = multiple();
    tool.click(candidate);
    tool.choices[0].resolve(-1);
    await setImmediate();
    tool.click(candidate);
    tool.setEnabled(false);
    tool.setEnabled(true);
    tool.choices[1].resolve(1);
    await setImmediate();
    tool.click(candidate);
    tool.switchAccount(nextAccountId);
    tool.choices[2].resolve(1);
    await setImmediate();
    assert.equal(tool.action.visible(candidate), false);
    const next = { ...candidate, currentUserId: nextAccountId };
    assert.equal(tool.action.visible(next), true);
    tool.click(next);
    tool.unload();
    tool.unload();
    tool.choices[3].resolve(1);
    await setImmediate();
    assert.equal(tool.action.visible(next), false);
    assert.equal(tool.removalCount, 1);
    assert.deepEqual(tool.opened, []);
});

test("shows a plain local error if native openUrl fails", async () => {
    const tool = fixture({ enabled: true, failed: true });
    tool.click(context());
    await setImmediate();
    assert.deepEqual(tool.toasts, ["Impossible d’ouvrir l’image originale."]);
});

test("refuses an old menu after a channel change and a substituted image without making a Discord read", () => {
    const tool = fixture({ enabled: true });
    const candidate = context();
    assert.equal(tool.action.visible(candidate), true);
    tool.move({ channelId: changedChannelId });
    tool.action.onPress(candidate);
    tool.move({ channelId });
    tool.action.onPress(candidate);
    assert.equal(tool.action.visible(candidate), true);
    tool.action.onPress(context({ width: 999 }));
    assert.deepEqual(tool.reads, []);
    assert.deepEqual(tool.opened, []);
});

test("revokes the image choice or Discord read on source changes", async () => {
    let resolve;
    const tool = fixture({ enabled: true, lookup: () => new Promise(complete => { resolve = complete; }) });
    tool.click(multiple());
    tool.change("bulk", { channel_id: channelId, guild_id: guildId, ids: [messageId] });
    tool.choices[0].resolve(0);
    await setImmediate();
    assert.deepEqual(tool.reads, []);

    tool.click(context());
    tool.change("update", { channel_id: channelId, guild_id: guildId, id: messageId });
    resolve(response(context().message));
    await setImmediate();
    assert.equal(tool.reads.length, 1);
    assert.deepEqual(tool.opened, []);
    assert.deepEqual(tool.toasts, []);
});

test("rejects a channel switch after read and rejects images missing from the verified message", async () => {
    let resolve;
    const tool = fixture({ enabled: true, lookup: () => new Promise(complete => { resolve = complete; }) });
    tool.click(context());
    tool.move({ channelId: changedChannelId });
    resolve(response(context().message));
    await setImmediate();
    assert.deepEqual(tool.toasts, []);
    tool.move({ channelId });
    tool.click(context());
    resolve(response(context({ flags: 1 << 3 }).message));
    await setImmediate();
    tool.click(context());
    resolve(response(context().message, 403));
    await setImmediate();
    assert.deepEqual(tool.reads, Array.from({ length: 3 }, () => [accountId, messagePath]));
    assert.deepEqual(tool.opened, []);
    assert.deepEqual(tool.toasts, Array(2).fill("Cette image du message n’est plus disponible."));
});
