/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { test } from "node:test";

import { decryptMessageBytes, encryptMessageBytes } from "../encrypted-message-codec.mts";
import { registerEncryptedMessage } from "../encrypted-message.mts";

const account = "123456789012345678";
const channel = "234567890123456789";
const messageId = "345678901234567890";
const otherAccount = "456789012345678901";
const otherChannel = "567890123456789012";
const password = "Étoiles en décembre";
const plaintext = "Bonjour 😀\n@everyone **texte littéral**\nhttps://example.test";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const crypto = {
    randomBytes,
    deriveKey: (secret, salt, iterations) => pbkdf2Sync(secret, salt, iterations, 32, "sha256")
};

function fixture(prepareCrypto = async () => crypto, { chooseLocalFile, commands = true, nativeInput, nativeClose, insertComposer, messages } = {}) {
    let place = { channelId: channel, currentUserId: account };
    let command, action, changeAccount, unload, schema;
    const prefs = {};
    const pages = [];
    const copied = [];
    const replies = [];
    const toasts = [];
    const timers = [];
    const composer = new Set();
    let registrations = 0;
    const host = {
        settings: { define(values) {
            schema = values;
            for (const [key, spec] of Object.entries(schema)) prefs[key] = spec.default;
            prefs.encryptedMessageEnabled = true;
            return prefs;
        } },
        messages,
        commands: commands ? { register(value) { command = value; registrations++; return () => { registrations--; }; } } : undefined,
        ui: {
            addComposerButton(button) { composer.add(button); return () => composer.delete(button); },
            currentPlace: () => place,
            chooseLocalFile,
            ...(nativeInput && { supportsRevocablePageInput: true }),
            ...(nativeClose && { supportsRevocablePageOnClose: true }),
            addMessageAction(value) { action = value; registrations++; return () => { registrations--; }; },
            insertComposerForForeground: insertComposer,
            openRevocablePage(options) {
                const page = { options, revoked: false, revoke() { this.revoked = true; } };
                pages.push(page);
                return page;
            },
            copy: text => copied.push(text),
            toast: text => toasts.push(text)
        },
        async sleep(ms) {
            const timer = Promise.withResolvers();
            timers.push({ ms, ...timer });
            return timer.promise;
        },
        onAccountSwitch(handler) { changeAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerEncryptedMessage(host, prepareCrypto);
    assert.ok(module);
    function file(text, filename = "texte.txt") {
        return { filename, data: typeof text === "string" ? encoder.encode(text) : text };
    }
    return {
        pages, copied, replies, toasts, timers, file, action, unload, module, schema,
        composer,
        setPlace(next) { place = { ...place, ...next }; },
        switchAccount(next) { place = { ...place, currentUserId: next }; changeAccount(next); },
        toggle(value) { prefs.encryptedMessageEnabled = value; schema.encryptedMessageEnabled.onChange(); },
        set(key, value) { prefs[key] = value; schema[key].onChange?.(); },
        setting(name) {
            schema[`encryptedMessage${name}`]?.onPress?.();
            return new Promise(resolve => setImmediate(resolve));
        },
        get registrations() { return registrations; },
        async command(operation, attachment, scope = {}) {
            const result = await command.execute("", {
                currentUserId: null, channelId: channel, subcommand: [operation], options: { fichier: attachment },
                reply(value) { replies.push(value); }, ...scope
            });
            assert.equal(result, undefined, "commands never emit text to the Discord transport");
            if (attachment) assert.ok(attachment.data.every(byte => byte === 0));
        }
    };
}

function sourceMessage(content, overrides = {}) {
    return {
        messageId, channelId: channel, currentUserId: account,
        message: { id: messageId, channel_id: channel, content }, ...overrides
    };
}

test("native commands handle the desktop null account and only copy the encrypted Classic payload on request", async () => {
    const f = fixture();
    await f.command("ouvrir", f.file("\uFEFF" + password + "\r\n"));
    assert.match(f.replies.at(-1), /Session ouverte/);
    await f.command("chiffrer", f.file("\uFEFF" + plaintext));
    const { options } = f.pages[0];
    assert.equal(options.title, "Message chiffré");
    assert.doesNotMatch(JSON.stringify(options), /Bonjour|décembre/);
    assert.deepEqual(f.copied, []);
    options.sections[1].buttons[0].onPress();
    assert.match(f.copied[0], /^SC:[\w-]+:SC$/);
    assert.equal(decoder.decode(decryptMessageBytes(crypto, encoder.encode(password), f.copied[0])), plaintext);
    await f.command("fermer");
    options.sections[1].buttons[0].onPress();
    assert.equal(f.copied.length, 1);
    assert.equal(f.pages[0].revoked, true);
});

test("native settings can open, encrypt, copy, decrypt and close without a command API", async () => {
    const limits = [];
    const key = encoder.encode("\uFEFF" + password + "\r\n");
    const text = encoder.encode("\uFEFF" + plaintext);
    const files = [key, text];
    const f = fixture(undefined, { commands: false, async chooseLocalFile({ maxBytes }) { limits.push(maxBytes); return files.shift(); } });
    await f.setting("EncryptFile");
    assert.match(f.toasts.at(-1), /Ouvre d’abord/);
    assert.deepEqual(limits, []);

    await f.setting("OpenSession");
    assert.match(f.toasts.at(-1), /Session ouverte.*dans les paramètres/);
    assert.ok(key.every(byte => byte === 0));
    await f.setting("EncryptFile");
    assert.deepEqual(limits, [1029, 1403]);
    assert.ok(text.every(byte => byte === 0));
    assert.deepEqual(f.copied, []);

    const page = f.pages[0];
    const copy = page.options.sections[1].buttons[0].onPress;
    copy();
    const message = sourceMessage(f.copied[0]);
    assert.ok(f.action.visible(message));
    f.action.onPress(message);
    assert.equal(page.revoked, true);
    assert.equal(f.pages[1].options.sections[0].text, plaintext);
    f.setting("CloseSession");
    assert.match(f.toasts.at(-1), /Session.*fermée/);
    assert.equal(f.pages[1].revoked, true);
    assert.equal(f.action.visible(message), false);
    copy();
    assert.equal(f.copied.length, 1);
});

test("the native compose action accepts one Unicode line and copies only a Classic ciphertext on request", async () => {
    const key = encoder.encode(password);
    const f = fixture(undefined, { commands: false, nativeInput: true, async chooseLocalFile() { return key; } });
    const text = "Bonjour 😀 —   **texte littéral**   ";
    const compose = f.module.buttons.find(button => button.label === "Composer un message chiffré");
    assert.equal(f.schema.encryptedMessageCompose.onPress, compose.onPress);
    compose.onPress();
    assert.match(f.toasts.at(-1), /Ouvre d’abord/);
    assert.deepEqual(f.pages, []);
    await f.setting("OpenSession");
    assert.match(f.toasts.at(-1), /Composer un message chiffré/);
    compose.onPress();
    const [page] = f.pages;
    const input = page.options.sections.find(section => section.type === "input");
    assert.equal(input.maxLength, 1024);
    assert.equal(input.initial, undefined);
    for (const invalid of ["   ", "a\u0000b", "a\nb", "a\u2028b", "\uD800", "A".repeat(1025), "😀".repeat(351)]) {
        input.onSubmit(invalid);
        assert.equal(f.pages.length, 1);
    }
    assert.match(f.toasts.at(-1), /1 400 octets/);

    const webEncoder = globalThis.TextEncoder;
    try {
        globalThis.TextEncoder = undefined;
        input.onSubmit(text);
    } finally { globalThis.TextEncoder = webEncoder; }
    assert.equal(page.revoked, true);
    assert.deepEqual(f.copied, []);
    assert.doesNotMatch(JSON.stringify(f.pages[1].options), /Bonjour|décembre/);
    f.pages[1].options.sections[1].buttons[0].onPress();
    assert.match(f.copied[0], /^SC:[\w-]+:SC$/);
    assert.equal(decoder.decode(decryptMessageBytes(crypto, encoder.encode(password), f.copied[0])), text);
    input.onSubmit("Ancien champ");
    assert.equal(f.pages.length, 2);
});

test("the optional composer lock follows the active session and revokes stale controls", async () => {
    const f = fixture(undefined, { commands: false, nativeInput: true, nativeClose: true, async chooseLocalFile() { return encoder.encode(password); } });
    f.module.refresh();
    assert.equal(f.composer.size, 0);
    f.set("encryptedMessageComposerButton", true);
    const [button] = f.composer;
    button.onPress({ channelId: channel, currentUserId: account });
    assert.equal(f.pages.length, 0);
    await f.setting("OpenSession");
    button.onPress({ channelId: account });
    assert.equal(f.pages.length, 0);
    button.onPress({ channelId: channel, currentUserId: account });
    assert.equal(f.pages.length, 1);
    f.toggle(false);
    assert.equal(f.composer.size, 0);
    button.onPress({});
    assert.equal(f.pages.length, 1);
});

const insertLabel = "Insérer le texte chiffré dans le brouillon";
const settle = () => new Promise(resolve => setImmediate(resolve));

test("the native result inserts one scoped ciphertext after an explicit click and never copies it", async () => {
    const calls = [];
    const pending = Promise.withResolvers();
    const f = fixture(undefined, { nativeInput: true, nativeClose: true, insertComposer(draft) {
        calls.push(draft);
        return pending.promise;
    } });
    await f.command("ouvrir", f.file(password));
    await f.setting("Compose");
    const text = "Bonjour 😀 et à bientôt.";
    f.pages[0].options.sections[1].onSubmit(text);

    const result = f.pages[1];
    assert.match(result.options.sections[0].text, /brouillon vide/);
    const button = result.options.sections[1].buttons.find(entry => entry.label === insertLabel);
    assert.deepEqual(calls, []);
    assert.deepEqual(f.copied, []);
    button.onPress();
    button.onPress();
    assert.equal(calls.length, 1);
    const [draft] = calls;
    assert.deepEqual([draft.accountId, draft.channelId], [account, channel]);
    assert.match(draft.text, /^SC:[\w-]+:SC$/);
    assert.equal(decoder.decode(decryptMessageBytes(crypto, encoder.encode(password), draft.text)), text);
    pending.resolve(true);
    await settle();
    assert.equal(result.revoked, true);
    assert.match(f.toasts.at(-1), /Texte chiffré inséré/);
    button.onPress();
    assert.equal(calls.length, 1);
    assert.deepEqual(f.copied, []);
});

test("expired pages, switched accounts and moved channels cannot submit a stale encrypted draft", async () => {
    let inserted = 0;
    const f = fixture(undefined, { nativeClose: true, async insertComposer() { inserted++; return true; } });
    await f.command("ouvrir", f.file(password));
    await f.command("chiffrer", f.file(plaintext));
    let button = f.pages.at(-1).options.sections[1].buttons[0];
    f.setPlace({ channelId: otherChannel });
    button.onPress();
    assert.equal(inserted, 0);
    f.setPlace({ channelId: channel });
    const timer = f.timers.findLast(({ ms }) => ms === 30_000);
    timer.resolve();
    await settle();
    button.onPress();
    assert.equal(inserted, 0);

    await f.command("chiffrer", f.file(plaintext));
    button = f.pages.at(-1).options.sections[1].buttons[0];
    f.switchAccount(otherAccount);
    f.switchAccount(account);
    button.onPress();
    assert.equal(inserted, 0);
});

test("the result preserves its copy action when insertion is rejected or unavailable", async () => {
    let attempts = 0;
    const f = fixture(undefined, { nativeClose: true, async insertComposer() {
        attempts++;
        if (attempts === 1) return false;
        throw new Error("internal native detail");
    } });
    await f.command("ouvrir", f.file(password));
    await f.command("chiffrer", f.file(plaintext));
    const result = f.pages[0];
    const [insert, copy] = result.options.sections[1].buttons;
    insert.onPress();
    await settle();
    assert.match(f.toasts.at(-1), /composeur actif n’a pas confirmé/);
    insert.onPress();
    await settle();
    assert.match(f.toasts.at(-1), /Vérifie le brouillon/);
    assert.doesNotMatch(f.toasts.at(-1), /internal/);
    insert.onPress();
    assert.equal(attempts, 2, "an ambiguous result must not risk a duplicate insertion");
    assert.equal(result.revoked, false);
    copy.onPress();
    assert.equal(decoder.decode(decryptMessageBytes(crypto, encoder.encode(password), f.copied[0])), plaintext);

    const older = fixture(undefined, { async insertComposer() { assert.fail("lack of revocable close support"); } });
    await older.command("ouvrir", older.file(password));
    await older.command("chiffrer", older.file(plaintext));
    assert.deepEqual(older.pages[0].options.sections[1].buttons.map(button => button.label), ["Copier le texte chiffré"]);
});

test("a pending insertion cannot open or acknowledge another page after the account changes", async () => {
    const result = Promise.withResolvers();
    let attempts = 0;
    const f = fixture(undefined, { nativeClose: true, insertComposer() { attempts++; return result.promise; } });
    await f.command("ouvrir", f.file(password));
    await f.command("chiffrer", f.file(plaintext));
    const first = f.pages[0];
    first.options.sections[1].buttons[0].onPress();
    f.switchAccount(otherAccount);
    f.switchAccount(account);
    await f.command("ouvrir", f.file(password));
    await f.command("chiffrer", f.file(plaintext));
    const second = f.pages[1];
    second.options.sections[1].buttons[0].onPress();
    assert.equal(attempts, 1, "only one native insertion is permitted at a time");
    result.resolve(true);
    await settle();
    assert.equal(first.revoked, true);
    assert.equal(second.revoked, false);
    assert.deepEqual(f.toasts, []);
    first.options.sections[1].buttons[0].onPress();
    assert.equal(attempts, 1);
});

test("dismissing or timing out the native composer revokes the old input callback", async () => {
    const f = fixture(undefined, { nativeInput: true, nativeClose: true });
    await f.command("ouvrir", f.file(password));
    await f.setting("Compose");
    const [first] = f.pages;
    const input = page => page.options.sections.find(section => section.type === "input");
    first.options.onClose();
    assert.equal(first.revoked, true);

    await f.setting("Compose");
    const current = f.pages[1];
    first.options.onClose();
    first.options.sections[1].onSubmit("ne doit pas être chiffré");
    assert.equal(current.revoked, false);
    assert.equal(f.pages.length, 2);
    const timers = f.timers.filter(timer => timer.ms === 120_000);
    timers[0].resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(current.revoked, false);
    timers[1].resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(current.revoked, true);
    input(current).onSubmit("trop tard");
    assert.equal(f.pages.length, 2);
    assert.deepEqual(f.copied, []);
});

test("changing native account or leaving the salon invalidates the current composer", async () => {
    const f = fixture(undefined, { nativeInput: true });
    await f.command("ouvrir", f.file(password));
    await f.setting("Compose");
    const [first] = f.pages;
    f.setPlace({ channelId: otherChannel });
    first.options.sections[1].onSubmit("ailleurs");
    assert.equal(first.revoked, true);
    f.setPlace({ channelId: channel });

    await f.setting("Compose");
    const next = f.pages[1];
    f.switchAccount(otherAccount);
    f.switchAccount(account);
    assert.equal(next.revoked, true);
    next.options.sections[1].onSubmit("ancienne session");
    assert.equal(f.pages.length, 2);
    assert.deepEqual(f.copied, []);
    const olderHost = fixture();
    assert.equal(olderHost.schema.encryptedMessageCompose, undefined);
    assert.equal(olderHost.module.buttons, undefined);
});

test("rejects stale native file picks and clears their bytes across account and session changes", async t => {
    const selections = [];
    let opened = 0;
    const f = fixture(async () => { opened++; return crypto; }, {
        chooseLocalFile() {
            const next = Promise.withResolvers();
            selections.push(next);
            return next.promise;
        }
    });
    let pending = f.setting("OpenSession");
    f.setting("OpenSession");
    assert.equal(selections.length, 1);
    f.switchAccount(otherAccount);
    f.switchAccount(account);
    const staleKey = encoder.encode(password);
    selections[0].resolve(staleKey);
    await pending;
    assert.equal(opened, 0);
    assert.ok(staleKey.every(byte => byte === 0));

    pending = f.setting("OpenSession");
    f.setting("CloseSession");
    const closedKey = encoder.encode(password);
    selections[1].resolve(closedKey);
    await pending;
    assert.equal(opened, 0);
    assert.ok(closedKey.every(byte => byte === 0));

    let now = 100_000;
    t.mock.method(Date, "now", () => now);
    await f.command("ouvrir", f.file(password));
    pending = f.setting("EncryptFile");
    now += 10 * 60_000;
    const expiredText = encoder.encode(plaintext);
    selections[2].resolve(expiredText);
    await pending;
    assert.ok(expiredText.every(byte => byte === 0));
    assert.deepEqual(f.pages, []);

    await f.command("ouvrir", f.file(password));
    pending = f.setting("EncryptFile");
    await f.command("ouvrir", f.file("autre mot de passe"));
    const replacedText = encoder.encode(plaintext);
    selections[3].resolve(replacedText);
    await pending;
    assert.ok(replacedText.every(byte => byte === 0));
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.copied, []);
});

test("cancellation, unsupported foreground and failed pending encryption never retain selected file data", async () => {
    const loading = Promise.withResolvers();
    const picked = [null, encoder.encode(password)];
    const f = fixture(() => loading.promise, { async chooseLocalFile() { return picked.shift(); } });
    f.setPlace({ channelId: null });
    await f.setting("OpenSession");
    assert.match(f.toasts.at(-1), /Ouvre le salon/);
    assert.equal(picked.length, 2);

    f.setPlace({ channelId: channel });
    const notices = f.toasts.length;
    await f.setting("OpenSession");
    assert.equal(f.toasts.length, notices);

    const data = picked[0];
    const pending = f.setting("OpenSession");
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(data.every(byte => byte === 0));
    f.toggle(false);
    loading.reject(new Error("synthetic host failure"));
    await pending;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.toasts.length, notices);
    assert.deepEqual(f.pages, []);
});

