/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerCopyFileContents } from "../copy-file-contents.mts";

const firstAccount = "123456789012345678";
const secondAccount = "223456789012345678";
const channelId = "323456789012345678";
const otherChannelId = "423456789012345678";
const messageId = "523456789012345678";
const attachmentId = "623456789012345678";
const otherAttachmentId = "723456789012345678";
const place = { channelId, currentUserId: firstAccount };
const attachmentText = "Équipe 👋\n**brut** <@123>\n";
const attachmentData = new TextEncoder().encode(attachmentText);
const signature = `?is=123&hm=${"b".repeat(64)}&ex=abc`;
const address = `https://cdn.discordapp.com/attachments/${channelId}/${attachmentId}/Mon%20fichier.txt${signature}`;

function fixture(defaults, {
    platform = "windows", choices = [], initialPlace, revocable = false, responses, chooser = true,
    pickLocal, commands = true, nativeClose = false
} = {}) {
    let definition, openLocal;
    let command;
    let action;
    let cleanup;
    let accountSwitch;
    let registrations = 0;
    let currentPlace = initialPlace;
    const stored = {};
    const replies = [];
    const sheets = [];
    const copied = [];
    const fetches = [];
    const pages = [];
    const pickers = [];
    const localPickers = [];
    const toasts = [];
    const module = registerCopyFileContents({
        platform,
        fetchBytes: responses ? (url, options) => {
            fetches.push({ url, options });
            return Promise.resolve(responses.shift());
        } : undefined,
        settings: {
            define({ copyFileContentsEnabled, copyFileContentsOpen }) {
                definition = copyFileContentsEnabled;
                openLocal = copyFileContentsOpen;
                stored.copyFileContentsEnabled = definition.default;
                return stored;
            }
        },
        ...(commands && { commands: {
            register(value) {
                assert.equal(command, undefined);
                command = value;
                registrations++;
                return () => { command = undefined; };
            }
        } }),
        ui: {
            ...(initialPlace && { currentPlace() { return currentPlace; } }),
            ...(nativeClose && { supportsRevocablePageOnClose: true }),
            ...(pickLocal && { chooseLocalFiles(options) { localPickers.push(options); return pickLocal(); } }),
            addMessageAction(value) {
                action = value;
                return () => { action = undefined; };
            },
            choose: chooser ? options => {
                pickers.push(options);
                return Promise.resolve(choices.length ? choices.shift() : -1);
            } : undefined,
            openRevocablePage: revocable ? options => {
                const page = { ...options, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; } };
            } : undefined,
            showSheet(options) {
                sheets.push(options);
                return Promise.resolve(choices.length ? choices.shift() : -1);
            },
            copy(text) { copied.push(text); },
            toast(text) { toasts.push(text); }
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { cleanup = handler; }
    }, defaults);
    return {
        module, sheets, replies, copied, fetches, pages, pickers, localPickers, toasts, openLocal,
        get action() { return action; },
        get command() { return command; },
        get registrations() { return registrations; },
        set(value) {
            stored.copyFileContentsEnabled = value;
            definition.onChange();
        },
        setPlace(value) { currentPlace = value; },
        switchAccount(id) { accountSwitch(id); },
        unload() { cleanup(); },
        execute(data, currentUserId = firstAccount, channelId) {
            return command.execute("", {
                currentUserId, channelId,
                options: { fichier: { filename: "local.txt", data } },
                reply(text) { replies.push(text); return ""; }
            });
        }
    };
}

function attachmentContext(attachment = {}, message = {}) {
    return {
        ...place,
        messageId,
        message: {
            id: messageId, channel_id: channelId,
            attachments: [{ id: attachmentId, filename: "Mon fichier.txt", url: address, size: attachmentData.byteLength,
                content_type: "text/plain; charset=UTF-8", ...attachment }],
            ...message
        }
    };
}

function previewButton(page, label) {
    return page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
}

test("the desktop chooser is opt-in and unregisters on disable or unload", () => {
    const tool = fixture();
    assert.equal(fixture({ enabled: true }, { platform: "ios" }).module, undefined);
    tool.module.refresh();
    assert.equal(tool.command, undefined);
    tool.set(true);
    tool.module.refresh();
    assert.equal(tool.registrations, 1);
    assert.equal(tool.command.name, "midnightcord-copier-fichier");
    assert.equal(tool.command.options[0].type, "attachment");
    tool.set(false);
    assert.equal(tool.command, undefined);
    tool.set(true);
    tool.unload();
    tool.set(true);
    assert.equal(tool.registrations, 2);
    assert.equal(tool.command, undefined);
});

