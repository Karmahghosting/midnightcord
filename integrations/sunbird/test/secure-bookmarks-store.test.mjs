/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { createDecipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { test } from "node:test";

import { createSecureBookmarksStore, SecureBookmarksError } from "../secure-bookmarks-store.mts";

const owner = "123456789012345678";
const other = "223456789012345678";
const slot = "secureBookmarks.v1." + owner;
const secret = Buffer.from("fictitious unlock phrase");
const content = "A private bookmark fixture 🐦";
const payload = {
    messageId: "333456789012345678", channelId: "433456789012345678", guildId: null,
    authorId: other, authorName: "Auteur local", content, attachmentNames: ["local-image.png"], embedCount: 1
};
const fastKdf = (password, salt) => createHash("sha256").update(password).update(salt).digest();
const code = expected => error => error instanceof SecureBookmarksError && error.code === expected
    && !error.message.includes("fixture");

function fixture(options = {}) {
    const disk = new Map();
    const initialTime = 1_799_000_000_000;
    let active = true;
    let time = initialTime;
    let writable = true;
    const store = createSecureBookmarksStore({
        storage: {
            get: key => disk.get(key),
            set(key, value) {
                if (!writable) throw new Error("storage path fixture");
                disk.set(key, value);
            }
        },
        randomBytes,
        deriveKey: fastKdf,
        now: () => time,
        ...options
    });
    const unlock = (mode = "create", password = secret, id = owner, verifyOwner) => store.unlock(id, password, () => active, mode, verifyOwner);
    return {
        store, disk, unlock, initialTime, advance: ms => { time += ms; },
        failWrites: () => { writable = false; }, repairWrites: () => { writable = true; }, switchAccount: () => { active = false; }
    };
}

test("native envelope interoperates with the Classic PBKDF2 parameters and standard AES-GCM", async () => {
    const f = fixture({ deriveKey: (password, salt) => pbkdf2Sync(password, salt, 600_000, 32, "sha256") });
    const opened = await f.unlock();
    const bookmark = opened.add(payload, "1h");
    const envelope = JSON.parse(f.disk.get(slot));
    const salt = Buffer.from(envelope.salt, "base64url");
    const iv = Buffer.from(envelope.iv, "base64url");
    const encrypted = Buffer.from(envelope.data, "base64url");
    assert.equal(salt.length, 16);
    assert.equal(iv.length, 12);
    assert.doesNotMatch(f.disk.get(slot), /local-image|private bookmark|fictitious unlock/);

    const key = pbkdf2Sync(secret, salt, 600_000, 32, "sha256");
    const answer = createDecipheriv("aes-256-gcm", key, iv);
    answer.setAAD(Buffer.from("Midnightcord SecureBookmarks v1:" + owner));
    answer.setAuthTag(encrypted.subarray(-16));
    const decoded = JSON.parse(Buffer.concat([answer.update(encrypted.subarray(0, -16)), answer.final()]));
    assert.equal(decoded[0].content, content);
    assert.equal(decoded[0].savedAt, f.initialTime);
    assert.equal(decoded[0].expiresAt, f.initialTime + 3_600_000);
    assert.equal(bookmark.link, "https://discord.com/channels/@me/" + payload.channelId + "/" + payload.messageId);
    key.fill(0);
    opened.close();
});

test("the live owner is verified after key derivation and before creating a vault", async () => {
    const calls = [];
    const f = fixture({ deriveKey(password, salt) { calls.push("derive"); return fastKdf(password, salt); } });
    await assert.rejects(f.unlock("create", secret, owner, async () => {
        calls.push("check account");
        return false;
    }), code("inactive"));
    assert.deepEqual(calls, ["derive", "check account"]);
    assert.equal(f.disk.size, 0);
});

test("unlock, add, remove and clear require the correct password and never expose another account", async () => {
    const f = fixture();
    await assert.rejects(f.unlock("open"), code("missing"));
    const opened = await f.unlock();
    assert.equal(f.store.hasVault(owner), true);
    await assert.rejects(f.unlock(), code("exists"));
    const bookmark = opened.add({
        ...payload, channelName: "Salon local", images: ["https://example.invalid/signed"], link: "javascript:alert(1)"
    }, "forever");
    assert.deepEqual(opened.list(), [bookmark]);
    assert.equal("images" in bookmark, false);
    assert.match(bookmark.link, /^https:\/\/discord\.com\//);
    opened.list()[0].attachmentNames.push("mutation.png");
    assert.deepEqual(opened.list()[0].attachmentNames, ["local-image.png"]);
    opened.close();
    assert.throws(() => opened.list(), code("inactive"));
    await assert.rejects(f.unlock("open", Buffer.from("incorrect")), code("password"));
    await assert.rejects(f.unlock("open", secret, other), code("missing"));

    f.disk.set("secureBookmarks.v1." + other, f.disk.get(slot));
    await assert.rejects(f.unlock("open", secret, other), code("password"), "ciphertext also binds the Discord account");
    const reopened = await f.unlock("open");
    assert.equal(reopened.remove(bookmark.id), true);
    assert.equal(reopened.remove(bookmark.id), false);
    reopened.add(payload, "forever");
    reopened.clear();
    reopened.close();
    const empty = await f.unlock("open");
    assert.deepEqual(empty.list(), []);
    empty.close();
    await assert.rejects(f.unlock("open", Buffer.from("incorrect")), code("password"), "an empty vault still verifies the password");
});

test("expires on the Classic duration boundary and persists only the surviving bookmarks", async () => {
    const f = fixture();
    const opened = await f.unlock();
    const expires = opened.add(payload, "30m");
    const indefinite = opened.add({ ...payload, content: "other snapshot" }, "forever");
    f.advance(30 * 60_000 - 1);
    assert.deepEqual(opened.list(), [indefinite, expires]);
    f.advance(1);
    const before = f.disk.get(slot);
    assert.deepEqual(opened.list(), [indefinite]);
    assert.notEqual(f.disk.get(slot), before, "cleanup was persisted");
    opened.close();
    const reopened = await f.unlock("open");
    assert.deepEqual(reopened.list(), [indefinite]);
    reopened.close();
});

test("saves messages with unverified locations without guessing a DM link", async () => {
    const f = fixture();
    const first = await f.unlock();
    const unverified = first.add({ ...payload, guildId: undefined, link: "https://discord.com/channels/@me/1/2" }, "forever");
    const guild = first.add({ ...payload, guildId: other }, "forever");
    const dm = first.add(payload, "forever");
    assert.equal(Object.hasOwn(unverified, "guildId"), false);
    assert.equal(Object.hasOwn(unverified, "link"), false);
    assert.equal(guild.link, `https://discord.com/channels/${other}/${payload.channelId}/${payload.messageId}`);
    assert.equal(dm.link, `https://discord.com/channels/@me/${payload.channelId}/${payload.messageId}`);
    assert.throws(() => first.add({ ...payload, guildId: "@me" }, "forever"), code("invalid"));
    first.close();
    const reopened = await f.unlock("open");
    assert.deepEqual(reopened.list(), [dm, guild, unverified]);
    reopened.close();
});

test("stores multilingual snapshots without browser text codecs", async () => {
    const encoder = Object.getOwnPropertyDescriptor(globalThis, "TextEncoder");
    const decoder = Object.getOwnPropertyDescriptor(globalThis, "TextDecoder");
    Object.defineProperty(globalThis, "TextEncoder", { configurable: true, value: undefined });
    Object.defineProperty(globalThis, "TextDecoder", { configurable: true, value: undefined });
    try {
        const f = fixture();
        const unicode = "Émoji 👋 日本語";
        const opened = await f.unlock();
        const saved = opened.add({ ...payload, content: unicode }, "1w");
        opened.close();
        const reopened = await f.unlock("open");
        assert.deepEqual(reopened.list(), [saved]);
        reopened.close();
    } finally {
        Object.defineProperty(globalThis, "TextEncoder", encoder);
        Object.defineProperty(globalThis, "TextDecoder", decoder);
    }
});

test("stale sessions and in-flight account changes cannot disclose or overwrite a vault", async () => {
    const f = fixture();
    const first = await f.unlock();
    const stale = await f.unlock("open");
    first.add(payload, "forever");
    const revision = f.disk.get(slot);
    assert.throws(() => stale.add({ ...payload, content: "stale edit" }, "forever"), code("changed"));
    assert.equal(f.disk.get(slot), revision);
    assert.throws(() => stale.list(), code("inactive"));

    let finishKdf;
    const pending = fixture({ deriveKey: () => new Promise(resolve => { finishKdf = resolve; }) });
    const unlock = pending.unlock();
    pending.switchAccount();
    const derived = Buffer.alloc(32, 123);
    finishKdf(derived);
    await assert.rejects(unlock, code("inactive"));
    assert.equal(pending.store.hasVault(owner), false);
    assert.equal(derived.every(byte => byte === 0), true);

    f.switchAccount();
    assert.throws(() => first.clear(), code("inactive"));
    assert.equal(f.disk.get(slot), revision);
});

test("tampering, entropy reuse, failed writes and malformed snapshots fail closed", async () => {
    const f = fixture();
    const opened = await f.unlock();
    const previous = f.disk.get(slot);
    f.failWrites();
    assert.throws(() => opened.add(payload, "forever"), code("storage"));
    assert.equal(f.disk.get(slot), previous);
    assert.deepEqual(opened.list(), []);
    f.repairWrites();
    opened.add(payload, "forever");
    opened.close();
    const payloadEnvelope = JSON.parse(f.disk.get(slot));
    const bytes = Buffer.from(payloadEnvelope.data, "base64url");
    bytes[0] ^= 0x80;
    payloadEnvelope.data = bytes.toString("base64url");
    const tampered = JSON.stringify(payloadEnvelope);
    f.disk.set(slot, tampered);
    await assert.rejects(f.unlock("open"), code("password"));
    await assert.rejects(f.unlock(), code("exists"));
    assert.equal(f.disk.get(slot), tampered);

    const repeated = fixture({ randomBytes: length => Buffer.alloc(length, 42) });
    const session = await repeated.unlock();
    assert.throws(() => session.add(payload, "forever"), code("rng"));
    assert.deepEqual(session.list(), []);
    session.close();

    const valid = await fixture().unlock();
    assert.throws(() => valid.add({ ...payload, content: "x".repeat(8193) }, "forever"), code("invalid"));
    assert.throws(() => valid.add({ ...payload, authorId: "not-an-id" }, "forever"), code("invalid"));
    assert.throws(() => valid.add(payload, "__proto__"), code("invalid"));
    valid.close();
});