test("decryption uses a matching cached message and a short-lived literal native page", async () => {
    const f = fixture();
    await f.command("ouvrir", f.file(password));
    const encrypted = encryptMessageBytes(crypto, encoder.encode(password), encoder.encode(plaintext));
    const message = sourceMessage(encrypted);
    assert.equal(f.action.visible(message), true);
    assert.equal(f.action.visible({ ...message, messageId: otherChannel }), false);
    assert.equal(f.action.visible({ ...message, channelId: otherChannel }), false);
    assert.equal(f.action.visible({ ...message, currentUserId: otherAccount }), false);
    assert.equal(f.action.visible({ ...message, message: { ...message.message, flags: 64 } }), false);
    assert.equal(f.action.visible(sourceMessage("text")), false);
    f.action.onPress(message);
    assert.deepEqual(f.pages[0].options.sections, [{ type: "text", text: plaintext }]);
    assert.deepEqual(f.copied, []);
    f.timers.find(timer => timer.ms === 30_000).resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.pages[0].revoked, true);
    f.action.onPress(message);
    f.switchAccount(otherAccount);
    assert.equal(f.pages[1].revoked, true);
    f.switchAccount(account);
    assert.equal(f.action.visible(message), false);
});

test("a stale native library load, expired session or missing foreground match cannot expose a payload", async t => {
    const loading = Promise.withResolvers();
    let opened = 0;
    const f = fixture(() => { opened++; return loading.promise; });
    const opening = f.command("ouvrir", f.file(password));
    f.setPlace({ channelId: otherChannel });
    loading.resolve(crypto);
    await opening;
    assert.equal(opened, 1);
    assert.deepEqual(f.replies, []);
    await f.command("chiffrer", f.file(plaintext));
    assert.deepEqual(f.pages, []);
    f.setPlace({ channelId: channel });
    await f.command("ouvrir", f.file(password), { currentUserId: otherAccount });
    assert.equal(opened, 1);
    let now = 100_000;
    t.mock.method(Date, "now", () => now);
    await f.command("ouvrir", f.file(password));
    now += 10 * 60_000;
    await f.command("chiffrer", f.file(plaintext));
    assert.match(f.replies.at(-1), /Ouvre d’abord/);
    assert.deepEqual(f.pages, []);
});

