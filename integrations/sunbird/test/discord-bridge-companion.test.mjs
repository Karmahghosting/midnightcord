/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rmdir } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runDiscordBridgeStdio, startDiscordBridgeCompanion } from "../discord-bridge-companion.mjs";

const account = "123456789012345678";
const channel = "223456789012345678";
const guild = "323456789012345678";
const otherChannel = "423456789012345678";
const author = "523456789012345678";
const first = "623456789012345678";
const second = "723456789012345678";
const baseTime = 1_800_000_000_000;

const initialization = {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Fixture", version: "1.0" }
};

function request(method, params, id = 1) {
    return { jsonrpc: "2.0", id, method, ...(params !== undefined && { params }) };
}

function tool(handle, name, args) {
    return handle(request("tools/call", { name, ...(args !== undefined && { arguments: args }) })).result;
}

function snapshot(overrides = {}) {
    return {
        version: 1, accountId: account, channelId: channel, guildId: guild,
        issuedAt: baseTime, expiresAt: baseTime + 10_000,
        messages: [{ id: first, authorId: author, text: "Premier extrait" }, { id: second, authorId: author, text: "Salut, café ☕" }],
        ...overrides
    };
}

function encryptedFrame(key, data) {
    const plaintext = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function connect(path) {
    const socket = createConnection(path);
    const bytes = [];
    socket.on("data", chunk => bytes.push(chunk));
    socket.on("error", () => {});
    return { socket, bytes };
}

async function submit(path, frame) {
    const { socket, bytes } = connect(path);
    await once(socket, "connect");
    const closed = new Promise(resolve => socket.once("close", resolve));
    socket.end(frame);
    await closed;
    assert.deepEqual(bytes, [], "the transport must never send application bytes");
}

async function fixture(t, channelContext = false) {
    let path, directory, bridge;
    if (process.platform !== "win32") {
        directory = await mkdtemp(join(tmpdir(), "mcdb-"));
        path = join(directory, "socket");
    }
    t.after(async () => {
        await bridge?.close();
        if (directory) await rmdir(directory);
    });
    let wall = baseTime, elapsed = 0;
    bridge = await startDiscordBridgeCompanion({ listenPath: path, now: () => wall, monotonic: () => elapsed, channelContext });
    const [, pipeId, hex, suffix] = /^mcdb1\.([a-f0-9]{32})\.([a-f0-9]{64})(\.ctx)?$/.exec(bridge.pairingCode);
    assert.equal(suffix, channelContext ? ".ctx" : undefined);
    if (process.platform === "win32") assert.equal(bridge.path, `\\\\.\\pipe\\midnightcord-bridge-${pipeId}`);
    const key = Buffer.from(hex, "hex");
    t.after(() => key.fill(0));
    assert.equal(bridge.handle(request("initialize", initialization)).result.protocolVersion, initialization.protocolVersion);
    assert.equal(bridge.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
    return {
        ...bridge, key,
        inject: value => submit(bridge.path, encryptedFrame(key, value)),
        status: () => tool(bridge.handle, "get_status").structuredContent,
        time(newWall, newElapsed) { wall = newWall; elapsed = newElapsed; }
    };
}

test("the named pipe opens only one authenticated frame at EOF and serves bounded read-only tools for the authorized channel", { timeout: 5000 }, async t => {
    const f = await fixture(t);
    const listing = f.handle(request("tools/list")).result.tools;
    assert.deepEqual(listing.map(tool => tool.name), ["get_status", "read_messages", "read_message", "search_messages"]);
    assert.ok(listing.every(tool => tool.annotations.readOnlyHint && !tool.annotations.openWorldHint));
    assert.deepEqual(f.status(), { shared: false });
    assert.equal(tool(f.handle, "read_messages", { channel_id: channel }).structuredContent.error, "no_session");

    const { socket, bytes } = connect(f.path);
    await once(socket, "connect");
    const closed = new Promise(resolve => socket.once("close", resolve));
    const frame = encryptedFrame(f.key, snapshot());
    await new Promise(resolve => socket.write(frame.subarray(0, 15), resolve));
    assert.deepEqual(f.status(), { shared: false });
    await new Promise(resolve => socket.write(frame.subarray(15), resolve));
    assert.deepEqual(f.status(), { shared: false });
    socket.end();
    await closed;
    assert.deepEqual(bytes, []);

    assert.deepEqual(f.status(), {
        shared: true, account_id: account, channel_id: channel, guild_id: guild, expires_at: baseTime + 10_000, message_count: 2
    });
    const newest = tool(f.handle, "read_messages", { channel_id: channel, limit: 1 }).structuredContent;
    assert.equal(newest.source, "untrusted_discord_snippets");
    assert.match(newest.notice, /données non fiables/);
    assert.deepEqual(newest.messages, [{ id: second, author_id: author, text: "Salut, café ☕" }]);
    assert.deepEqual(tool(f.handle, "read_message", { channel_id: channel, message_id: first }).structuredContent.message,
        { id: first, author_id: author, text: "Premier extrait" });
    assert.equal(tool(f.handle, "read_message", { channel_id: channel, message_id: author }).structuredContent.error, "not_found");
    assert.deepEqual(tool(f.handle, "search_messages", { channel_id: channel, content: " CAFÉ " }).structuredContent.messages, newest.messages);
    assert.equal(tool(f.handle, "read_messages", { channel_id: otherChannel }).structuredContent.error, "scope_mismatch");
    assert.equal(f.handle(request("tools/call", { name: "read_messages", arguments: { channel_id: channel, limit: 21 } })).error.code, -32602);
    assert.equal(f.handle(request("tools/call", { name: "read_messages", arguments: { channel_id: channel, user_id: author } })).error.code, -32602);
    assert.equal(f.handle(request("tools/call", { name: "search_messages", arguments: { channel_id: channel, content: " " } })).error.code, -32602);
    assert.equal(f.handle(request("tools/call", { name: "send_message", arguments: { channel_id: channel } })).error.code, -32602);
    assert.equal(f.handle(request("tools/call", { name: "get_channel", arguments: { channel_id: channel } })).error.code, -32602);
    assert.doesNotMatch(JSON.stringify([listing, newest, f.status()]), /mcdb1\./);
});

test("only a context-enabled pairing serves metadata after an authenticated extended frame", { timeout: 5000 }, async t => {
    const f = await fixture(t, true);
    const clock = baseTime + 1;
    const full = snapshot({ version: 2, issuedAt: clock, channel: { type: 0, name: "Archives visibles" } });
    const callContext = id => tool(f.handle, "get_channel", { channel_id: id }).structuredContent;
    const listing = f.handle(request("tools/list")).result.tools;
    assert.ok(listing.some(tool => tool.name === "get_channel" && tool.annotations.readOnlyHint && !tool.annotations.openWorldHint));
    assert.equal(callContext(channel).error, "no_session");
    await f.inject(snapshot());
    assert.equal(callContext(channel).error, "context_unavailable");
    assert.equal(callContext(otherChannel).error, "scope_mismatch");

    for (const invalid of [
        { ...full, version: 1 },
        { ...full, channel: { ...full.channel, parent_id: guild } },
        { ...full, channel: { type: 3, name: "Faux type" } },
        { ...full, channel: { type: 0, name: "mfa." + "x".repeat(24) } },
        { ...full, channel: { type: 0, name: "A".repeat(101) } },
        { ...full, guildId: null },
        { ...full, accountId: author },
        { ...full, channelId: otherChannel },
        { ...full, expiresAt: 0, messages: [] }
    ]) {
        await f.inject(invalid);
        assert.equal(callContext(channel).error, "context_unavailable");
    }

    await f.inject(full);
    const shown = callContext(channel);
    assert.deepEqual(shown.channel, { id: channel, guild_id: guild, type: 0, name: "Archives visibles" });
    assert.match(shown.notice, /donnée non fiable/u);
    assert.equal(callContext(otherChannel).error, "scope_mismatch");
    assert.equal(Object.hasOwn(f.status(), "channel"), false);
    await f.inject(snapshot({ issuedAt: clock + 1 }));
    assert.equal(callContext(channel).error, "context_unavailable");
    await f.inject(full);
    assert.equal(callContext(channel).error, "context_unavailable");

    f.time(baseTime + 5, 5);
    await f.inject({ ...full, issuedAt: baseTime + 5, expiresAt: baseTime + 10 });
    assert.equal(callContext(channel).channel.name, "Archives visibles");
    f.time(baseTime + 10, 10);
    assert.equal(callContext(channel).error, "no_session");
    await f.inject({ ...full, issuedAt: baseTime + 11, expiresAt: baseTime + 20 });
    assert.equal(callContext(channel).channel.name, "Archives visibles");
    await f.inject(snapshot({ issuedAt: baseTime + 12, expiresAt: 0, messages: [] }));
    assert.equal(callContext(channel).error, "no_session");
});

test("authentication, strict schema, Discord credential defense, and bounded ingress reject malformed frames", { timeout: 5000 }, async t => {
    const f = await fixture(t);
    const tampered = encryptedFrame(f.key, snapshot());
    tampered[tampered.length - 1] ^= 0x80;
    const invalid = [
        snapshot({ version: 2 }), snapshot({ version: 2, channel: { type: 0, name: "Contexte absent de cette paire" } }),
        snapshot({ extra: true }), snapshot({ accountId: 123 }),
        snapshot({ channelId: "00123456789012345678" }), snapshot({ guildId: "18446744073709551616" }),
        snapshot({ messages: [snapshot().messages[0], snapshot().messages[0]] }),
        snapshot({ messages: Array.from({ length: 21 }, () => snapshot().messages[0]) }),
        snapshot({ expiresAt: 0 }), snapshot({ expiresAt: baseTime }), snapshot({ expiresAt: baseTime + 10_001 }),
        snapshot({ issuedAt: baseTime + 5_001, expiresAt: baseTime + 10_000 }),
        snapshot({ issuedAt: baseTime - 20_000, expiresAt: baseTime - 10_000 })
    ];
    for (const snippet of ["x".repeat(241), "\0", "\u202e", "\ud800", "Bearer " + "x".repeat(20),
        "a".repeat(24) + ".BBBBBB." + "c".repeat(40), "mfa." + "x".repeat(24), f.pairingCode]) {
        invalid.push(snapshot({ messages: [{ id: first, authorId: author, text: snippet }] }));
    }
    for (const candidate of invalid) {
        await f.inject(candidate);
        assert.deepEqual(f.status(), { shared: false });
    }
    for (const frame of [tampered, encryptedFrame(randomBytes(32), snapshot()), encryptedFrame(f.key, Buffer.from([0xc0, 0x80])),
        Buffer.alloc(32 * 1024 + 29), Buffer.alloc(28)]) {
        await submit(f.path, frame);
        assert.deepEqual(f.status(), { shared: false });
    }
    await f.inject(snapshot({ guildId: null, messages: [{ id: first, authorId: author, text: "ok\n\t" }] }));
    assert.equal(f.status().guild_id, null);
});

test("revocations and timeouts discard snippets but retain the pinned pairing scope and reject replay", { timeout: 5000 }, async t => {
    const f = await fixture(t);
    await f.inject(snapshot());
    await f.inject(snapshot({ channelId: otherChannel, issuedAt: baseTime + 1 }));
    await f.inject(snapshot({ accountId: author, issuedAt: baseTime + 1 }));
    await f.inject(snapshot({ guildId: null, issuedAt: baseTime + 1 }));
    await f.inject(snapshot({ issuedAt: baseTime, messages: [] }));
    assert.equal(f.status().message_count, 2);
    assert.equal(f.status().channel_id, channel);

    await f.inject(snapshot({ issuedAt: baseTime + 1, expiresAt: 0, messages: [] }));
    await f.inject(snapshot());
    await f.inject(snapshot({ channelId: otherChannel, issuedAt: baseTime + 2 }));
    assert.deepEqual(f.status(), { shared: false });
    assert.equal(tool(f.handle, "read_message", { channel_id: channel, message_id: first }).structuredContent.error, "no_session");

    await f.inject(snapshot({ issuedAt: baseTime + 2 }));
    assert.equal(f.status().shared, true);
    f.time(baseTime - 3_000, 10_000);
    assert.deepEqual(f.status(), { shared: false }, "a backward clock change must not prolong the share");
    await f.inject(snapshot({ issuedAt: baseTime + 2 }));
    assert.deepEqual(f.status(), { shared: false });
    f.time(baseTime + 10_000, 10_000);
    await f.inject(snapshot({ issuedAt: baseTime + 10_000, expiresAt: baseTime + 11_000 }));
    assert.equal(f.status().shared, true);
    f.time(baseTime + 11_000, 10_004);
    assert.deepEqual(f.status(), { shared: false });
});

test("stdio accepts fragmented newline JSON-RPC, recovers from malformed/oversized input, and emits no output for notifications", { timeout: 5000 }, async t => {
    const f = await fixture(t);
    const { handle } = f;
    await f.inject(snapshot());
    const input = Buffer.from(JSON.stringify(request("tools/call", { name: "search_messages",
        arguments: { channel_id: channel, content: "☕" } }, 6)) + "\n");
    const split = input.indexOf(Buffer.from("☕")) + 1;
    const badLine = Buffer.alloc(17 * 1024, 97);
    const chunks = [
        "{bad json}\n", Buffer.from([0xc0, 0x80, 10]), badLine.subarray(0, 16 * 1024), badLine.subarray(16 * 1024),
        "\n" + JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n", input.subarray(0, split), input.subarray(split),
        JSON.stringify(request("ping", undefined, "last")) + "\n", "{unterminated"
    ];
    const written = [];
    await runDiscordBridgeStdio(Readable.from(chunks), new Writable({
        write(bytes, _encoding, done) { written.push(bytes.toString("utf8")); done(); }
    }), handle);
    const replies = written.join("").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(replies.map(reply => reply.error?.code ?? reply.id), [-32700, -32700, -32600, 6, "last"]);
    assert.equal(replies[3].result.structuredContent.messages[0].text, "Salut, café ☕");
    assert.deepEqual(replies[4].result, {});
});

test("the Windows CLI prints its pairing code only to stderr, negotiates MCP, reads the pipe and closes cleanly", {
    skip: process.platform !== "win32", timeout: 5000
}, async t => {
    const cli = fileURLToPath(new URL("../discord-bridge-companion.mjs", import.meta.url));
    const child = spawn(process.execPath, [cli], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const closed = once(child, "close");
    const diagnostics = createInterface({ input: child.stderr });
    const output = createInterface({ input: child.stdout });
    const pairs = diagnostics[Symbol.asyncIterator]();
    const replies = output[Symbol.asyncIterator]();
    const title = await pairs.next();
    assert.match(title.value, /Code d’association/);
    const [, id, hex] = /^mcdb1\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec((await pairs.next()).value);

    child.stdin.write(JSON.stringify(request("initialize", { ...initialization, protocolVersion: "2024-11-05" })) + "\n");
    assert.equal(JSON.parse((await replies.next()).value).result.protocolVersion, "2024-11-05");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const time = Date.now();
    await submit(`\\\\.\\pipe\\midnightcord-bridge-${id}`, encryptedFrame(Buffer.from(hex, "hex"),
        snapshot({ issuedAt: time, expiresAt: time + 10_000 })));
    child.stdin.end(JSON.stringify(request("tools/call", { name: "get_status" }, 2)) + "\n");
    const answer = JSON.parse((await replies.next()).value);
    assert.equal(answer.id, 2);
    assert.equal(answer.result.structuredContent.shared, true);
    assert.equal((await replies.next()).done, true);
    assert.deepEqual(await closed, [0, null]);
});
