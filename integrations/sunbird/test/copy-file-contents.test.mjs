/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerCopyFileContents } from "../copy-file-contents.mts";

const firstAccount = "123456789012345678";
const secondAccount = "223456789012345678";

function fixture(defaults, { platform = "windows", choices = [] } = {}) {
    let definition;
    let command;
    let cleanup;
    let accountSwitch;
    let registrations = 0;
    const stored = {};
    const replies = [];
    const sheets = [];
    const copied = [];
    const module = registerCopyFileContents({
        platform,
        settings: {
            define({ copyFileContentsEnabled }) {
                definition = copyFileContentsEnabled;
                stored.copyFileContentsEnabled = definition.default;
                return stored;
            }
        },
        commands: {
            register(value) {
                assert.equal(command, undefined);
                command = value;
                registrations++;
                return () => { command = undefined; };
            }
        },
        ui: {
            showSheet(options) {
                sheets.push(options);
                return Promise.resolve(choices.length ? choices.shift() : -1);
            },
            copy(text) { copied.push(text); }
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { cleanup = handler; }
    }, defaults);
    return {
        module, sheets, replies, copied,
        get command() { return command; },
        get registrations() { return registrations; },
        set(value) {
            stored.copyFileContentsEnabled = value;
            definition.onChange();
        },
        switchAccount(id) { accountSwitch(id); },
        unload() { cleanup(); },
        execute(data, currentUserId = firstAccount) {
            return command.execute("", {
                currentUserId,
                options: { fichier: { filename: "local.txt", data } },
                reply(text) { replies.push(text); return ""; }
            });
        }
    };
}

test("the desktop chooser is opt-in and unregisters on disable or unload", () => {
    const tool = fixture();
    assert.equal(fixture({ enabled: true }, { platform: "ios" }).module, undefined);
    tool.module.refresh();
    assert.equal(tool.command, undefined);
    tool.set(true);
    tool.module.refresh();
    assert.equal(tool.registrations, 1);
    assert.equal(tool.command.name, "midnightcord-copier-fichier");
    assert.equal(tool.command.options[0].type, "attachment");
    tool.set(false);
    assert.equal(tool.command, undefined);
    tool.set(true);
    tool.unload();
    tool.set(true);
    assert.equal(tool.registrations, 2);
    assert.equal(tool.command, undefined);
});

test("shows the complete file with literal markup and copies only after explicit selection", async () => {
    const tool = fixture({ enabled: true }, { choices: [-1, 0] });
    tool.module.refresh();
    const text = "Équipe 👋\r\n**brut**\n\tfin\n";
    const data = new TextEncoder().encode("\uFEFF" + text);
    assert.equal(await tool.execute(data), undefined);
    assert.equal(tool.sheets[0].text, text);
    assert.equal(tool.sheets[0].monospace, true);
    assert.equal(tool.sheets[0].highlight, false);
    assert.deepEqual(tool.copied, []);
    assert.equal(await tool.execute(data), undefined);
    assert.deepEqual(tool.copied, [text]);
    assert.deepEqual(tool.replies, []);
});

test("leaves oversized, empty, binary and malformed UTF-8 files out of the viewer and clipboard", async () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    await tool.execute(new Uint8Array(24 * 1024 + 1));
    assert.match(tool.replies.at(-1), /24 Kio/);
    await tool.execute(new Uint8Array());
    assert.match(tool.replies.at(-1), /aucun texte/);
    await tool.execute(new Uint8Array([0x41, 0, 0x42]));
    assert.match(tool.replies.at(-1), /UTF-8/);
    await tool.execute(new Uint8Array([0xc3, 0x28]));
    assert.match(tool.replies.at(-1), /UTF-8/);
    assert.deepEqual(tool.sheets, []);
    assert.deepEqual(tool.copied, []);
});

test("a stale preview cannot write to the clipboard after an account switch", async () => {
    let answer;
    const pending = new Promise(resolve => { answer = resolve; });
    const tool = fixture({ enabled: true }, { choices: [pending, 0] });
    tool.module.refresh();
    const data = new TextEncoder().encode("un texte");
    const viewing = tool.execute(data);
    assert.equal(tool.sheets.length, 1);
    tool.switchAccount(secondAccount);
    await tool.execute(data, firstAccount);
    assert.equal(tool.sheets.length, 1);
    answer(0);
    await viewing;
    assert.deepEqual(tool.copied, []);
    await tool.execute(data, secondAccount);
    assert.deepEqual(tool.copied, ["un texte"]);
});
