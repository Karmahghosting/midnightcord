/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";

import { Zip, ZipDeflate, strToU8, zipSync } from "fflate";

import { createNativeZipInflator } from "../zip-preview-native.mts";
import { registerZipPreview } from "../zip-preview.mts";

const accountId = "123456789012345678";
const channelId = "223456789012345678";

function fixture(defaults, options = {}) {
    let settingsDefinitions;
    let command;
    let messageAction;
    let cleanup;
    let accountChange;
    let account = accountId;
    let channel = channelId;
    let registrations = 0;
    const stored = {};
    const replies = [];
    const sheets = [];
    const pages = [];
    const picks = [];
    const fetches = [];
    const toasts = [];
    const copies = [];
    const sleepers = [];
    const module = registerZipPreview({
        platform: options.platform ?? "windows",
        ...(options.textPreview && { sleep(ms) {
            assert.equal(ms, 1_000);
            return new Promise(resolve => sleepers.push(resolve));
        } }),
        ...(options.fetchBytes && { async fetchBytes(address, limits) {
            fetches.push({ address, limits });
            return options.fetchBytes(address, limits);
        } }),
        settings: {
            define(definitions) {
                settingsDefinitions = definitions;
                stored.zipPreviewEnabled = definitions.zipPreviewEnabled.default;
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
            async showSheet(sheet) { sheets.push(sheet); return -1; },
            ...(options.textPreview && { supportsRevocablePageOnClose: true, copy(text) { copies.push(text); } }),
            ...(options.chooseFile && {
                async chooseLocalFile(request) {
                    picks.push(request);
                    return options.chooseFile();
                }
            }),
            ...(options.chooseFile || options.fetchBytes) && {
                currentPlace: () => ({ currentUserId: account, channelId: channel }),
                openRevocablePage(spec) {
                    const page = { spec, revoked: false };
                    pages.push(page);
                    options.afterOpen?.();
                    return { revoke() { page.revoked = true; }, close() { assert.fail("Use the revocable handle."); } };
                },
                toast(text) { toasts.push(text); }
            },
            ...(options.fetchBytes && {
                choose: options.choose,
                addMessageAction(value) {
                    messageAction = value;
                    return () => { messageAction = undefined; };
                }
            })
        },
        onAccountSwitch(handler) { accountChange = handler; },
        onUnload(handler) { cleanup = handler; }
    }, defaults, options.inflate);
    return {
        module, replies, sheets, pages, picks, fetches, toasts, copies,
        get command() { return command; },
        get messageAction() { return messageAction; },
        get registrations() { return registrations; },
        get open() { return settingsDefinitions?.zipPreviewOpen; },
        set(value) {
            stored.zipPreviewEnabled = value;
            settingsDefinitions.zipPreviewEnabled.onChange();
        },
        switchAccount(next) {
            account = next;
            accountChange?.(next);
        },
        switchChannel(next) { channel = next; },
        unload() { cleanup(); },
        tick() { sleepers.shift()?.(); },
        execute(fichier) {
            return command.execute("", { options: { fichier }, reply(text) { replies.push(text); return ""; } });
        }
    };
}

function zipFile(entries = { "notes.txt": strToU8("bonjour") }) {
    return { filename: "local.ZIP", contentType: "application/zip", data: zipSync(entries) };
}

function nativeButtons(page) {
    return page.spec.sections.flatMap(section => section.type === "buttons" ? section.buttons : []);
}

function storedZip(entries = { "notes.txt": strToU8("bonjour") }) {
    return zipSync(entries, { level: 0 });
}

function streamedZip(entries) {
    const chunks = [];
    let finished = false;
    const zip = new Zip((error, chunk, done) => {
        assert.ifError(error);
        chunks.push(chunk);
        finished = done;
    });
    for (const [name, text] of Object.entries(entries)) {
        const entry = new ZipDeflate(name, { level: 3 });
        zip.add(entry);
        entry.push(strToU8(text), true);
    }
    zip.end();
    assert.ok(finished);
    return Uint8Array.from(Buffer.concat(chunks));
}

const library = { cached: true, sha256: "1".repeat(64) };

test("the native ZIP path accepts the exact signed-descriptor archive emitted by the AutoZipper compression format", async () => {
    const contents = "Réunion le mardi.\n".repeat(50);
    const archive = streamedZip({ "notes/README": contents, "notes/other.txt": "Autre texte privé" });
    const log = [];
    const inflate = createNativeZipInflator({ platform: "windows", native: {
        async loadCached(hash) { log.push("load"); assert.equal(hash, library.sha256); return 7; },
        call(id, symbol, request) {
            log.push("call");
            assert.equal(id, 7);
            assert.equal(symbol, "midnightcord_zip_inflate");
            assert.ok(archive.every(value => value === 0));
            const [header, encoded] = request.split("\n");
            assert.equal(header, `ZIP1 ${Buffer.byteLength(contents)}`);
            const output = inflateRawSync(Buffer.from(encoded, "base64"), { maxOutputLength: Buffer.byteLength(contents) });
            assert.equal(output.toString(), contents);
            return `ZIP1 ${output.toString("base64")}`;
        }
    } }, library);
    const f = fixture({ enabled: true }, { chooseFile: () => archive, textPreview: true, inflate });
    f.open.onPress();
    await settled();
    const buttons = nativeButtons(f.pages[0]);
    assert.deepEqual(buttons.map(button => button.label), ["notes/other.txt", "notes/README", "Fermer"]);
    assert.deepEqual(log, []);
    buttons.find(button => button.label === "notes/README").onPress();
    await settled();
    assert.deepEqual(log, ["load", "call"]);
    assert.equal(f.pages[1].spec.sections[0].text, contents);
    assert.deepEqual(f.copies, []);
    nativeButtons(f.pages[1])[0].onPress();
    assert.deepEqual(f.copies, [contents]);
});

test("a malformed signed ZIP32 descriptor never exposes a selectable DEFLATE entry", async t => {
    for (const field of ["extent", "signature", "CRC", "packed size", "output size"]) await t.test(field, async () => {
        const bytes = streamedZip({ "notes.txt": "abc ".repeat(80) });
        const view = new DataView(bytes.buffer);
        const directory = view.getUint32(bytes.length - 6, true);
        const descriptor = directory - 16;
        assert.equal(view.getUint32(descriptor, true), 0x08074b50);
        if (field === "extent") view.setUint32(directory + 20, view.getUint32(directory + 20, true) + 1, true);
        else view.setUint32(descriptor + ["signature", "CRC", "packed size", "output size"].indexOf(field) * 4, 0, true);
        const f = fixture({ enabled: true }, { chooseFile: () => bytes, textPreview: true, inflate() { assert.fail(); } });
        f.open.onPress();
        await settled();
        assert.equal(f.pages.length, 1);
        assert.deepEqual(nativeButtons(f.pages[0]), []);
        assert.ok(bytes.every(value => value === 0));
    });
});

test("an obsolete native ZIP request wipes its isolated input and late output after navigation", async () => {
    const bytes = streamedZip({ "notes.txt": "Bonjour" });
    const output = strToU8("Bonjour");
    let complete, captured;
    const response = new Promise(resolve => { complete = resolve; });
    const f = fixture({ enabled: true }, { chooseFile: () => bytes, textPreview: true, async inflate(input) {
        assert.ok(bytes.every(value => value === 0));
        captured = input;
        return response;
    } });
    f.open.onPress();
    await settled();
    nativeButtons(f.pages[0])[0].onPress();
    assert.ok(captured.some(Boolean));
    f.switchChannel("323456789012345678");
    f.tick();
    f.tick();
    await settled();
    assert.ok(captured.every(value => value === 0));
    complete(output);
    await settled();
    assert.ok(output.every(value => value === 0));
    assert.equal(f.pages.length, 1);
    assert.deepEqual(f.copies, []);
    assert.deepEqual(f.toasts, []);
});

test("a late native loader or malformed reply cannot hand data to the ZIP preview", async () => {
    let finish, current = true, calls = 0;
    const load = new Promise(resolve => { finish = resolve; });
    const deferred = createNativeZipInflator({ platform: "windows", native: {
        loadCached: () => load,
        call() { calls++; assert.fail("obsolete foreground"); }
    } }, library);
    const pending = deferred(Uint8Array.of(1), 1, () => current);
    current = false;
    finish(7);
    assert.equal(await pending, undefined);
    assert.equal(calls, 0);

    for (const raw of ["ZIP1 YQ==YQ==", "ZIP1 YR==", "ZIP1 YWI=", "other YQ==", "ERR", undefined]) {
        const decode = createNativeZipInflator({ platform: "windows", native: {
            async loadCached() { return 7; },
            call() { return raw; }
        } }, library);
        assert.equal(await decode(Uint8Array.of(1), 1, () => true), undefined);
    }
});

test("bad ZIP content or a missing native export keeps stored text available on the next archive open", async t => {
    for (const mode of ["CRC", "missing export"]) await t.test(mode, async () => {
        let archive;
        const contents = strToU8("bonjour".repeat(80));
        const inflate = createNativeZipInflator({ platform: "windows", native: {
            async loadCached() { return 7; },
            call() {
                if (mode === "missing export") throw new Error("Missing symbol");
                return "ZIP1 " + Buffer.alloc(contents.length, 0x61).toString("base64");
            }
        } }, library);
        const f = fixture({ enabled: true }, { chooseFile: () => archive, textPreview: true, inflate });
        archive = streamedZip({ "deflate.txt": "bonjour".repeat(80) });
        f.open.onPress();
        await settled();
        nativeButtons(f.pages[0])[0].onPress();
        await settled();
        assert.equal(f.pages.length, 1);
        assert.equal(f.toasts.length, 1);
        assert.ok(archive.every(value => value === 0));

        archive = storedZip({ README: strToU8("Contenu local") });
        f.open.onPress();
        await settled();
        nativeButtons(f.pages[1])[0].onPress();
        assert.equal(f.pages[2].spec.sections[0].text, "Contenu local");
        assert.deepEqual(f.copies, []);
    });
});

test("the revocable local ZIP view reads only the explicitly selected stored UTF-8 entry and wipes the archive before display", async () => {
    const contents = "Salut **Brise**\nAucun HTML interprété";
    const bytes = storedZip({
        "notes/README": strToU8(contents), "images/photo.jpg": new Uint8Array([0xff, 0xd8]),
        "setup/other.txt": strToU8("Une autre entrée."), "compressed.txt": [strToU8("compressé ".repeat(100)), { level: 6 }],
        "../unsafe.txt": strToU8("hors de l’archive"), "large.txt": new Uint8Array(24 * 1024 + 1)
    });
    const f = fixture({ enabled: true }, { chooseFile: () => bytes, textPreview: true });
    f.open.onPress();
    await settled();
    assert.equal(f.pages.length, 1);
    assert.match(f.pages[0].spec.sections[0].text, /compressed\.txt/u);
    assert.doesNotMatch(f.pages[0].spec.sections[0].text, /Brise|Une autre entrée/u);
    const options = nativeButtons(f.pages[0]);
    assert.deepEqual(options.map(row => row.label), ["images/photo.jpg", "notes/README", "setup/other.txt", "Fermer"]);
    assert.deepEqual(f.copies, []);
    assert.ok(bytes.some(Boolean));

    options[1].onPress();
    assert.ok(bytes.every(value => value === 0));
    assert.equal(f.pages[0].revoked, true);
    assert.equal(f.pages[1].spec.title, "notes/README");
    assert.equal(f.pages[1].spec.sections[0].text, contents);
    assert.equal(f.pages[1].spec.sections[0].highlight, false);
    assert.deepEqual(f.copies, []);
    const copy = nativeButtons(f.pages[1])[0];
    copy.onPress();
    assert.deepEqual(f.copies, [contents]);
    f.switchChannel("323456789012345678");
    copy.onPress();
    assert.equal(f.pages[1].revoked, true);
    assert.deepEqual(f.copies, [contents]);
});

test("changing pages and closing, disabling, signing out or leaving the view revoke old ZIP rows and wipe bytes", async t => {
    const exits = {
        close: f => f.pages[1].spec.onClose(),
        disable: f => f.set(false),
        signOut: f => f.switchAccount(null),
        unload: f => f.unload(),
        async navigate(f) { f.switchChannel("323456789012345678"); f.tick(); await settled(); },
        async expire(f) { for (let second = 0; second < 60; second++) { f.tick(); await settled(); } }
    };
    for (const [mode, exit] of Object.entries(exits)) await t.test(mode, async () => {
        const bytes = storedZip(Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`file${index}.txt`, strToU8("texte")])));
        const f = fixture({ enabled: true }, { chooseFile: () => bytes, textPreview: true });
        f.open.onPress();
        await settled();
        const old = nativeButtons(f.pages[0]);
        old.find(button => button.label === "Page suivante").onPress();
        assert.deepEqual(nativeButtons(f.pages[1]).map(button => button.label), ["file6.txt", "Page précédente", "Fermer"]);
        old[0].onPress();
        assert.equal(f.pages.length, 2);
        assert.ok(bytes.some(Boolean));
        await exit(f);
        assert.ok(bytes.every(value => value === 0));
        nativeButtons(f.pages[1])[0].onPress();
        assert.equal(f.pages.length, 2);
        assert.deepEqual(f.copies, []);
    });
});

