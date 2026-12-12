/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";
import { registerSecretGuardEdits } from "../secret-guard-edits.mts";

const editPath = "/channels/123456789012345678/messages/223456789012345678";
const placeholder = "ghp_aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY";

function fixture(enabled = true, formatEdits = false) {
    let callback;
    let filter;
    let settingsChanged;
    let cleanup;
    let registrations = 0;
    const notices = [];
    const settings = { secretGuardEditsEnabled: enabled, unindentEditsEnabled: formatEdits };
    return {
        notices,
        host: {
            settings: {
                define(definition) {
                    settingsChanged = definition.secretGuardEditsEnabled.onChange;
                    assert.equal(definition.secretGuardEditsEnabled.type, "switch");
                    assert.equal(definition.secretGuardEditsEnabled.default, true);
                    assert.equal(definition.unindentEditsEnabled.type, "switch");
                    assert.equal(definition.unindentEditsEnabled.default, false);
                    assert.equal(definition.unindentEditsEnabled.onChange, settingsChanged);
                    return settings;
                }
            },
            ui: { toast(text) { notices.push(text); } },
            discord: {
                onRequest(scope, inspect) {
                    assert.equal(callback, undefined);
                    callback = inspect;
                    filter = scope;
                    registrations++;
                    return () => { callback = undefined; };
                }
            },
            onUnload(fn) { cleanup = fn; }
        },
        get callback() { return callback; },
        get filter() { return filter; },
        get registrations() { return registrations; },
        setEnabled(value) { settings.secretGuardEditsEnabled = value; settingsChanged(); },
        setFormatting(value) { settings.unindentEditsEnabled = value; settingsChanged(); },
        unload() { cleanup(); }
    };
}

function request(body, { method = "PATCH", path = editPath } = {}) {
    return {
        method, path, body,
        json() {
            try { return JSON.parse(body); } catch { return null; }
        },
        get headers() { assert.fail("SecretGuard must not inspect headers"); }
    };
}

test("the edit hook ignores other operations and routes before inspecting bodies", () => {
    const f = fixture();
    registerSecretGuardEdits(f.host);
    assert.deepEqual(f.filter, { method: "PATCH", pathPrefix: "/channels/", pathIncludes: "/messages/" });
    let bodyReads = 0;
    for (const [method, path] of [
        ["POST", editPath], ["DELETE", editPath], ["PATCH", `${editPath}/reactions`], ["PATCH", `${editPath}\n`],
        ["PATCH", "/users/@me"], ["PATCH", "/webhooks/123456789012345678/token/messages/@original"],
        ["PATCH", "/channels/123456789012345678/messages"], ["PATCH", editPath.replace("223456789012345678", "99999999999999999999")]
    ]) {
        assert.equal(f.callback({
            method, path, get body() { bodyReads++; }, json() { bodyReads++; }
        }), undefined);
    }
    assert.equal(bodyReads, 0);
    assert.deepEqual(f.notices, []);
});

test("safe text, attachment-only edits and content clearing are passed through as-is", () => {
    const f = fixture();
    registerSecretGuardEdits(f.host);
    for (const value of [
        { content: "Merci !" }, { content: "" }, { content: null }, { flags: 4 },
        { attachments: [{ id: "423456789012345678", filename: `${placeholder}.txt` }] },
        { content: "Envoyé", attachments: [{ id: "423456789012345678" }] }
    ]) {
        const body = JSON.stringify(value);
        const edit = request(body, { method: "patch", path: `${editPath}?extra=1` });
        assert.equal(f.callback(edit), undefined);
        assert.equal(edit.body, body);
    }
    assert.deepEqual(f.notices, []);
});

test("suspicious text blocks synchronously with a redacted category and no replacement body", () => {
    const f = fixture();
    registerSecretGuardEdits(f.host);
    const edit = request(JSON.stringify({ content: `private note ${placeholder}`, attachments: [{ id: "423456789012345678" }] }));
    const original = edit.body;
    assert.equal(f.callback(edit), false);
    assert.equal(edit.body, original);
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0], /bloqué la modification.*clé API/);
    assert.doesNotMatch(f.notices[0], /private note|aB3dE5/);
});

test("unverifiable exact edits fail closed and never expose the body or a parsing error", () => {
    const f = fixture();
    registerSecretGuardEdits(f.host);
    for (const body of ["", `--opaque-multipart\n${placeholder}`, "[]", '{"content":123}', JSON.stringify({ content: "x".repeat(32_001) })]) {
        assert.equal(f.callback(request(body)), false);
    }
    let oversizedParses = 0;
    assert.equal(f.callback({ method: "PATCH", path: editPath, body: "x".repeat(256 * 1024 + 1), json() { oversizedParses++; } }), false);
    assert.equal(oversizedParses, 0);
    assert.equal(f.callback({ method: "PATCH", path: editPath, body: "bad", json() { throw new Error(placeholder); } }), false);
    assert(f.notices.every(value => !value.includes(placeholder)));
});