test("shows the complete file with literal markup and copies only after explicit selection", async () => {
    const tool = fixture({ enabled: true }, { choices: [-1, 0] });
    tool.module.refresh();
    const text = "Équipe 👋\r\n**brut**\n\tfin\n";
    const data = new TextEncoder().encode("\uFEFF" + text);
    assert.equal(await tool.execute(data), undefined);
    assert.equal(tool.sheets[0].text, text);
    assert.equal(tool.sheets[0].monospace, true);
    assert.equal(tool.sheets[0].highlight, false);
    assert.deepEqual(tool.copied, []);
    assert.equal(await tool.execute(data), undefined);
    assert.deepEqual(tool.copied, [text]);
    assert.deepEqual(tool.replies, []);
});

test("leaves oversized, empty, binary and malformed UTF-8 files out of the viewer and clipboard", async () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    await tool.execute(new Uint8Array(24 * 1024 + 1));
    assert.match(tool.replies.at(-1), /24 Kio/);
    await tool.execute(new Uint8Array());
    assert.match(tool.replies.at(-1), /aucun texte/);
    await tool.execute(new Uint8Array([0x41, 0, 0x42]));
    assert.match(tool.replies.at(-1), /UTF-8/);
    await tool.execute(new Uint8Array([0xc3, 0x28]));
    assert.match(tool.replies.at(-1), /UTF-8/);
    assert.deepEqual(tool.sheets, []);
    assert.deepEqual(tool.copied, []);
});

test("a stale preview cannot write to the clipboard after an account switch", async () => {
    let answer;
    const pending = new Promise(resolve => { answer = resolve; });
    const tool = fixture({ enabled: true }, { choices: [pending, 0] });
    tool.module.refresh();
    const data = new TextEncoder().encode("un texte");
    const viewing = tool.execute(data);
    assert.equal(tool.sheets.length, 1);
    tool.switchAccount(secondAccount);
    await tool.execute(data, firstAccount);
    assert.equal(tool.sheets.length, 1);
    answer(0);
    await viewing;
    assert.deepEqual(tool.copied, []);
    await tool.execute(data, secondAccount);
    assert.deepEqual(tool.copied, ["un texte"]);
});

test("previews an explicitly selected original Discord attachment and copies only on request", async () => {
    const tool = fixture({ enabled: true }, { initialPlace: place, revocable: true,
        responses: [{ status: 200, body: attachmentData }] });
    const context = attachmentContext();
    assert.equal(tool.action.visible(context), true);
    assert.deepEqual(tool.fetches, []);
    tool.action.onPress(context);
    await setImmediate();
    assert.deepEqual(tool.fetches, [{ url: address, options: { maxBytes: attachmentData.byteLength } }]);
    assert.deepEqual(tool.pages[0].sections[0], { type: "text", title: "Mon fichier.txt", text: attachmentText });
    assert.deepEqual(tool.copied, []);
    previewButton(tool.pages[0], "Copier le texte").onPress();
    assert.deepEqual(tool.copied, [attachmentText]);
    tool.set(false);
    assert.equal(tool.pages[0].revoked, true);
    previewButton(tool.pages[0], "Copier le texte").onPress();
    assert.deepEqual(tool.copied, [attachmentText]);
    tool.unload();
    assert.equal(tool.action, undefined);
});

test("rejects attachments without exact visibility, identity, type, size or an original Discord URL", () => {
    const tool = fixture({ enabled: true }, { initialPlace: place, revocable: true, responses: [] });
    const invalid = [
        { ...attachmentContext(), currentUserId: null },
        { ...attachmentContext(), currentUserId: secondAccount },
        { ...attachmentContext(), messageId: otherAttachmentId },
        { ...attachmentContext(), channelId: otherChannelId },
        attachmentContext({}, { channel_id: otherChannelId }),
        attachmentContext({}, { flags: 1 << 6 }),
        attachmentContext({ flags: 1 << 3 }),
        attachmentContext({ ephemeral: true }),
        attachmentContext({ is_spoiler: true }),
        attachmentContext({ filename: "SPOILER_Mon fichier.txt" }),
        attachmentContext({ size: 0 }),
        attachmentContext({ size: 1.5 }),
        attachmentContext({ size: 24 * 1024 + 1 }),
        attachmentContext({ content_type: "image/png" }),
        attachmentContext({ url: `${address}&width=12` }),
        attachmentContext({ url: `${address}&` }),
        attachmentContext({ url: `${address}#fragment` }),
        attachmentContext({ url: address.replace("cdn.discordapp.com", "media.discordapp.net") }),
        attachmentContext({ url: address.replace("discordapp.com", "discordapp.com.invalid") }),
        attachmentContext({ url: address.replace(attachmentId, otherAttachmentId) }),
        attachmentContext({ url: undefined, proxy_url: address })
    ];
    for (const context of invalid) {
        assert.equal(tool.action.visible(context), false);
        tool.action.onPress(context);
    }
    assert.deepEqual(tool.fetches, []);
    assert.equal(fixture({ enabled: true }, { revocable: true, responses: [] }).action, undefined);
    assert.equal(fixture({ enabled: true }, { initialPlace: place, responses: [] }).action, undefined);
});