test("the local ZIP member reader rejects ambiguous headers and bounds before offering any text", async t => {
    function centralOffset(bytes) { return new DataView(bytes.buffer).getUint32(bytes.length - 6, true); }
    const cases = {
        localName(view) { view.setUint8(30, "x".charCodeAt(0)); },
        localSize(view) { view.setUint32(22, 1, true); },
        encrypted(view, bytes) { view.setUint16(6, 1, true); view.setUint16(centralOffset(bytes) + 8, 1, true); },
        descriptor(view, bytes) { view.setUint16(6, 8, true); view.setUint16(centralOffset(bytes) + 8, 8, true); },
        directory(view, bytes) { view.setUint32(centralOffset(bytes) + 38, 0x10, true); },
        overlap(view, bytes) {
            const first = centralOffset(bytes);
            const second = first + 46 + view.getUint16(first + 28, true);
            bytes.copyWithin(second + 46, first + 46, second);
            view.setUint32(second + 42, 0, true);
        }
    };
    for (const [name, change] of Object.entries(cases)) await t.test(name, async () => {
        const bytes = storedZip(name === "overlap" ? { "one.txt": strToU8("text"), "two.txt": strToU8("text") }
            : { "one.txt": strToU8("text") });
        change(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), bytes);
        const f = fixture({ enabled: true }, { chooseFile: () => bytes, textPreview: true });
        f.open.onPress();
        await settled();
        assert.equal(f.pages.length, 1);
        assert.deepEqual(nativeButtons(f.pages[0]), []);
        assert.ok(bytes.every(value => value === 0));
    });
});