test("encryption uses the selected Classic preset and local legacy preference", async () => {
    const f = fixture();
    await f.command("ouvrir", f.file(password));
    f.set("encryptedMessageIterations", "100000");
    f.set("encryptedMessageUrlSafeBase64", false);
    await f.command("chiffrer", f.file(plaintext));
    f.pages[0].options.sections[1].buttons[0].onPress();
    const encoded = f.copied[0].slice(3, -3);
    const raw = Buffer.from(encoded, "base64");
    assert.equal(raw.toString("base64"), encoded);
    assert.equal(raw.readUInt32BE(1), 100_000);
    const legacy = Buffer.alloc(61);
    legacy[0] = 1;
    const message = sourceMessage("SC:" + legacy.toString("base64url") + ":SC");
    assert.equal(f.action.visible(message), true);
    f.set("encryptedMessageAcceptLegacy", false);
    assert.equal(f.action.visible(message), false);
    assert.equal(f.pages[0].revoked, true);
});

test("invalid files, malformed UTF-8, setting changes and unload leave no usable page", async () => {
    const f = fixture();
    await f.command("ouvrir", f.file("deux\nlignes"));
    assert.match(f.replies.at(-1), /une seule ligne/);
    await f.command("ouvrir", f.file(password));
    await f.command("chiffrer", f.file(new Uint8Array([0xc3, 0x28])));
    await f.command("chiffrer", f.file("z".repeat(1401)));
    assert.deepEqual(f.pages, []);
    await f.command("chiffrer", f.file(plaintext));
    const copy = f.pages[0].options.sections[1].buttons[0].onPress;
    f.setPlace({ channelId: otherChannel });
    copy();
    f.setPlace({ channelId: channel });
    f.toggle(false);
    assert.equal(f.pages[0].revoked, true);
    copy();
    assert.deepEqual(f.copied, []);
    f.unload();
    assert.equal(f.registrations, 0);
});

