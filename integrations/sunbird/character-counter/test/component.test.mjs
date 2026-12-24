/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const artifact = process.env.MIDNIGHTCORD_CHARACTER_COUNTER_WASM
    ?? new URL("../../../../dist/sunbird/Midnightcord-CharacterCounter.wasm", import.meta.url);

// Node runs core WebAssembly. Extract the actual guest from the packaged component.
function guest(bytes) {
    assert.deepEqual([...bytes.subarray(0, 8)], [0, 97, 115, 109, 13, 0, 1, 0]);
    for (let offset = 8; offset < bytes.length;) {
        const type = bytes[offset++];
        let length = 0;
        for (let shift = 0; shift <= 28; shift += 7) {
            const byte = bytes[offset++];
            length += (byte & 127) * 2 ** shift;
            if (!(byte & 128)) break;
        }
        const end = offset + length;
        assert.ok(end <= bytes.length);
        if (type === 1) {
            const module = new WebAssembly.Module(bytes.subarray(offset, end));
            const [manifest] = WebAssembly.Module.customSections(module, "sunbird:manifest");
            if (manifest) {
                assert.equal(JSON.parse(Buffer.from(manifest).toString()).enabled, false);
                return module;
            }
        }
        offset = end;
    }
    assert.fail("Missing Sunbird guest");
}

const module = guest(readFileSync(artifact));

// Only the settings and UI registration calls are served. Reading a draft, looking
// up an account, querying SQL or sending anything during a render fails the test.
function host(colors = true) {
    const calls = [];
    let api, context = 0, supported, tag;
    const data = () => Buffer.from(api.memory.buffer);
    const text = (ptr, length) => data().toString("utf8", ptr, ptr + length);
    const imports = {};
    for (const { module: namespace, name } of WebAssembly.Module.imports(module)) {
        imports[namespace] ??= {};
        imports[namespace][name] = (...args) => {
            const out = args.at(-1);
            switch (name) {
                case "[context-get-0]": return context;
                case "[context-set-0]": context = args[0]; return;
                case "define": assert.equal(args[1], 2); return;
                case "get":
                    assert.equal(text(...args), "colorEffects");
                    data()[out] = 0; // settings.value.switch
                    data()[out + 8] = Number(colors);
                    return;
                case "decorate":
                    tag = args[0];
                    calls.push(text(args[1], args[2]));
                    data()[out] = Number(!supported);
                    data().writeUInt32LE(supported ? 12 : 1, out + 4); // handle or not-found-in-this-build
                    return;
                case "[static]node.create":
                case "mount":
                    if (name === "mount") calls.push(text(...args));
                    data()[out] = 0;
                    data().writeUInt32LE(name === "mount" ? 9 : 8, out + 4);
                    return;
                case "[method]decorator.invalidate":
                    assert.deepEqual(args, [12, 0, 0n]);
                    calls.push("invalidate");
                    return;
                case "[resource-drop]node":
                case "[resource-drop]mounted":
                case "[resource-drop]decorator":
                    calls.push(name + args[0]);
                    return;
                case "[task-return]init": assert.equal(args[0], 0); return;
                case "[task-return]on-change": return;
                default: assert.fail("Unexpected host call " + name);
            }
        };
    }
    api = new WebAssembly.Instance(module, imports).exports;
    return {
        calls,
        init(available) {
            supported = available;
            assert.equal(api["[async-lift]sunbird:plugin/lifecycle@0.1.0#init"](), 0);
        },
        change(enabled) {
            const key = Buffer.from("colorEffects");
            const ptr = api.cabi_realloc(0, 0, 1, key.length);
            key.copy(data(), ptr);
            const change = api["[async-lift]sunbird:plugin/settings-handler@0.1.0#on-change"];
            assert.equal(change(ptr, key.length, 0, BigInt(enabled), 0), 0);
        },
        draw(used, limit, hook = tag) {
            const render = "sunbird:plugin/ui-handler@0.1.0#render";
            const ptr = api[render](hook, BigInt(limit) << 32n | BigInt(used));
            try {
                const bytes = data();
                if (!bytes[ptr]) return null;
                // option<rendered> containing exactly one piece with optional ARGB.
                assert.equal(bytes.readUInt32LE(ptr + 8), 1);
                const piece = bytes.readUInt32LE(ptr + 4);
                return {
                    label: text(bytes.readUInt32LE(piece), bytes.readUInt32LE(piece + 4)),
                    color: bytes[piece + 8] ? bytes.readUInt32LE(piece + 12) : null
                };
            } finally {
                api["cabi_post_" + render](ptr);
            }
        }
    };
}

test("the guest draws native lengths, switches limits and defers overflow to Discord", () => {
    const app = host();
    app.init(true);
    assert.deepEqual(app.draw(1, 2000), { label: "1/2000", color: null });
    assert.deepEqual(app.draw(2000, 2000), { label: "2000/2000", color: 0xffe05258 });
    assert.deepEqual(app.draw(2000, 4000), { label: "2000/4000", color: 0xffe5b138 });
    assert.equal(app.draw(0, 2000), null);
    assert.equal(app.draw(2001, 2000), null);
    assert.equal(app.draw(1, 2000, 999), null);
    assert.deepEqual(app.calls, ["composer-count"]);
});

test("the guest honors saved colors and invalidates the current drawing on change", () => {
    const app = host(false);
    app.init(true);
    assert.equal(app.draw(1500, 2000).color, null);
    app.change(true);
    assert.equal(app.draw(1500, 2000).color, 0xffe88231);
    app.change(false);
    assert.equal(app.draw(1500, 2000).color, null);
    assert.deepEqual(app.calls, ["composer-count", "invalidate", "invalidate"]);
});

test("reinitializing releases prior UI resources and mounts a fallback only on older hosts", () => {
    const app = host();
    app.init(true);
    app.init(false);
    assert.equal(app.draw(1, 2000), null);
    app.init(true);
    assert.equal(app.draw(1, 2000).label, "1/2000");
    assert.deepEqual(app.calls, [
        "composer-count", "[resource-drop]decorator12",
        "composer-count", "composer-actions", "[resource-drop]node8",
        "[resource-drop]mounted9", "composer-count"
    ]);
});