test("a stored member with corrupt bytes or invalid text never opens a text page", async t => {
    for (const [name, contents] of [["corrupt", strToU8("private text")], ["binary", Uint8Array.of(0, 0x41)], ["invalid UTF-8", Uint8Array.of(0xff)]]) {
        await t.test(name, async () => {
            const bytes = storedZip({ "notes.txt": contents });
            if (name === "corrupt") bytes[30 + "notes.txt".length] ^= 1;
            const f = fixture({ enabled: true }, { chooseFile: () => bytes, textPreview: true });
            f.open.onPress();
            await settled();
            nativeButtons(f.pages[0])[0].onPress();
            assert.equal(f.pages.length, 1);
            assert.equal(f.pages[0].revoked, true);
            assert.ok(bytes.every(value => value === 0));
            assert.deepEqual(f.copies, []);
            assert.equal(f.toasts.length, 1);
        });
    }
});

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

function messageArchive(name, id, size) {
    return {
        id, filename: name, size,
        url: "https://cdn.discordapp.com/attachments/" + channelId + "/" + id + "/" + name
            + "?ex=69abc&is=6912&hm=" + "a".repeat(64)
    };
}

function archiveMessage(...attachments) {
    const messageId = "523456789012345678";
    return { currentUserId: accountId, channelId, messageId, message: { id: messageId, channel_id: channelId, attachments } };
}