test("automatic encryption only rewrites sends of the open channel session and never leaks plaintext", async () => {
    let send, removed = 0;
    const f = fixture(undefined, { messages: { onSend(fn) { send = fn; return () => { removed++; }; } } });
    const context = { channelId: channel, currentUserId: account };
    assert.equal(send(plaintext, context), undefined);
    await f.command("ouvrir", f.file(password));
    assert.equal(send(plaintext, context), undefined);
    f.set("encryptedMessageAutoEncrypt", true);
    const sent = send(plaintext, context);
    assert.match(sent, /^SC:[\w-]+:SC$/);
    assert.equal(decoder.decode(decryptMessageBytes(crypto, encoder.encode(password), sent)), plaintext);
    assert.equal(send(sent, context), undefined);
    assert.equal(send("   ", context), undefined);
    assert.equal(send(plaintext, { channelId: otherChannel, currentUserId: account }), undefined);
    assert.equal(send(plaintext, { channelId: channel, currentUserId: otherAccount }), undefined);
    assert.equal(send("é".repeat(701), context), false);
    assert.match(f.toasts.at(-1), /1 400 octets/);
    f.setPlace({ channelId: otherChannel });
    assert.equal(send(plaintext, { channelId: otherChannel, currentUserId: account }), undefined);
    f.setPlace({ channelId: channel });
    await f.command("fermer");
    assert.equal(send(plaintext, context), undefined);
    f.unload();
    assert.equal(removed, 1);
});
