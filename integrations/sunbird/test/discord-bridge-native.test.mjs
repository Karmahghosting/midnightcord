/*
 * Exercise the real Windows transport and the local MCP companion together.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { startDiscordBridgeCompanion } from "../discord-bridge-companion.mjs";

const library = process.env.MIDNIGHTCORD_BRIDGE_DLL;
const smoke = fileURLToPath(new URL("../native-discord-bridge/smoke.py", import.meta.url));
const driver = `
import ctypes
import runpy
import sys
from ctypes import wintypes

fixture = runpy.run_path(sys.argv[1])
transport = ctypes.WinDLL(sys.argv[2])
initialize = transport.sunbird_native_init
initialize.argtypes = [ctypes.POINTER(wintypes.DWORD)]
initialize.restype = ctypes.c_int
assert initialize(ctypes.byref(wintypes.DWORD(1))) == 0
publish = transport.midnightcord_bridge_publish
publish.argtypes = [ctypes.c_void_p, ctypes.c_size_t, fixture["REPLY"], ctypes.c_void_p]
publish.restype = None
sys.stdout.buffer.write(fixture["native_call"](publish, sys.stdin.buffer.read()))
`;

async function publish(code, payload) {
    const process = spawn("py", ["-3", "-c", driver, smoke, library], { timeout: 5000, windowsHide: true });
    process.stdin.on("error", () => {});
    process.stdin.end(code + "\n" + JSON.stringify(payload));
    const output = [];
    const errors = [];
    process.stdout.on("data", chunk => output.push(chunk));
    process.stderr.on("data", chunk => errors.push(chunk));
    const [exitCode] = await once(process, "close");
    assert.equal(exitCode, 0, Buffer.concat(errors).toString());
    assert.equal(Buffer.concat(output).toString(), "ok");
}

for (const channelContext of [false, true]) test("the Windows DLL publishes and revokes " + (channelContext ? "optional channel context" : "the ordinary channel share"), {
    skip: process.platform !== "win32" || !library,
    timeout: 12_000
}, async () => {
    const companion = await startDiscordBridgeCompanion({ channelContext });
    try {
        let id = 0;
        const request = (method, params) => companion.handle({ jsonrpc: "2.0", id: ++id, method, params });
        const call = (name, args) => request("tools/call", { name, arguments: args }).result.structuredContent;
        assert.ok(request("initialize", {
            protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" }
        }).result);
        const accountId = "123456789012345678";
        const channelId = "223456789012345678";
        const guildId = "323456789012345678";
        const message = { id: "423456789012345678", authorId: "523456789012345678", text: "Essai chiffré" };
        const scope = { version: 1, accountId, channelId, guildId };
        const code = channelContext ? companion.pairingCode.slice(0, -4) : companion.pairingCode;
        const extra = channelContext ? { version: 2, channel: { type: 0, name: "Essai de contexte" } } : {};
        const waitForShared = async expected => {
            for (let attempt = 0; attempt < 30; attempt++) {
                if (call("get_status", {}).shared === expected) return;
                await delay(20);
            }
            assert.equal(call("get_status", {}).shared, expected);
        };
        assert.equal(call("get_status", {}).shared, false);
        const issuedAt = Date.now();
        await publish(code, { ...scope, ...extra, issuedAt, expiresAt: issuedAt + 6500, messages: [message] });
        await waitForShared(true);
        assert.deepEqual(call("read_messages", { channel_id: channelId }).messages,
            [{ id: message.id, author_id: message.authorId, text: message.text }]);
        assert.equal(call("read_messages", { channel_id: "623456789012345678" }).error, "scope_mismatch");
        if (channelContext) assert.deepEqual(call("get_channel", { channel_id: channelId }).channel,
            { id: channelId, guild_id: guildId, type: 0, name: "Essai de contexte" });
        await publish(code, { ...scope, issuedAt: Date.now(), expiresAt: 0, messages: [] });
        await waitForShared(false);
        if (channelContext) assert.equal(call("get_channel", { channel_id: channelId }).error, "no_session");
    } finally {
        await companion.close();
    }
});
