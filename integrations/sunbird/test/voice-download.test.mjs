/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerVoiceDownload } from "../voice-download.mts";

const messageId = "1290070000000000001";
const channelId = "1290070000000000002";
const attachmentId = "1290070000000000003";
const accountId = "1290070000000000004";
const nextAccountId = "1290070000000000005";
const filename = "voice-message.ogg";
const cdnUrl = `https://cdn.discordapp.com/attachments/${channelId}/${attachmentId}/${filename}`;
const syntheticQuery = `is=1aa23&hm=${"c".repeat(64)}&ex=1bb23`;

function context(attachment = {}, message = {}) {
    return {
        messageId,
        currentUserId: accountId,
        message: {
            id: messageId,
            channel_id: channelId,
            flags: 1 << 13,
            attachments: [{ id: attachmentId, filename, url: `${cdnUrl}?${syntheticQuery}`, content_type: "audio/ogg", ...attachment }],
            ...message
        }
    };
}

function fixture({ enabled, failed = false } = {}) {
    const settings = { voiceDownloadEnabled: false };
    const opened = [];
    const toasts = [];
    let action;
    let unload;
    let accountSwitch;
    let removalCount = 0;
    const module = registerVoiceDownload({
        settings: {
            define(schema) {
                assert.equal(schema.voiceDownloadEnabled.type, "switch");
                settings.voiceDownloadEnabled = schema.voiceDownloadEnabled.default;
                return settings;
            }
        },
        ui: {
            addMessageAction(registered) {
                action = registered;
                return () => { removalCount++; };
            },
            openUrl(url) {
                if (failed) throw new Error("internal failed navigation");
                opened.push(url);
            },
            toast(value) { toasts.push(value); }
        },
        onUnload(cleanup) { unload = cleanup; },
        onAccountSwitch(callback) { accountSwitch = callback; }
    }, { enabled });
    return { module, settings, action, accountSwitch, unload, opened, toasts, get removalCount() { return removalCount; } };
}

test("opens only explicitly selected voice files and preserves their CDN query", () => {
    assert.equal(registerVoiceDownload({ ui: {} }), undefined);
    const tool = fixture();
    assert.equal(tool.module.title, "Téléchargement des vocaux");
    assert.equal(tool.action.visible(context()), false);
    tool.action.onPress(context());
    tool.settings.voiceDownloadEnabled = true;
    assert.equal(tool.action.visible(context()), true);
    assert.deepEqual(tool.opened, []);
    tool.action.onPress(context());
    tool.action.onPress(context({ url: cdnUrl, content_type: undefined }));
    assert.deepEqual(tool.opened, [`${cdnUrl}?${syntheticQuery}`, cdnUrl]);
});

test("rejects foreign, inconsistent, ephemeral, and nonvoice attachments", () => {
    const tool = fixture({ enabled: true });
    const rejected = [
        context({}, { flags: 0 }),
        context({}, { flags: (1 << 13) | (1 << 6) }),
        context({}, { attachments: [] }),
        context({}, { attachments: [context().message.attachments[0], context().message.attachments[0]] }),
        context({}, { channel_id: nextAccountId }),
        context({ id: nextAccountId }),
        context({ ephemeral: true }),
        context({ content_type: "text/html" }),
        context({ filename: "other.ogg" }),
        context({ filename: "voice-message.html", url: cdnUrl.replace(/\.ogg$/, ".html") }),
        context({ url: cdnUrl.replace("https:", "http:") }),
        context({ url: cdnUrl.replace("discordapp.com", "discordapp.com.host.example") }),
        context({ url: cdnUrl.replace("discordapp.com", "discordapp.com@host.example") }),
        context({ url: cdnUrl.replace("/attachments/", "/attachments/%2f") }),
        context({ url: cdnUrl + "#fragment" }),
        context({ url: cdnUrl + "\n" }),
        context({ url: `${cdnUrl}?${syntheticQuery}&ex=1` }),
        context({ url: cdnUrl + "?go=https://host.example" }),
        { ...context(), messageId: nextAccountId },
        { ...context(), currentUserId: null }
    ];
    for (const candidate of rejected) {
        assert.equal(tool.action.visible(candidate), false);
        tool.action.onPress(candidate);
    }
    assert.deepEqual(tool.opened, []);
});

test("rechecks the selected account and hides browser errors behind a stable local message", () => {
    const tool = fixture({ enabled: true, failed: true });
    assert.equal(tool.action.visible(context()), true);
    tool.accountSwitch(nextAccountId);
    tool.action.onPress(context());
    assert.deepEqual(tool.toasts, []);
    tool.action.onPress({ ...context(), currentUserId: nextAccountId });
    assert.deepEqual(tool.toasts, ["Impossible d’ouvrir le message vocal dans le navigateur."]);
    tool.unload();
    assert.equal(tool.removalCount, 1);
    assert.equal(tool.action.visible({ ...context(), currentUserId: nextAccountId }), false);
});