async function settled() {
    await new Promise(resolve => setImmediate(resolve));
}

test("the native message menu previews only the selected ZIP through its exact bounded CDN URL", async () => {
    const archive = zipFile({ "résumé.txt": strToU8("texte dans le ZIP") }).data;
    const first = messageArchive("test.zip", "323456789012345678", 30);
    const second = messageArchive("sélection.ZIP", "423456789012345678", archive.byteLength);
    second.url = second.url.replace("sélection.ZIP", encodeURIComponent("sélection.ZIP"));
    const tool = fixture({}, {
        async choose({ options }) { assert.deepEqual(options, [first.filename, second.filename]); return 1; },
        fetchBytes: () => ({ status: 200, body: archive })
    });
    const context = archiveMessage(first, second);
    assert.equal(tool.messageAction.visible(context), false);
    tool.set(true);
    assert.equal(tool.messageAction.visible(context), true);
    assert.deepEqual(tool.fetches, []);
    tool.messageAction.onPress(context);
    await settled();
    assert.deepEqual(tool.fetches, [{ address: second.url, limits: { maxBytes: second.size } }]);
    assert.equal(tool.pages[0].spec.sections[0].text, "1 fichier\nrésumé.txt  ·  17 o");
    assert.ok(archive.every(byte => byte === 0));
    tool.switchAccount("623456789012345678");
    assert.ok(tool.pages[0].revoked);
    tool.unload();
    assert.equal(tool.messageAction, undefined);
});