test("chooses one file and checks the account, attachment, and message after the chooser", async () => {
    let finishChoice;
    const pending = new Promise(resolve => { finishChoice = resolve; });
    const secondAddress = `https://cdn.discordapp.com/attachments/${channelId}/${otherAttachmentId}/journal.log`;
    const context = attachmentContext();
    context.message.attachments.push({ id: otherAttachmentId, filename: "journal.log", url: secondAddress, size: attachmentData.byteLength });
    const tool = fixture({ enabled: true }, { initialPlace: place, revocable: true, choices: [pending, -1, 1],
        responses: [{ status: 200, body: attachmentData }] });
    const withoutChooser = fixture({ enabled: true }, { initialPlace: place, revocable: true, chooser: false, responses: [] });
    assert.equal(withoutChooser.action.visible(context), false);
    tool.action.onPress(context);
    assert.deepEqual(tool.pickers[0].options, ["Mon fichier.txt", "journal.log"]);
    const replaced = { ...context.message.attachments[1], url: `${secondAddress}${signature}` };
    context.message.attachments[1] = replaced;
    finishChoice(1);
    await setImmediate();
    assert.deepEqual(tool.fetches, []);
    tool.action.onPress(context);
    await setImmediate();
    assert.deepEqual(tool.fetches, []);
    tool.action.onPress(context);
    await setImmediate();
    assert.deepEqual(tool.fetches, [{ url: replaced.url, options: { maxBytes: attachmentData.byteLength } }]);
    assert.equal(tool.pages[0].sections[0].title, "journal.log");
});

test("rejects partial, oversized, malformed and stale responses before displaying them", async () => {
    let finishFetch;
    const stale = new Promise(resolve => { finishFetch = resolve; });
    const tool = fixture({ enabled: true }, { initialPlace: place, revocable: true, responses: [
        { status: 206, body: attachmentData }, { status: 200, body: attachmentData.subarray(0, -1) },
        { status: 200, body: new Uint8Array(24 * 1024 + 1) }, { status: 200, body: new Uint8Array(attachmentData.byteLength) },
        { status: 200, body: new Uint8Array(attachmentData.byteLength).fill(0xff) }, stale, { status: 200, body: attachmentData }
    ] });
    const context = attachmentContext();
    for (let attempt = 0; attempt < 5; attempt++) {
        tool.action.onPress(context);
        await setImmediate();
    }
    assert.deepEqual(tool.pages, []);
    assert.equal(tool.toasts.length, 5);

    tool.action.onPress(context);
    tool.setPlace({ ...place, currentUserId: secondAccount });
    finishFetch({ status: 200, body: attachmentData });
    await setImmediate();
    assert.deepEqual(tool.pages, []);
    assert.equal(tool.toasts.length, 5);

    tool.setPlace(place);
    tool.action.onPress(context);
    await setImmediate();
    tool.switchAccount(secondAccount);
    assert.equal(tool.pages[0].revoked, true);
    previewButton(tool.pages[0], "Copier le texte").onPress();
    assert.deepEqual(tool.copied, []);
});

test("the native local-file command resolves a null account and revokes its preview when the live context changes", async () => {
    const tool = fixture({ enabled: true }, { initialPlace: place, revocable: true });
    tool.module.refresh();
    const data = new TextEncoder().encode("un texte local");
    assert.equal(await tool.execute(data, null, channelId), undefined);
    assert.deepEqual(tool.sheets, []);
    previewButton(tool.pages[0], "Copier le texte").onPress();
    assert.deepEqual(tool.copied, ["un texte local"]);
    tool.setPlace({ ...place, channelId: otherChannelId });
    previewButton(tool.pages[0], "Copier le texte").onPress();
    assert.equal(tool.pages[0].revoked, true);
    await tool.execute(data, null, channelId);
    assert.equal(tool.pages.length, 1);
    assert.deepEqual(tool.copied, ["un texte local"]);
});

