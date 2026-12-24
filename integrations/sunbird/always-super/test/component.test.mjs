/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const artifact = process.env.MIDNIGHTCORD_ALWAYS_SUPER_WASM
    ?? new URL("../../../../dist/sunbird/Midnightcord-AlwaysSuper.wasm", import.meta.url);
const action = "manageEmojiAnimations";
const preference = "superReactByDefault";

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
            const [section] = WebAssembly.Module.customSections(module, "sunbird:manifest");
            if (section) {
                const manifest = JSON.parse(Buffer.from(section).toString());
                assert.equal(manifest.enabled, false);
                assert.ok(!manifest["settings-share"]?.keys.some(entry => entry.key === action));
                return module;
            }
        }
        offset = end;
    }
    assert.fail("Missing Sunbird guest");
}

const module = guest(readFileSync(artifact));
const press = "[async-lift]sunbird:plugin/settings-handler@0.1.0#on-press";
const returned = 2; // Canonical ABI STATUS_RETURNED

// No Discord client, filesystem store or network transport is connected to this guest.
// The only allowed account operation records its arguments in the fixture.
function host(enabled = true) {
    const state = { current: 101n, foreground: 101n, writes: [], toasts: [], queries: [] };
    const settings = [], events = [], imports = {};
    let api, context = 0, resultPtr, fail, afterWrite;
    const data = () => Buffer.from(api.memory.buffer);
    const text = (ptr, length) => data().toString("utf8", ptr, ptr + length);
    const stringAt = ptr => text(data().readUInt32LE(ptr), data().readUInt32LE(ptr + 4));
    for (const { module: namespace, name } of WebAssembly.Module.imports(module)) {
        imports[namespace] ??= {};
        imports[namespace][name] = (...args) => {
            const [first, second] = args;
            const out = args.at(-1);
            const bytes = data();
            switch (name) {
                case "[context-get-0]": return context;
                case "[context-set-0]": context = first; return;
                case "define":
                    // settings.spec is 64 bytes with a kind discriminant at offset 32.
                    for (let i = 0; i < second; i++) {
                        const spec = first + i * 64;
                        settings.push([stringAt(spec), bytes[spec + 32]]);
                    }
                    return;
                case "get":
                    assert.equal(text(first, second), preference);
                    bytes[out] = 0;
                    bytes[out + 8] = Number(enabled);
                    return;
                case "subscribe":
                    events.push(text(second, args[2]));
                    bytes[out] = 0;
                    bytes.writeUInt32LE(events.length, out + 4);
                    return;
                case "foreground-user":
                case "current-user": {
                    const id = name === "foreground-user" ? state.foreground : state.current;
                    bytes[out] = Number(id !== null);
                    bytes.writeBigUInt64LE(id ?? 0n, out + 8);
                    return;
                }
                case "[async-lower]sql":
                    assert.equal(args[3], 1);
                    state.queries.push(stringAt(args[2]));
                    bytes.fill(0, out, out + 20); // Ok(empty columns, empty rows), no Nitro
                    return returned;
                case "[async-lower]choose": {
                    // Two optional strings followed by a list of 28-byte ui.choice records.
                    assert.equal(bytes[first], 1);
                    assert.match(stringAt(first + 4), /animations/i);
                    assert.equal(bytes[first + 12], 1);
                    assert.match(stringAt(first + 16), /compte/i);
                    const choices = bytes.readUInt32LE(first + 24);
                    assert.equal(bytes.readUInt32LE(first + 28), 3);
                    assert.deepEqual([0, 1, 2].map(i => stringAt(choices + i * 28)),
                        ["Annuler", "Désactiver les animations", "Activer les animations"]);
                    resultPtr = out;
                    return (33 << 4) | 1; // Subtask 33 is started, awaiting the user's choice.
                }
                case "[async-lower]set-account-switch":
                    assert.equal(namespace, "sunbird:plugin/discord-write@0.1.0");
                    assert.equal(text(first, second), "text_and_images.animate_emoji");
                    assert.equal(state.current, state.foreground);
                    state.writes.push([state.current, args[2]]);
                    bytes.fill(0, out, out + 12);
                    bytes[out] = Number(fail); // Ok(()) or Err(empty string)
                    afterWrite?.();
                    return returned;
                case "toast": state.toasts.push(text(first, second)); return;
                case "[task-return]init": assert.equal(first, 0); return;
                case "[task-return]on-press":
                case "[task-return]switched": return;
                // wit-bindgen's wait set and wake stream for the suspended choice.
                case "[waitable-set-new]": return 11;
                case "[stream-new-unit]": return (52n << 32n) | 51n;
                case "[async-lower][stream-read-unit]": return -1;
                case "[waitable-join]":
                case "[stream-cancel-read-unit]":
                case "[stream-drop-readable-unit]":
                case "[stream-drop-writable-unit]":
                case "[subtask-drop]":
                case "[waitable-set-drop]": return 0;
                default: assert.fail("Unexpected host call " + namespace + "#" + name);
            }
        };
    }
    api = new WebAssembly.Instance(module, imports).exports;
    assert.equal(api["[async-lift]sunbird:plugin/lifecycle@0.1.0#init"](), 0);
    assert.deepEqual(settings, [[preference, 0], [action, 6]]); // switch, one-off button
    assert.deepEqual(events, ["READY", "USER_UPDATE"]);
    assert.deepEqual(state.queries, enabled ? ["101"] : []);
    assert.deepEqual(state.writes, []);
    return Object.assign(state, {
        switchTo(id) {
            state.current = state.foreground = id;
            assert.equal(api["[async-lift]sunbird:plugin/account-handler@0.1.0#switched"](id), 0);
        },
        open(key = action) {
            const input = Buffer.from(key);
            const ptr = api.cabi_realloc(0, 0, 1, input.length);
            input.copy(data(), ptr);
            const status = api[press](ptr, input.length);
            if (status === 0) return null;
            assert.equal(status, (11 << 4) | 2); // Waiting on set 11.
            const suspended = context, out = resultPtr;
            context = 0; // A switch or a second button press runs in a separate task.
            return (choice, options = {}) => {
                fail = options.fail ?? false;
                afterWrite = options.afterWrite;
                data()[out] = Number(choice !== null);
                data().writeUInt32LE(choice ?? 0, out + 4);
                context = suspended;
                assert.equal(api["[callback]" + press](1, 33, returned), 0);
                assert.equal(context, 0);
            };
        }
    });
}

