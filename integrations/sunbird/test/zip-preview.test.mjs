/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { strToU8, zipSync } from "fflate";

import { registerZipPreview } from "../zip-preview.mts";

function fixture(defaults, options = {}) {
    let settingsDefinition;
    let command;
    let cleanup;
    let registrations = 0;
    const stored = {};
    const replies = [];
    const sheets = [];
    const module = registerZipPreview({
        platform: options.platform ?? "windows",
        settings: {
            define({ zipPreviewEnabled }) {
                settingsDefinition = zipPreviewEnabled;
                stored.zipPreviewEnabled = zipPreviewEnabled.default;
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
            async showSheet(sheet) { sheets.push(sheet); return -1; }
        },
        onUnload(handler) { cleanup = handler; }
    }, defaults);
    return {
        module, replies, sheets,
        get command() { return command; },
        get registrations() { return registrations; },
        set(value) {
            stored.zipPreviewEnabled = value;
            settingsDefinition.onChange();
        },
        unload() { cleanup(); },
        execute(fichier) {
            return command.execute("", { options: { fichier }, reply(text) { replies.push(text); return ""; } });
        }
    };
}

function zipFile(entries = { "notes.txt": strToU8("bonjour") }) {
    return { filename: "local.ZIP", contentType: "application/zip", data: zipSync(entries) };
}

test("the desktop file-picker command is opt-in and unregisters on disable or unload", () => {
    assert.equal(fixture({ enabled: true }, { platform: "android" }).module, undefined);
    const tool = fixture();
    tool.module.refresh();
    assert.equal(tool.command, undefined);
    tool.set(true);
    tool.module.refresh();
    assert.equal(tool.registrations, 1);
    assert.equal(tool.command.name, "midnightcord-zip");
    assert.equal(tool.command.options[0].type, "attachment");
    tool.set(false);
    assert.equal(tool.command, undefined);
    tool.set(true);
    tool.unload();
    tool.set(true);
    assert.equal(tool.command, undefined);
    assert.equal(tool.registrations, 2);
});

test("shows sorted names and uncompressed metadata for the chosen file without uploading or exposing payloads", async () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    const archive = zipFile({
        "z.txt": strToU8("text file data stays hidden"),
        "a-folder/": new Uint8Array(),
        "a-folder/é.txt": strToU8("salut")
    });
    assert.equal(await tool.execute(archive), undefined);
    assert.deepEqual(tool.replies, []);
    assert.deepEqual(tool.sheets, [{
        title: "Contenu de l’archive ZIP",
        text: "2 fichiers\na-folder/é.txt  ·  5 o\nz.txt  ·  27 o",
        options: ["Fermer"],
        monospace: true,
        highlight: false
    }]);
});

test("lists metadata without decoding compressed content and handles empty archives", async () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    const archive = zipFile();
    const header = new DataView(archive.data.buffer);
    const payload = 30 + header.getUint16(26, true) + header.getUint16(28, true);
    archive.data[payload] ^= 0xff;
    await tool.execute(archive);
    assert.match(tool.sheets[0].text, /notes\.txt  ·  7 o/);
    await tool.execute(zipFile({}));
    assert.equal(tool.sheets[1].text, "L’archive ne contient aucun fichier.");
});

test("rejects malformed, oversized, or multi-volume archives using local replies", async () => {
    const tool = fixture({ enabled: true });
    tool.module.refresh();
    await tool.execute({ filename: "fake.zip", data: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) });
    assert.equal(tool.replies.at(-1), "L’archive ZIP est illisible.");
    await tool.execute({ filename: "large.zip", data: new Uint8Array(16 * 1024 * 1024 + 1) });
    assert.match(tool.replies.at(-1), /16 Mio/);
    const archive = zipFile();
    const view = new DataView(archive.data.buffer);
    view.setUint16(archive.data.length - 22 + 4, 1, true);
    await tool.execute(archive);
    assert.match(tool.replies.at(-1), /ZIP classiques en un seul fichier/);
    assert.equal(tool.sheets.length, 0);
});
