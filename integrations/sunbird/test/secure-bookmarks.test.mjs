/*
 * Midnightcord port of the SecureBookmarks message menu and vault.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerSecureBookmarks } from "../secure-bookmarks.mts";
import { createSecureBookmarksStore } from "../secure-bookmarks-store.mts";

const account = "123456789012345678";
const secondAccount = "223456789012345678";
const channelId = "323456789012345678";
const guildId = "423456789012345678";
const messageId = "523456789012345678";
const authorId = "623456789012345678";
const timestamp = new Date("2026-12-11T12:00:00Z").getTime();
const password = "fictional bookmark password";
const context = {
    currentUserId: account, channelId, messageId,
    message: {
        id: messageId, channel_id: channelId, guild_id: guildId,
        author: { id: authorId, username: "test author" }, content: "private-message-selected",
        attachments: [{ filename: "private-name.png", url: "https://cdn.discordapp.com/attachments/signed-fixture" }],
        embeds: [{ url: "https://example.test/hidden-fixture" }]
    }
};

function fixture(enabled = true) {
    let activeAccount = account;
    let now = timestamp;
    let unload;
    let accountSwitch;
    let action;
    let command;
    let removed = 0;
    const stored = new Map();
    const writes = [];
    const pages = [];
    const sheets = [];
    const chooses = [];
    const replies = [];
    const toasts = [];
    const opened = [];
    const copied = [];
    const kdf = async (pass, salt) => createHash("sha256").update(pass).update(salt).digest();
    const store = createSecureBookmarksStore({
        storage: {
            get: key => stored.get(key),
            set(key, value) { writes.push([key, value]); stored.set(key, value); }
        },
        randomBytes,
        deriveKey: kdf,
        now: () => now
    });
    const input = list => options => {
        const pending = Promise.withResolvers();
        list.push({ ...options, choose: pending.resolve });
        return pending.promise;
    };
    const host = {
        currentAccount: async () => activeAccount,
        settings: {
            define({ secureBookmarksEnabled }) { return { secureBookmarksEnabled: secureBookmarksEnabled.default }; }
        },
        commands: { register(value) { command = value; } },
        ui: {
            choose: input(chooses),
            showSheet: input(sheets),
            addMessageAction(value) { action = value; return () => { removed++; }; },
            openPage(options) {
                const page = { ...options, closed: false };
                pages.push(page);
                return { close() { page.closed = true; } };
            },
            copy(text) { copied.push(text); },
            openUrl(url) { opened.push(url); },
            toast(value) { toasts.push(value); }
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerSecureBookmarks(host, () => store, { enabled });
    async function run(subcommand, { file, currentUserId = activeAccount } = {}) {
        const defaults = { filename: "local.txt", data: new Uint8Array(Buffer.from(password + "\r\n")) };
        const usedFile = file ?? defaults;
        const output = await command.execute("", {
            currentUserId, subcommand: [subcommand], options: { fichier: usedFile },
            reply(value) { replies.push(value); return "local-reply"; }
        });
        assert.equal(output, undefined, "never return text for posting to Discord");
        return usedFile;
    }
    async function save(source = context, choice = 1) {
        action.onPress(source);
        await setImmediate();
        chooses.at(-1).choose(choice);
        await setImmediate();
    }
    async function showManager() {
        module.buttons[0].onPress();
        await setImmediate();
        return pages.at(-1);
    }
    async function press(page, label) {
        const button = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
        assert.ok(button, label);
        button.onPress();
        await setImmediate();
    }
    return {
        module, action, command, host, store, writes, pages, sheets, chooses, replies, toasts, opened, copied,
        unload, removed: () => removed, run, save, showManager, press,
        switchTo(id) { activeAccount = id; accountSwitch(id); },
        setForeground(id) { activeAccount = id; },
        advance(ms) { now += ms; }
    };
}

test("the local picker is an attachment-only command, and the message action encrypts the selected payload", async () => {
    const f = fixture();
    assert.equal(f.command.name, "midnightcord-favoris");
    for (const subcommand of f.command.subcommands) {
        assert.deepEqual(subcommand.options.map(({ name, type, required }) => [name, type, required]), [["fichier", "attachment", true]]);
    }
    assert.equal(f.action.visible(context), true);
    f.action.onPress(context);
    assert.match(f.toasts[0], /ouvrez|ouvre/i);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.chooses, []);

    const file = await f.run("creer");
    assert.ok(file.data.every(byte => byte === 0));
    assert.match(f.replies.at(-1), /Coffre ouvert/);
    await f.save();
    assert.deepEqual(f.chooses[0].options, ["Sans expiration", "30 minutes", "1 heure", "2 heures", "1 jour", "1 semaine"]);
    assert.equal(f.writes.length, 2);
    assert.doesNotMatch(f.writes.at(-1)[1], /private-message-selected|private-name|hidden-fixture|signed-fixture|fictional bookmark password/);

    const page = await f.showManager();
    assert.equal(page.sections[0].title, "Favori 1");
    const suspended = JSON.stringify(page.sections);
    assert.doesNotMatch(suspended, /private-message-selected|private-name|test author|signed-fixture|hidden-fixture|123456789012345678|423456789012345678|523456789012345678/);
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.opened, []);
    await f.press(page, "Copier le texte");
    await f.press(page, "Copier le lien");
    await f.press(page, "Ouvrir le message");
    const canonical = `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
    assert.deepEqual(f.opened, [canonical]);
    assert.deepEqual(f.copied, ["private-message-selected", canonical]);
    await f.press(page, "Verrouiller");
    assert.equal(page.closed, true);
    await f.press(page, "Copier le texte");
    assert.deepEqual(f.copied, ["private-message-selected", canonical], "a suspended page action cannot reopen a locked vault");
    const auditSession = await f.store.unlock(account, new Uint8Array(Buffer.from(password)), () => true, "open");
    assert.equal(auditSession.list()[0].expiresAt, timestamp + 30 * 60_000);
    auditSession.close();
});

test("rejects malformed or partial messages and wipes invalid credentials without attempting unlock", async () => {
    const f = fixture();
    for (const candidate of [
        { ...context, currentUserId: null },
        { ...context, channelId: "723456789012345678" },
        { ...context, message: { ...context.message, flags: 1 << 6 } }
    ]) {
        assert.equal(f.action.visible(candidate), false);
        f.action.onPress(candidate);
    }
    assert.deepEqual(f.chooses, []);
    for (const filename of ["unexpected.json", "with-newline.txt", "bad-utf8.txt"]) {
        const data = filename === "bad-utf8.txt" ? new Uint8Array([0xff]) : new Uint8Array(Buffer.from("first\nsecond"));
        await f.run("creer", { file: { filename, data } });
        assert.ok(data.every(byte => byte === 0));
        assert.match(f.replies.at(-1), /une seule ligne/);
    }
    assert.deepEqual(f.writes, []);
    const good = { filename: "password.txt", data: new Uint8Array(Buffer.from("\uFEFF" + password + "\n")) };
    await f.run("creer", { file: good });
    assert.match(f.replies.at(-1), /Coffre ouvert/);
    assert.ok(good.data.every(byte => byte === 0));
});

test("delete and clear require confirmation and stale account or unload decisions cannot write", async () => {
    const f = fixture();
    await f.run("creer");
    await f.save();
    const initial = await f.showManager();
    await f.press(initial, "Supprimer");
    assert.equal(initial.closed, true);
    assert.doesNotMatch(f.sheets.at(-1).text, /private-message-selected/);
    f.sheets.at(-1).choose(1);
    await setImmediate();
    assert.equal(f.writes.length, 2);

    await f.press(f.pages.at(-1), "Supprimer");
    f.sheets.at(-1).choose(0);
    await setImmediate();
    assert.equal(f.writes.length, 3);
    assert.match(f.pages.at(-1).sections[0].text, /Aucun favori/);

    await f.save();
    const beforeSwitch = await f.showManager();
    await f.press(beforeSwitch, "Tout effacer");
    const stale = f.sheets.at(-1);
    f.switchTo(secondAccount);
    stale.choose(0);
    await setImmediate();
    assert.equal(beforeSwitch.closed, true);
    assert.doesNotMatch(JSON.stringify(beforeSwitch.sections), /private-message-selected|private-name|test author/);
    await f.press(beforeSwitch, "Copier le texte");
    assert.deepEqual(f.copied, []);
    assert.equal(f.writes.length, 4);
    await f.run("ouvrir");
    assert.match(f.replies.at(-1), /pas encore de coffre/);
    f.switchTo(account);
    await f.run("ouvrir");

    const reopened = await f.showManager();
    await f.press(reopened, "Tout effacer");
    f.sheets.at(-1).choose(0);
    await setImmediate();
    assert.equal(f.writes.length, 5);
    assert.match(f.pages.at(-1).sections[0].text, /Aucun favori/);

    await f.save();
    const beforeUnload = await f.showManager();
    await f.press(beforeUnload, "Tout effacer");
    f.unload();
    f.sheets.at(-1).choose(0);
    await setImmediate();
    assert.equal(f.removed(), 1);
    assert.equal(f.writes.length, 6);
});

test("verifies the actual foreground account again after a pending duration choice", async () => {
    const f = fixture();
    await f.run("creer");
    const page = await f.showManager();
    f.action.onPress(context);
    await setImmediate();
    assert.equal(page.closed, true, "close the plaintext page before opening a native chooser");
    f.setForeground(secondAccount);
    f.chooses.at(-1).choose(0);
    await setImmediate();
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.opened, []);
});

test("keeps local text when cache does not confirm the link and rejects requests for expired bookmarks", async () => {
    const f = fixture();
    await f.run("creer");
    const unlinked = { ...context, message: { ...context.message, guild_id: undefined } };
    assert.equal(f.action.visible(unlinked), true);
    await f.save(unlinked);

    const page = await f.showManager();
    const labels = page.sections[1].buttons.map(({ label }) => label);
    assert.deepEqual(labels, ["Copier le texte", "Supprimer"]);
    assert.doesNotMatch(JSON.stringify(page.sections), /private-message-selected|private-name|test author/);
    await f.press(page, "Copier le texte");
    assert.deepEqual(f.copied, ["private-message-selected"]);
    f.advance(30 * 60_000);
    await f.press(page, "Copier le texte");
    assert.deepEqual(f.copied, ["private-message-selected"]);
    assert.equal(page.closed, true);
    assert.match(f.pages.at(-1).sections[0].text, /Aucun favori/);

    await f.save(context);
    const later = await f.showManager();
    f.advance(30 * 60_000);
    await f.press(later, "Ouvrir le message");
    assert.match(f.pages.at(-1).sections[0].text, /Aucun favori/);
    assert.deepEqual(f.opened, []);
    assert.deepEqual(f.sheets, []);
});
