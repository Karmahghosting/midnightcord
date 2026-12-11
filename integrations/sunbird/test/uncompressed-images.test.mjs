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
const filename = "image étoile.png";
const address = `https://cdn.discordapp.com/attachments/${channelId}/${attachmentId}/${encodeURIComponent(filename)}`;
const secondAddress = `https://cdn.discordapp.com/attachments/${channelId}/${otherAttachmentId}/another.webp`;
const signature = `is=1aa23&hm=${"c".repeat(64)}&ex=1bb23`;
const thumbnail = `${address}?width=500&is=1aa23&height=250&hm=${"c".repeat(64)}&format=webp&quality=lossless&ex=1bb23&`;

function context(attachment = {}, message = {}) {
    return {
        messageId,
        currentUserId: accountId,
        message: {
            id: messageId,
            channel_id: channelId,
            attachments: [{ id: attachmentId, filename, url: thumbnail, width: 4000, height: 2000, content_type: "image/png", ...attachment }],
            ...message
        }
    };
}

function multiple() {
    const candidate = context();
    candidate.message.attachments.push(
        { id: otherAttachmentId, filename: "another.webp", url: secondAddress, width: 600, height: 450 },
        { ...candidate.message.attachments[0], flags: 1 << 3 }
    );
    return candidate;
}

function fixture({ enabled, chooser = true, failed = false } = {}) {
    const opened = [];
    const toasts = [];
    const choices = [];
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
        ui: {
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
        module, action, accountSwitch, unload, choices, opened, toasts,
        setEnabled(value) { setting = value; schema.onChange(); },
        get removalCount() { return removalCount; }
    };
}

test("opens the signed original explicitly and leaves the thumbnail URL and dimensions intact", () => {
    assert.equal(registerUncompressedImages({ ui: {} }), undefined);
    const tool = fixture();
    const candidate = context();
    assert.equal(tool.module.title, "Images originales");
    assert.equal(tool.action.visible(candidate), false);
    tool.action.onPress(candidate);
    tool.setEnabled(true);
    assert.equal(tool.action.visible(candidate), true);
    assert.deepEqual(tool.opened, []);
    tool.action.onPress(candidate);
    tool.action.onPress(context({ url: `${address}?ex=1`, proxy_url: thumbnail.replace("cdn.discordapp.com", "media.discordapp.net") }));
    tool.action.onPress(context({ url: address }));
    assert.deepEqual(tool.opened, [`${address}?${signature}`, `${address}?${signature}`, address]);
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
        ...[6, 15].map(bit => context({}, { flags: 1 << bit })),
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
    standalone.action.onPress(context());
    assert.deepEqual(standalone.opened, [`${address}?${signature}`]);

    const tool = fixture({ enabled: true });
    const candidate = multiple();
    assert.equal(tool.action.visible(candidate), true);
    tool.action.onPress(candidate);
    tool.action.onPress(candidate);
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
    tool.action.onPress(candidate);
    tool.choices[0].resolve(-1);
    await setImmediate();
    tool.action.onPress(candidate);
    tool.setEnabled(false);
    tool.setEnabled(true);
    tool.choices[1].resolve(1);
    await setImmediate();
    tool.action.onPress(candidate);
    tool.accountSwitch(nextAccountId);
    tool.choices[2].resolve(1);
    await setImmediate();
    assert.equal(tool.action.visible(candidate), false);
    const next = { ...candidate, currentUserId: nextAccountId };
    assert.equal(tool.action.visible(next), true);
    tool.action.onPress(next);
    tool.unload();
    tool.unload();
    tool.choices[3].resolve(1);
    await setImmediate();
    assert.equal(tool.action.visible(next), false);
    assert.equal(tool.removalCount, 1);
    assert.deepEqual(tool.opened, []);
});

test("shows a plain local error if native openUrl fails", () => {
    const tool = fixture({ enabled: true, failed: true });
    tool.action.onPress(context());
    assert.deepEqual(tool.toasts, ["Impossible d’ouvrir l’image originale."]);
});