test("startup, unrelated settings, cancellation and dismissal never change the account", () => {
    const app = host();
    assert.equal(app.open(preference), null);
    for (const choice of [null, 0, 3]) {
        const confirm = app.open();
        assert.deepEqual(app.writes, []);
        confirm(choice);
    }
    assert.deepEqual(app.writes, []);
    assert.deepEqual(app.toasts, []);
});

test("one explicit confirmation changes only animate_emoji, independently of the Nitro tweak", () => {
    const app = host(false);
    const confirm = app.open();
    assert.equal(app.open(), null);
    assert.deepEqual(app.writes, []);
    confirm(1);
    assert.deepEqual(app.writes, [[101n, 0]]);
    assert.match(app.toasts[0], / désactivées/);
    app.open()(2);
    assert.deepEqual(app.writes, [[101n, 0], [101n, 1]]);
    assert.match(app.toasts[1], / activées/);
    assert.deepEqual(app.queries, []);
});

test("a rejected change reports failure, does not retry and allows a new confirmation", () => {
    const app = host();
    app.open()(2, { fail: true });
    assert.deepEqual(app.writes, [[101n, 1]]);
    assert.equal(app.toasts.length, 1);
    assert.match(app.toasts[0], /pas confirmé/);
    app.open()(1);
    assert.deepEqual(app.writes, [[101n, 1], [101n, 0]]);
    assert.match(app.toasts[1], / désactivées/);
});

test("an unknown or mismatched account cannot open or confirm a change", () => {
    const app = host();
    app.foreground = null;
    assert.equal(app.open(), null);
    app.foreground = 202n;
    assert.equal(app.open(), null);
    app.foreground = 101n;
    const confirm = app.open();
    app.current = 202n;
    confirm(1);
    assert.deepEqual(app.writes, []);
});

test("switching away and back invalidates the first choice even if the owner matches again", () => {
    const app = host();
    const stale = app.open();
    app.switchTo(202n);
    app.switchTo(101n);
    stale(2);
    assert.deepEqual(app.writes, []);
    assert.deepEqual(app.toasts, []);
    app.open()(1);
    assert.deepEqual(app.writes, [[101n, 0]]);
    assert.deepEqual(app.queries, ["101", "202", "101"]);
});

test("a reply for the previous account never announces success on the new account", () => {
    const app = host();
    app.open()(2, { afterWrite: () => { app.current = app.foreground = 202n; } });
    assert.deepEqual(app.writes, [[101n, 1]]);
    assert.deepEqual(app.toasts, []);
});
