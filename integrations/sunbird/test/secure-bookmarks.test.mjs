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

function fixture(enabled = true, { revocable = false, nativePicker = false, sleep } = {}) {
    let activeAccount = account;
    let now = timestamp;
    let unload;
    let accountSwitch;
    let action;
    let command;
    let settingsSpec;
    const values = {};
    let removed = 0;
    let suspended = false;
    const stored = new Map();
    const writes = [];
    const pages = [];
    const privatePages = [];
    const sheets = [];
    const picks = [];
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
        sleep,
        settings: {
            define(spec) {
                settingsSpec = spec;
                values.secureBookmarksEnabled = spec.secureBookmarksEnabled.default;
                return values;
            }
        },
        commands: { register(value) { command = value; } },
        ui: {
            choose: input(chooses),
            showSheet: input(sheets),
            ...(nativePicker && {
                chooseLocalFile: input(picks),
                currentPlace: () => ({ channelId, currentUserId: activeAccount })
            }),
            addMessageAction(value) { action = value; return () => { removed++; }; },
            openPage(options) {
                const page = { ...options, closed: false };
                pages.push(page);
                return { close() { page.closed = true; } };
            },
            ...(revocable && { openRevocablePage(options) {
                const page = { ...options, revoked: false, closed: false };
                privatePages.push(page);
                return {
                    close() { if (!suspended) page.closed = true; },
                    revoke() {
                        page.revoked = true;
                        page.closed = true;
                        page.title = "";
                        page.sections = [];
                    }
                };
            } }),
            copy(text) { copied.push(text); },
            openUrl(url) { opened.push(url); },
            toast(value) { toasts.push(value); }
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerSecureBookmarks(host, () => store, { enabled });
    async function run(subcommand, { file, currentUserId = activeAccount, channelId } = {}) {
        const defaults = { filename: "local.txt", data: new Uint8Array(Buffer.from(password + "\r\n")) };
        const usedFile = file ?? defaults;
        const output = await command.execute("", {
            currentUserId, channelId, subcommand: [subcommand], options: { fichier: usedFile },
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
        module, action, command, host, store, writes, pages, privatePages, sheets, picks, chooses, replies, toasts, opened, copied,
        unload, removed: () => removed, run, save, showManager, press,
        settingsSpec,
        toggle(next) { values.secureBookmarksEnabled = next; settingsSpec.secureBookmarksEnabled.onChange(); },
        switchTo(id) { activeAccount = id; accountSwitch(id); },
        setForeground(id) { activeAccount = id; },
        suspendPage() { suspended = true; },
        advance(ms) { now += ms; }
    };
}

test("the fallback picker is an attachment-only command, and the message action encrypts the selected payload", async () => {
    const f = fixture();
    assert.equal(f.settingsSpec.secureBookmarksManage, undefined);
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
    assert.doesNotMatch(suspended, /Voir le favori/);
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

test("settings create, open and lock the vault with a bounded local picker and no command", async () => {
    const f = fixture(false, { nativePicker: true });
    const { secureBookmarksManage } = f.settingsSpec;
    assert.equal(secureBookmarksManage.type, "button");
    secureBookmarksManage.onPress();
    assert.equal(f.sheets.length, 0);
    f.toggle(true);
    secureBookmarksManage.onPress();
    secureBookmarksManage.onPress();
    await setImmediate();
    assert.equal(f.sheets.length, 1);
    assert.deepEqual(f.sheets[0].options, ["Ouvrir mon coffre", "Créer un coffre", "Fermer"]);
    f.sheets[0].choose(1);
    await setImmediate();
    assert.equal(f.picks[0].maxBytes, 1029);
    const secret = new Uint8Array(Buffer.from("\uFEFF" + password + "\r\n"));
    f.picks[0].choose(secret);
    await setImmediate();
    assert.ok(secret.every(byte => byte === 0));
    assert.equal(f.writes.length, 1);
    assert.equal(f.replies.length, 0);
    await f.save();
    assert.equal(f.writes.length, 2);

    const initial = await f.showManager();
    await f.press(initial, "Verrouiller");
    assert.ok(initial.closed);
    secureBookmarksManage.onPress();
    await setImmediate();
    f.sheets.at(-1).choose(0);
    await setImmediate();
    const wrong = new Uint8Array(Buffer.from("incorrect"));
    f.picks.at(-1).choose(wrong);
    await setImmediate();
    assert.ok(wrong.every(byte => byte === 0));
    assert.match(f.toasts.at(-1), /Mot de passe incorrect/);
    assert.equal(f.pages.at(-1), initial);

    secureBookmarksManage.onPress();
    await setImmediate();
    f.sheets.at(-1).choose(0);
    await setImmediate();
    const existing = new Uint8Array(Buffer.from(password));
    f.picks.at(-1).choose(existing);
    await setImmediate();
    assert.ok(existing.every(byte => byte === 0));
    assert.equal(f.pages.at(-1).sections[0].title, "Favori 1");
    assert.equal(f.writes.length, 2);
    f.unload();
});

test("cancelled, invalid and stale native picks never open a vault and wipe any returned bytes", async () => {
    const f = fixture(true, { nativePicker: true });
    const open = f.settingsSpec.secureBookmarksManage.onPress;
    async function startPick() {
        open();
        await setImmediate();
        f.sheets.at(-1).choose(1);
        await setImmediate();
        return f.picks.at(-1);
    }
    const cancelled = await startPick();
    cancelled.choose(null);
    await setImmediate();

    const bad = await startPick();
    assert.notEqual(bad, cancelled);
    const invalid = new Uint8Array(Buffer.from("line one\nline two"));
    bad.choose(invalid);
    await setImmediate();
    assert.ok(invalid.every(byte => byte === 0));
    assert.match(f.toasts.at(-1), /une seule ligne/);

    const beforeSwitch = await startPick();
    const stale = new Uint8Array(Buffer.from(password));
    f.switchTo(secondAccount);
    beforeSwitch.choose(stale);
    await setImmediate();
    assert.ok(stale.every(byte => byte === 0));

    const beforeDisable = await startPick();
    const disabled = new Uint8Array(Buffer.from(password));
    f.toggle(false);
    beforeDisable.choose(disabled);
    await setImmediate();
    assert.ok(disabled.every(byte => byte === 0));
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.writes, []);
    f.unload();
});

test("native command without a cached account requires the open channel and uses its foreground account", async () => {
    const f = fixture();
    f.host.ui.currentPlace = () => ({ channelId: context.channelId, currentUserId: context.currentUserId });
    const wrong = await f.run("creer", { currentUserId: null, channelId: "723456789012345678" });
    assert.ok(wrong.data.every(byte => byte === 0));
    assert.deepEqual(f.writes, []);
    const exact = await f.run("creer", { currentUserId: null, channelId: context.channelId });
    assert.ok(exact.data.every(byte => byte === 0));
    assert.match(f.replies.at(-1), /Coffre ouvert/);
    assert.equal(f.writes.length, 1);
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

test("a private preview uses only the revocable capability and is immediately revoked on account switch", async () => {
    const f = fixture(true, { revocable: true });
    await f.run("creer");
    await f.save();
    assert.doesNotMatch(JSON.stringify((await f.showManager()).sections), /Voir le favori/, "a timed record needs a native deadline scheduler");
    await f.save(context, 0);
    const manager = await f.showManager();
    assert.doesNotMatch(JSON.stringify(manager.sections), /private-message-selected|private-name|test author/);

    f.setForeground(secondAccount);
    await f.press(manager, "Voir le favori");
    assert.deepEqual(f.privatePages, []);
    f.setForeground(account);
    await f.press(manager, "Voir le favori");
    const [preview] = f.privatePages;
    assert.equal(manager.closed, true);
    assert.deepEqual(f.sheets, []);
    assert.match(JSON.stringify(preview.sections), /private-message-selected/);
    assert.match(JSON.stringify(preview.sections), /private-name\.png/);
    assert.match(JSON.stringify(preview.sections), /test author/);
    assert.doesNotMatch(JSON.stringify(preview.sections), /signed-fixture|hidden-fixture/);
    const back = preview.sections.at(-1).buttons[0].onPress;

    f.suspendPage();
    f.switchTo(secondAccount);
    assert.equal(preview.revoked, true);
    assert.deepEqual(preview.sections, []);
    const previousPages = [...f.pages];
    back();
    await setImmediate();
    assert.deepEqual(f.pages, previousPages);
});

test("private preview rechecks expiration at click and revokes an open view at its deadline", async t => {
    let now = timestamp;
    t.mock.method(Date, "now", () => now);
    const waits = [];
    const f = fixture(true, { revocable: true, sleep(duration) {
        const { promise, resolve } = Promise.withResolvers();
        waits.push({ duration, resolve });
        return promise;
    } });
    const advance = ms => { now += ms; f.advance(ms); };
    await f.run("creer");
    await f.save();
    const expired = await f.showManager();
    advance(30 * 60_000);
    await f.press(expired, "Voir le favori");
    assert.deepEqual(f.privatePages, []);

    await f.save(context, 3);
    await f.press(await f.showManager(), "Voir le favori");
    const [preview] = f.privatePages;
    assert.equal(waits[0].duration, 60 * 60_000, "limit a single native sleep to one hour");
    advance(waits[0].duration);
    waits[0].resolve();
    await setImmediate();
    assert.equal(preview.revoked, false);
    assert.equal(waits[1].duration, 60 * 60_000);
    advance(waits[1].duration);
    waits[1].resolve();
    await setImmediate();
    assert.equal(preview.revoked, true);
});

test("returning to the manager, locking and unloading all revoke the private preview", async () => {
    const f = fixture(true, { revocable: true });
    await f.run("creer");
    await f.save(context, 0);
    await f.press(await f.showManager(), "Voir le favori");
    const [returned] = f.privatePages;
    await f.press(returned, "Retour aux favoris");
    assert.equal(returned.revoked, true);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /private-message-selected/);

    await f.press(f.pages.at(-1), "Voir le favori");
    const locked = f.privatePages.at(-1);
    await f.press(locked, "Verrouiller");
    assert.equal(locked.revoked, true);

    await f.run("ouvrir");
    await f.press(await f.showManager(), "Voir le favori");
    const unloaded = f.privatePages.at(-1);
    f.unload();
    assert.equal(unloaded.revoked, true);
});