test("never fetches a hidden, foreign, modified or oversized ZIP attachment", async () => {
    const valid = messageArchive("test.zip", "323456789012345678", 30);
    const tool = fixture({ enabled: true }, { fetchBytes: () => assert.fail("unexpected fetch") });
    for (const context of [
        archiveMessage({ ...valid, is_spoiler: true }),
        archiveMessage({ ...valid, url: valid.url.replace("cdn.discordapp.com", "example.org") }),
        archiveMessage({ ...valid, url: valid.url.replace(channelId, "723456789012345678") }),
        archiveMessage({ ...valid, url: valid.url.replace("test.zip", "other.zip") }),
        archiveMessage({ ...valid, url: valid.url + "&width=90" }),
        archiveMessage({ ...valid, size: 8 * 1024 * 1024 + 1 }),
        archiveMessage(valid, valid),
        { ...archiveMessage(valid), currentUserId: "623456789012345678" }
    ]) {
        assert.equal(tool.messageAction.visible(context), false);
        tool.messageAction.onPress(context);
    }
    await settled();
    assert.deepEqual(tool.fetches, []);
    assert.deepEqual(tool.pages, []);
});

test("rejects incomplete attachments and wipes downloads completed after changing channels", async () => {
    const complete = zipFile().data;
    const entry = messageArchive("test.zip", "323456789012345678", complete.byteLength);
    let deliver;
    const tool = fixture({ enabled: true }, { fetchBytes: () => new Promise(resolve => { deliver = resolve; }) });
    tool.messageAction.onPress(archiveMessage(entry));
    const incomplete = complete.slice(0, -1);
    deliver({ status: 200, body: incomplete });
    await settled();
    assert.equal(tool.toasts.at(-1), "Impossible de lire la pièce jointe complète.");
    assert.ok(incomplete.every(byte => byte === 0));

    tool.messageAction.onPress(archiveMessage(entry));
    tool.switchChannel("723456789012345678");
    deliver({ status: 200, body: complete });
    await settled();
    assert.ok(complete.every(byte => byte === 0));
    assert.deepEqual(tool.pages, []);
    assert.equal(tool.toasts.length, 1);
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

test("settings and Backpack can browse a picked ZIP and discard its input bytes", async () => {
    const first = zipFile({ "entrée.txt": strToU8("contents stay hidden") }).data;
    const second = zipFile({ "autre.txt": strToU8("next") }).data;
    const files = [first, second];
    const tool = fixture({}, { chooseFile: () => files.shift() });

    assert.equal(tool.open.title, "Ouvrir une archive ZIP");
    await tool.open.onPress();
    assert.deepEqual(tool.picks, []);
    assert.match(tool.toasts.at(-1), /Active l’aperçu ZIP/);
    tool.set(true);

    await tool.open.onPress();
    assert.deepEqual(tool.picks, [{ maxBytes: 8 * 1024 * 1024 }]);
    assert.deepEqual(tool.pages[0].spec, {
        title: "Contenu de l’archive ZIP",
        sections: [{ type: "code", text: "1 fichier\nentrée.txt  ·  20 o", monospace: true, highlight: false }]
    });
    assert.ok(first.every(byte => byte === 0));
    assert.deepEqual(tool.sheets, []);

    await tool.module.buttons[0].onPress();
    assert.equal(tool.pages[0].revoked, true);
    assert.match(tool.pages[1].spec.sections[0].text, /autre\.txt/);
    assert.ok(second.every(byte => byte === 0));
    tool.set(false);
    assert.equal(tool.pages[1].revoked, true);
});

test("a cancelled, malformed or oversized pick does not open a preview", async () => {
    const malformed = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const oversized = new Uint8Array(8 * 1024 * 1024 + 1);
    oversized[0] = 0xff;
    const files = [null, malformed, oversized];
    const tool = fixture({ enabled: true }, { chooseFile: () => files.shift() });
    await tool.open.onPress();
    assert.deepEqual(tool.toasts, []);
    await tool.open.onPress();
    assert.equal(tool.toasts.at(-1), "L’archive ZIP est illisible.");
    await tool.open.onPress();
    assert.match(tool.toasts.at(-1), /8 Mio/);
    assert.deepEqual(tool.pages, []);
    assert.ok(malformed.every(byte => byte === 0));
    assert.equal(oversized[0], 0);
    assert.equal(fixture({ enabled: true }).open, undefined);
});

test("pending ZIP picks are deduplicated and invalidated by account switches, disable and unload", async () => {
    for (const invalidate of [
        tool => {
            tool.switchAccount("223456789012345678");
            tool.switchAccount("123456789012345678");
        },
        tool => { tool.set(false); tool.set(true); },
        tool => tool.unload()
    ]) {
        const archive = zipFile().data;
        let picked;
        const tool = fixture({ enabled: true }, { chooseFile: () => new Promise(resolve => { picked = resolve; }) });
        const pending = tool.open.onPress();
        await tool.open.onPress();
        assert.equal(tool.picks.length, 1);
        invalidate(tool);
        picked(archive);
        await pending;
        assert.deepEqual(tool.pages, []);
        assert.deepEqual(tool.toasts, []);
        assert.ok(archive.every(byte => byte === 0));
    }
});

test("a page opening across an account switch is revoked immediately", async () => {
    const tool = fixture({ enabled: true }, {
        chooseFile: () => zipFile().data,
        afterOpen: () => tool.switchAccount("223456789012345678")
    });
    await tool.open.onPress();
    assert.equal(tool.pages[0].revoked, true);
});
