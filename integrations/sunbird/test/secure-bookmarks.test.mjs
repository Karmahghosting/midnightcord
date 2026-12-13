/*
 * Midnightcord port of the SecureBookmarks message menu and vault.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { logCacheKey } from "../message-log-cache-scope.mts";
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

function fixture(enabled = true, { revocable = false, nativePicker = false, nativeSearch = false, nativeClose = nativeSearch,
    commandsAvailable = true, sleep, stores } = {}) {
    let activeAccount = account;
    let activeChannel = channelId;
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
        stores,
        settings: {
            define(spec) {
                settingsSpec = spec;
                values.secureBookmarksEnabled = spec.secureBookmarksEnabled.default;
                return values;
            }
        },
        ...(commandsAvailable && { commands: { register(value) { command = value; } } }),
        ui: {
            choose: input(chooses),
            showSheet: input(sheets),
            ...(nativePicker && { chooseLocalFile: input(picks) }),
            ...((nativePicker || nativeSearch || stores) && {
                currentPlace: () => ({ channelId: activeChannel, guildId, currentUserId: activeAccount })
            }),
            ...(nativeSearch && { supportsRevocablePageInput: true }),
            ...(nativeClose && { supportsRevocablePageOnClose: true }),
            addMessageAction(value) { action = value; return () => { removed++; }; },
            openPage(options) {
                const page = { ...options, closed: false };
                pages.push(page);
                return { close() { page.closed = true; } };
            },
            ...(revocable && { openRevocablePage(options) {
                const page = { ...options, revoked: false, closed: false, dismiss() {
                    if (page.closed) return;
                    page.closed = true;
                    options.onClose?.();
                } };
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
        return (revocable && nativeSearch && nativeClose ? privatePages : pages).at(-1);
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
        setChannel(id) { activeChannel = id; },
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

function channelCache(t) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels (k TEXT PRIMARY KEY, v TEXT);");
    const calls = [];
    const cache = {
        owner(id) { database.prepare("INSERT OR REPLACE INTO meta VALUES ('me', ?)").run(JSON.stringify({ id })); },
        channel(overrides = {}) {
            database.prepare("INSERT OR REPLACE INTO channels VALUES (?, ?)").run(logCacheKey(guildId, channelId), JSON.stringify({
                id: channelId, guild_id: guildId, type: 0, name: "Coin des grenouilles", ...overrides
            }));
        },
        calls,
        stores: { async sql(query, ...args) { calls.push(args); return database.prepare(query).all(...args); } }
    };
    cache.owner(account);
    cache.channel();
    return cache;
}

function otherMessage(index, { content = "message secondaire", author = "Second auteur", date = "2026-10-10T12:00:00Z" } = {}) {
    const id = String(BigInt(messageId) + BigInt(index));
    return {
        ...context, messageId: id,
        message: { ...context.message, id, timestamp: date, content, author: { id: authorId, username: author } }
    };
}

async function submitSearch(f, page, query) {
    const input = page.sections.find(section => section.type === "input");
    assert.ok(input);
    assert.equal(input.initial, undefined, "a prior search is not rendered into the next page descriptor");
    input.onSubmit(query);
    await setImmediate();
    return f.privatePages.at(-1);
}

test("revocable vault search finds the correct encrypted record by message, author, captured channel or original date", async t => {
    const cache = channelCache(t);
    const f = fixture(true, { revocable: true, nativeSearch: true, stores: cache.stores });
    await f.run("creer");
    await f.save(otherMessage(1, { content: "jointure confidentielle", author: "Élodie", date: "2026-10-22T09:30:00Z" }), 0);
    f.advance(1);
    cache.channel({ name: "Canal de test", flags: 1 << 17 });
    await f.save(otherMessage(2), 0);
    assert.deepEqual(cache.calls, Array.from({ length: 2 }, () => [account, logCacheKey(guildId, channelId), channelId, guildId]));
    const writes = f.writes.length;
    const page = await f.showManager();
    assert.equal(page.sections.filter(section => section.type === "text").length, 2);

    for (const query of [" JOINTURE ", "ÉLODIE", "grenouilles", "2026-10-22", "22/10/2026"]) {
        const search = await submitSearch(f, f.privatePages.at(-1), query);
        assert.ok(search.sections.some(section => section.text === "1 favori trouvé."), query);
        assert.doesNotMatch(JSON.stringify(search.sections), /confidentielle|Élodie|grenouilles|2026-10-22|Coin des/u);
        await f.press(search, "Copier le texte");
        assert.equal(f.copied.at(-1), "jointure confidentielle");
        await f.press(search, "Voir le favori");
        const preview = f.privatePages.at(-1);
        assert.equal(preview.sections[0].title, "Élodie");
        await f.press(preview, "Retour aux favoris");
        assert.ok(f.privatePages.at(-1).sections.some(section => section.text === "1 favori trouvé."));
    }

    await submitSearch(f, f.privatePages.at(-1), "canal de test");
    const missing = f.privatePages.at(-1);
    assert.ok(missing.sections.some(section => section.text === "Aucun favori ne correspond à la recherche."));
    await f.press(missing, "Effacer la recherche");
    assert.equal(f.privatePages.at(-1).sections.filter(section => section.title?.startsWith("Favori ")).length, 2);
    assert.equal(f.writes.length, writes, "queries and filters never change the encrypted vault");
    assert.doesNotMatch(JSON.stringify(f.writes), /confidentielle|grenouilles|Canal de test/u);
});

test("search pagination preserves the query, checks the selected record and rejects stale or invalid input", async () => {
    const f = fixture(true, { revocable: true, nativeSearch: true });
    await f.run("creer");
    for (let index = 1; index <= 8; index++) {
        f.advance(1);
        await f.save(otherMessage(index, { content: index === 8 ? "hors filtre" : `série privée ${index}` }), 0);
    }
    let page = await f.showManager();
    await submitSearch(f, page, "x".repeat(129));
    assert.equal(f.privatePages.at(-1), page);
    await submitSearch(f, page, "série\nprivée");
    assert.match(f.toasts.at(-1), /sur une seule ligne/);
    page = await submitSearch(f, page, "série privée");
    assert.ok(page.sections.some(section => section.text === "7 favoris trouvés."));
    assert.equal(page.sections.filter(section => section.title?.startsWith("Favori ")).length, 6);
    await f.press(page, "Page suivante");
    page = f.privatePages.at(-1);
    await f.press(page, "Copier le texte");
    assert.deepEqual(f.copied, ["série privée 1"]);
    assert.equal(page.sections.filter(section => section.title?.startsWith("Favori ")).length, 1);

    const lateCopy = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier le texte").onPress;
    const lateQuery = page.sections.find(section => section.type === "input").onSubmit;
    page.dismiss();
    lateCopy();
    lateQuery("hors filtre");
    await setImmediate();
    assert.deepEqual(f.copied, ["série privée 1"]);
    assert.equal(f.privatePages.at(-1), page);

    page = await f.showManager();
    const before = f.privatePages.length;
    const submit = submitSearch(f, page, "série");
    f.setForeground(secondAccount);
    await submit;
    assert.equal(f.privatePages.length, before, "the native account check must survive a pending callback");
    f.switchTo(secondAccount);
    assert.equal(page.revoked, true);
});

test("without native prompt dismissal support the legacy manager offers no search input", async () => {
    const f = fixture(true, { revocable: true, nativeSearch: true, nativeClose: false });
    await f.run("creer");
    await f.save();
    const page = await f.showManager();
    assert.ok(!page.sections.some(section => section.type === "input"));
    assert.deepEqual(f.privatePages, []);
});

test("a channel label arriving after navigation is discarded while the selected bookmark still saves", async () => {
    const pending = Promise.withResolvers();
    const calls = [];
    const stores = { async sql(_query, ...args) { calls.push(args); return pending.promise; } };
    const f = fixture(true, { revocable: true, nativeSearch: true, stores });
    await f.run("creer");
    const saving = f.save(context, 0);
    await setImmediate();
    await setImmediate();
    assert.deepEqual(calls, [[account, logCacheKey(guildId, channelId), channelId, guildId]]);
    f.setChannel("723456789012345678");
    pending.resolve([{ name: "un ancien nom confidentiel" }]);
    await saving;
    await setImmediate();
    const vault = await f.store.unlock(account, new Uint8Array(Buffer.from(password)), () => true, "open");
    assert.equal(vault.list()[0].content, context.message.content);
    assert.equal(vault.list()[0].channelName, "");
    vault.close();
});

test("settings create, open and lock the vault with a bounded local picker and no command", async () => {
    const f = fixture(false, { nativePicker: true, commandsAvailable: false });
    assert.equal(f.command, undefined);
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
