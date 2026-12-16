/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerDiscordBridge } from "../discord-bridge.mts";

const account = "123456789012345678";
const channel = "223456789012345678";
const author = "323456789012345678";
const messageId = "423456789012345678";
const scope = { accountId: account, channelId: channel, guildId: null };
const leaseDuration = 5 * 60_000;
const here = { currentUserId: account, channelId: channel };
const code = "mcdb1." + "a".repeat(32) + "." + "b".repeat(64);
const library = { url: "https://port-fixture.invalid/Midnightcord-Discord-Bridge-x64.dll", sha256: "a".repeat(64) };
const proof = { verified: 1, id: null, authorId: null, content: null };
const initialMessage = { verified: 0, id: messageId, authorId: author, content: "Bonjour du cache." };

function fixture({ enabled = false, config = library, read, write, failLeaseTimer = false } = {}) {
    let place = here, now = 1760000000000, monotonic = 0, visible = true, onSwitch, onUnload, definitions;
    const calls = [], loads = [], reads = [], sheets = [], notices = [], pages = [], sleeps = [];
    const values = { discordBridgeEnabled: enabled };
    const host = {
        platform: "windows",
        native: {
            async load(...args) { loads.push(args); return 5; },
            call(id, symbol, arg) {
                assert.equal(id, 5);
                assert.equal(symbol, "midnightcord_bridge_publish");
                const [key, frame] = arg.split("\n");
                assert.equal(key, code);
                const parsed = JSON.parse(frame);
                calls.push(parsed);
                return write ? write(parsed) : "ok";
            }
        },
        stores: { async sql(...args) { reads.push(args); return read ? read(...args) : [proof, initialMessage]; } },
        settings: { define(schema) { definitions = schema; return values; } },
        ui: {
            currentPlace: () => place,
            supportsRevocablePageInput: true,
            supportsRevocablePageOnClose: true,
            openRevocablePage(options) {
                const page = { ...options, revoked: false };
                pages.push(page);
                return { revoke() { if (!page.revoked) { page.revoked = true; page.onClose(); } } };
            },
            showSheet(options) {
                const choice = Promise.withResolvers();
                sheets.push({ ...options, select: choice.resolve });
                return choice.promise;
            },
            toast(message) { notices.push(message); }
        },
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { onUnload = fn; },
        sleep(ms) {
            if (failLeaseTimer && ms === leaseDuration) return Promise.reject(new Error("Fixture sans minuterie"));
            return new Promise(resolve => sleeps.push({ due: monotonic + ms, resolve }));
        }
    };
    const registered = registerDiscordBridge(host, config, { enabled }, () => visible, () => now);
    async function submit(value = code) {
        pages.at(-1).sections.find(section => section.type === "input").onSubmit(value);
        await setImmediate();
    }
    async function choose(value = 0) { sheets.at(-1).select(value); await setImmediate(); }
    return {
        registered, loads, reads, calls, sheets, notices, pages, submit, choose, definitions, host,
        open() { definitions.discordBridgePair.onPress(); },
        stop() { definitions.discordBridgeStop.onPress(); },
        toggle(value) { values.discordBridgeEnabled = value; definitions.discordBridgeEnabled.onChange(); },
        move(next, signal = false) { place = next; if (signal) onSwitch(next.currentUserId); },
        mask() { visible = false; },
        unload() { onUnload(); },
        rewind(ms) { now -= ms; },
        async tick(ms = 1000) {
            now += ms;
            monotonic += ms;
            sleeps.sort((first, second) => first.due - second.due);
            while (sleeps[0]?.due <= monotonic) sleeps.shift().resolve();
            await setImmediate();
        }
    };
}