test("native settings and Backpack preview one selected text file without a command or network request", async () => {
    const text = "Équipe 👋\r\n**brut** <@123>\n\tfin\n";
    const first = new TextEncoder().encode("\uFEFF" + text);
    const second = Uint8Array.from(first);
    const files = [
        [{ filename: "Notes personnelles.log", data: first }],
        [{ filename: "C:\\private-folder\\notes.log", data: second }]
    ];
    const tool = fixture({}, {
        initialPlace: place, revocable: true, nativeClose: true, commands: false, responses: [],
        pickLocal: async () => files.shift()
    });
    const action = tool.module.buttons[0];
    assert.equal(tool.command, undefined);
    assert.equal(action.label, "Prévisualiser un fichier texte local");
    assert.equal(tool.openLocal.title, action.label);
    tool.openLocal.onPress();
    assert.match(tool.toasts.at(-1), /Active la copie/u);
    assert.deepEqual(tool.localPickers, []);
    tool.set(true);

    tool.openLocal.onPress();
    await setImmediate();
    assert.deepEqual(tool.localPickers, [{ maxBytes: 24 * 1024, maxFiles: 1 }]);
    assert.deepEqual(tool.pages[0].sections[0], { type: "text", title: "Notes personnelles.log", text });
    assert.ok(first.every(byte => byte === 0));
    assert.deepEqual(tool.copied, []);
    const original = previewButton(tool.pages[0], "Copier le texte");
    original.onPress();
    assert.deepEqual(tool.copied, [text]);
    tool.pages[0].onClose();
    original.onPress();
    assert.deepEqual(tool.copied, [text]);

    action.onPress();
    await setImmediate();
    assert.deepEqual(tool.pages[1].sections[0], { type: "text", text });
    assert.ok(second.every(byte => byte === 0));
    assert.deepEqual(tool.fetches, []);
    assert.deepEqual(tool.copied, [text]);
});

test("the native picker rejects oversized, empty, binary, malformed and multiple files and wipes their bytes", async () => {
    const oversized = new Uint8Array(24 * 1024 + 1).fill(65);
    const empty = new Uint8Array();
    const binary = new Uint8Array([0x41, 0, 0x42]);
    const malformed = new Uint8Array([0xc3, 0x28]);
    const one = Uint8Array.from(attachmentData), two = Uint8Array.from(attachmentData);
    const outcomes = [
        [null, undefined],
        [[{ filename: "oversized.txt", data: oversized }], /24 Kio/u],
        [[{ filename: "empty.txt", data: empty }], /aucun texte/u],
        [[{ filename: "binary.txt", data: binary }], /UTF-8/u],
        [[{ filename: "invalid.txt", data: malformed }], /UTF-8/u],
        [[{ filename: "one.txt", data: one }, { filename: "two.txt", data: two }], /un seul fichier/u]
    ];
    let index = 0;
    const tool = fixture({ enabled: true }, { initialPlace: place, revocable: true, pickLocal: async () => outcomes[index++][0] });
    for (const [, expected] of outcomes) {
        tool.module.buttons[0].onPress();
        await setImmediate();
        if (expected) assert.match(tool.toasts.at(-1), expected);
        else assert.deepEqual(tool.toasts, []);
    }
    assert.ok([oversized, empty, binary, malformed, one, two].every(data => data.every(byte => byte === 0)));
    assert.deepEqual(tool.pages, []);
    assert.deepEqual(tool.copied, []);
});

test("local file bytes arriving after account changes, disable or unload cannot create a preview", async () => {
    for (const cause of ["account", "disable", "unload"]) {
        const deferred = Promise.withResolvers();
        const bytes = Uint8Array.from(attachmentData);
        const tool = fixture({ enabled: true }, { initialPlace: place, revocable: true, pickLocal: () => deferred.promise });
        tool.openLocal.onPress();
        tool.module.buttons[0].onPress();
        assert.equal(tool.localPickers.length, 1);
        assert.match(tool.toasts[0], /déjà ouvert/u);
        if (cause === "account") {
            tool.setPlace({ ...place, currentUserId: secondAccount });
            tool.switchAccount(secondAccount);
            tool.setPlace(place);
            tool.switchAccount(firstAccount);
        } else if (cause === "disable") {
            tool.set(false);
            tool.set(true);
        } else tool.unload();
        deferred.resolve([{ filename: "local.txt", data: bytes }]);
        await setImmediate();
        assert.ok(bytes.every(byte => byte === 0));
        assert.deepEqual(tool.pages, []);
        assert.deepEqual(tool.copied, []);
        assert.deepEqual(tool.fetches, []);
    }
});