test("the opt-in sidecar removes its hook when disabled or unloaded", () => {
    const f = fixture(false);
    registerSecretGuardEdits(f.host);
    assert.equal(f.callback, undefined);
    f.setEnabled(true);
    const active = f.callback;
    f.setEnabled(true);
    assert.equal(f.registrations, 1);
    f.setEnabled(false);
    assert.equal(f.callback, undefined);
    assert.equal(active(request(JSON.stringify({ content: placeholder }))), undefined);
    f.setEnabled(true);
    assert.equal(f.registrations, 2);
    f.unload();
    assert.equal(f.callback, undefined);
    f.setEnabled(true);
    assert.equal(f.callback, undefined);
});

test("Unindent can format an edited code block while keeping the message's other fields", () => {
    const f = fixture();
    registerSecretGuardEdits(f.host);
    const value = {
        content: "Bonjour `  inline  `\n```ts\n    const one = 1;\n        const two = 2;\n```",
        attachments: [{ id: "423456789012345678", filename: "image.png", description: "Description" }],
        flags: 4,
        allowed_mentions: { parse: [], replied_user: false }
    };
    const edit = request(JSON.stringify(value));
    assert.equal(f.callback(edit), undefined);

    f.setFormatting(true);
    assert.deepEqual(f.callback(edit), {
        body: { ...value, content: "Bonjour `  inline  `\n```ts\nconst one = 1;\n    const two = 2;\n```" }
    });
    assert.equal(edit.body, JSON.stringify(value));
    assert.equal(f.registrations, 1);
    assert.deepEqual(f.notices, []);
});

test("the formatter alone leaves multipart, metadata edits and text beyond the existing limit unchanged", () => {
    const f = fixture(false, true);
    registerSecretGuardEdits(f.host);
    for (const body of [
        "--opaque-multipart\nattachment-file",
        '{"attachments":[{"id":"423456789012345678"}]}',
        '{"content":null}',
        '{"content":7}',
        JSON.stringify({ content: "```\n x" + "\t".repeat(1500) + "\n```" })
    ]) {
        assert.equal(f.callback(request(body)), undefined);
    }
    assert.deepEqual(f.notices, []);
    f.setFormatting(false);
    assert.equal(f.callback, undefined);
});

test("SecretGuard checks edits before formatting and blocks a replacement that would expose a secret", () => {
    const f = fixture(true, true);
    registerSecretGuardEdits(f.host);
    const edit = request(JSON.stringify({ content: "```\n  " + placeholder + "\n```" }));
    assert.equal(f.callback(edit), false);
    assert.equal(f.notices.length, 1);
    assert.doesNotMatch(f.notices[0], /aB3dE5/);
    // Two indented fixture lines become one contiguous PEM-shaped body after Unindent.
    const fixturePem = "```\n    -----BEGIN PRIVATE KEY-----\n    A1B2C3D4E5F6G7H8I9J0\n    K1L2M3N4O5P6Q7R8S9T0\n```";
    const pemEdit = request(JSON.stringify({ content: fixturePem }));
    f.setFormatting(false);
    assert.equal(f.callback(pemEdit), undefined);
    f.setFormatting(true);
    assert.equal(f.callback(pemEdit), false);
    assert.match(f.notices.at(-1), /clé privée/);
    assert.doesNotMatch(f.notices.at(-1), /A1B2C3/);
    f.setEnabled(false);
    assert.deepEqual(f.callback(edit), { body: { content: "```\n" + placeholder + "\n```" } });
    assert.equal(f.registrations, 1);
});

test("the standalone bundle registers using only its typed edit hook and native settings", async () => {
    const f = fixture();
    const { outputFiles } = await build({
        entryPoints: [fileURLToPath(new URL("../secret-guard-edits-entry.mjs", import.meta.url))],
        bundle: true, write: false, format: "iife", platform: "neutral"
    });
    runInNewContext(outputFiles[0].text, { phoenix: f.host });
    assert.equal(f.callback(request(JSON.stringify({ content: placeholder }))), false);
    assert.match(f.notices[0], /clé API/);
    f.setFormatting(true);
    const result = f.callback(request(JSON.stringify({ content: "```\n    input\n```" })));
    assert.equal(result?.body?.content, "```\ninput\n```");
});