test("native settings pair only after enablement and explicit confirmation of the foreground channel", async () => {
    const f = fixture();
    assert.equal(f.definitions.discordBridgeEnabled.default, false);
    f.open();
    assert.deepEqual(f.pages, []);
    f.toggle(true);
    f.open();
    await f.submit("invalid");
    assert.equal(f.sheets.length, 0);
    assert.deepEqual(f.loads, []);
    assert.deepEqual(f.reads, []);
    await f.submit();
    assert.equal(f.pages[0].revoked, true);
    assert.match(f.sheets[0].text, new RegExp(channel, "u"));
    assert.doesNotMatch(f.sheets[0].text, /mcdb1/u);
    assert.deepEqual(f.calls, []);
    await f.choose();
    assert.deepEqual(f.loads, [[library.url, library.sha256]]);
    assert.equal(f.reads.length, 1);
    assert.equal(f.calls[0].version, 1);
    const { issuedAt, expiresAt, messages, version, ...recordedScope } = f.calls[0];
    assert.deepEqual(recordedScope, scope);
    assert.equal(version, 1);
    assert.equal(expiresAt - issuedAt, 6000);
    assert.deepEqual(messages, [{ id: messageId, authorId: author, text: initialMessage.content }]);
    f.stop();
    assert.equal(f.calls[1].expiresAt, 0);
    assert.deepEqual(f.calls[1].messages, []);
    assert.ok(f.calls[1].issuedAt > issuedAt);
    await f.tick();
    assert.equal(f.calls.length, 2);
});

test("only the chosen tagged pairing queries channel context and uses an extended frame", async t => {
    for (const [choice, starts, includesContext] of [[0, true, true], [1, true, false], [2, false, false]]) {
        await t.test("confirmation " + choice, async () => {
            const f = fixture({ enabled: true, read: query => [
                query.includes("AS channelType") ? { ...proof, channelType: 3, channelName: "Équipe" } : proof,
                initialMessage
            ] });
            f.open();
            await f.submit(code + ".ctx");
            assert.deepEqual(f.sheets[0].options, ["Partager les extraits et le titre du salon", "Partager seulement les extraits", "Annuler"]);
            assert.deepEqual(f.loads, []);
            assert.deepEqual(f.reads, []);
            assert.deepEqual(f.calls, []);
            await f.choose(choice);
            assert.equal(f.loads.length, Number(starts));
            assert.equal(f.reads.length, Number(starts));
            assert.equal(f.calls.length, Number(starts));
            if (!starts) return;

            assert.equal(f.reads[0][0].includes("AS channelType"), includesContext);
            assert.equal(f.calls[0].version, includesContext ? 2 : 1);
            if (includesContext) assert.deepEqual(f.calls[0].channel, { type: 3, name: "Équipe" });
            else assert.equal(Object.hasOwn(f.calls[0], "channel"), false);
            f.stop();
            assert.equal(f.calls[1].version, 1);
            assert.equal(f.calls[1].expiresAt, 0);
            assert.equal(Object.hasOwn(f.calls[1], "channel"), false);
        });
    }
});

test("an account switch during the approved context lookup prevents transmission", async () => {
    const pending = Promise.withResolvers();
    const f = fixture({ enabled: true, read: () => pending.promise });
    f.open();
    await f.submit(code + ".ctx");
    await f.choose();
    assert.equal(f.reads.length, 1);
    f.move({ currentUserId: "523456789012345678", channelId: channel }, true);
    pending.resolve([{ ...proof, channelType: 3, channelName: "Équipe" }, initialMessage]);
    await setImmediate();
    assert.deepEqual(f.calls, []);
});

test("the verified latest messages refresh only while the same scope and time window remain active", async () => {
    let count = 0;
    const f = fixture({ enabled: true, read: () => [proof, { ...initialMessage, content: "Dernier message " + ++count }] });
    f.open();
    await f.submit();
    await f.choose();
    await f.tick();
    await f.tick();
    assert.equal(f.calls.length, 1);
    await f.tick();
    assert.equal(f.calls[1].messages[0].text, "Dernier message 2");
    f.move({ currentUserId: account, channelId: "523456789012345678" });
    await f.tick();
    assert.equal(f.calls[2].expiresAt, 0);
    assert.equal(f.calls[2].channelId, channel);
    assert.equal(f.reads.length, 2);
    assert.ok(f.calls.every(frame => frame.channelId === channel));
});

test("a wall-clock rewind cannot postpone the five-minute consent expiration", async () => {
    const f = fixture({ enabled: true });
    f.open();
    await f.submit();
    await f.choose();
    await f.tick(leaseDuration - 1000);
    const previous = f.calls.at(-1);
    assert.ok(previous.expiresAt > 0);

    f.rewind(120_000);
    await f.tick();
    const revocation = f.calls.at(-1);
    assert.equal(revocation.version, 1);
    assert.equal(revocation.expiresAt, 0);
    assert.deepEqual(revocation.messages, []);
    assert.ok(revocation.issuedAt > previous.issuedAt);
    await f.tick(5000);
    assert.equal(f.calls.filter(frame => frame.expiresAt === 0).length, 1);
    assert.equal(f.calls.at(-1), revocation);
});

test("a timer from a replaced consent cannot revoke the newer pairing", async () => {
    const f = fixture({ enabled: true, read: query => [
        query.includes("AS channelType") ? { ...proof, channelType: 3, channelName: "Équipe" } : proof,
        initialMessage
    ] });
    f.open();
    await f.submit();
    await f.choose();
    await f.tick(2000);

    f.open();
    await f.submit(code + ".ctx");
    await f.choose();
    await f.tick(leaseDuration - 2000);
    assert.equal(f.calls.filter(frame => frame.expiresAt === 0).length, 1);
    assert.equal(f.calls.at(-1).version, 2);
    assert.ok(f.calls.at(-1).expiresAt > 0);

    f.rewind(10_000);
    await f.tick(2000);
    const revocation = f.calls.at(-1);
    assert.equal(revocation.version, 1);
    assert.equal(revocation.expiresAt, 0);
    assert.equal(Object.hasOwn(revocation, "channel"), false);
    assert.equal(f.calls.filter(frame => frame.expiresAt === 0).length, 2);
});

test("a missing expiration timer prevents publication", async () => {
    const f = fixture({ enabled: true, failLeaseTimer: true });
    f.open();
    await f.submit();
    await f.choose();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.notices, ["Le partage MCP local a été interrompu."]);
});

test("revokes on privacy masking, expiration, unload and loss of verified cached permissions", async t => {
    for (const reason of ["mask", "expiration", "unload", "cache"]) await t.test(reason, async () => {
        let allowed = true;
        const f = fixture({ enabled: true, read: () => allowed ? [proof, initialMessage] : [] });
        f.open();
        await f.submit();
        await f.choose();
        if (reason === "mask") f.mask();
        if (reason === "unload") f.unload();
        if (reason === "cache") allowed = false;
        await f.tick(reason === "cache" ? 3000 : reason === "expiration" ? leaseDuration : 1000);
        assert.deepEqual(f.calls.map(frame => frame.expiresAt === 0), [false, true]);
        assert.deepEqual(f.calls[1].messages, []);
    });
});

test("cancellation, unsupported bundles and another account during authorization do not read or publish", async () => {
    assert.equal(fixture({ config: null }).registered, undefined);
    const denied = fixture({ enabled: true });
    denied.open();
    await denied.submit();
    await denied.choose(1);
    assert.deepEqual(denied.loads, []);
    assert.deepEqual(denied.reads, []);
    const changed = fixture({ enabled: true });
    changed.open();
    await changed.submit();
    changed.move({ currentUserId: "523456789012345678", channelId: channel }, true);
    await changed.choose();
    assert.deepEqual(changed.loads, []);
    assert.deepEqual(changed.calls, []);
});

test("an account switch during the cache read prevents the pending frame from leaving the plugin", async () => {
    const pending = Promise.withResolvers();
    const f = fixture({ enabled: true, read: () => pending.promise });
    f.open();
    await f.submit();
    await f.choose();
    assert.equal(f.reads.length, 1);
    f.move({ currentUserId: "523456789012345678", channelId: channel }, true);
    pending.resolve([proof, initialMessage]);
    await setImmediate();
    assert.deepEqual(f.calls, []);
});
